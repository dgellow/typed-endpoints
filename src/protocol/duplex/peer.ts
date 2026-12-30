/**
 * Client-side duplex WebSocket peer enforcing the pre-`welcome` replay barrier,
 * `PriorityReplayBuffer` stream sequencing, nested `childRpc` replay, 1-slot
 * `resumableRpc` terminal buffering, `durableOutbox` retry-until-ack, and
 * silent-server heartbeat watchdog.
 *
 * Handles sockets and timers while delegating wire framing to `./wire.ts`,
 * replay buffering to `./replay.ts`, and pure replay-plan / ack / watchdog
 * transitions to the verified `DuplexKernel` (`./kernel_generated.ts`).
 *
 * @module
 */

import { DuplexProtocolError } from "./errors.ts";
import {
  client_plan_welcome_replay,
  client_recv_stream_ack,
  evaluate_watchdog_tick,
} from "./kernel_generated.ts";
import { PriorityReplayBuffer } from "./replay.ts";
import {
  type AnyDuplexOperationDef,
  type ClientActiveStreamSnapshot,
  type ClientReconnectSnapshot,
  type ClientStreamHandle,
  DEFAULT_MAX_REPLAY_FRAMES,
  type DuplexClientPeer,
  type DuplexClientPeerOptions,
  type DuplexFrameCatalog,
  type DuplexTransportSocket,
  type InferCatalogFrame,
  type InferCatalogInputUnion,
  type InferCatalogUnion,
  MAX_TIMER_MS,
  unrefTimer,
  WS_OPEN,
} from "./types.ts";
import { parseDuplexInboundFrame, prepareDuplexOutboundFrame } from "./wire.ts";

interface InternalClientStream<TC2SFrame, TS2CFrame, TClientStreamMeta> {
  readonly opName: string;
  readonly id: string;
  readonly epoch: number | undefined;
  readonly metadata: TClientStreamMeta;
  nextSeq: number;
  finished: boolean;
  readonly replayBuffer: PriorityReplayBuffer<TC2SFrame>;
  readonly pendingChildRpcs: Map<
    string,
    {
      readonly frame: TC2SFrame;
      readonly resolve: (res: TS2CFrame) => void;
      readonly reject: (err: Error) => void;
    }
  >;
  handle?:
    | ClientStreamHandle<TC2SFrame, TS2CFrame, TClientStreamMeta>
    | undefined;
}

/**
 * Creates a client-side duplex peer enforcing the pre-`welcome` replay barrier,
 * `PriorityReplayBuffer` stream sequencing, nested `childRpc` replay, 1-slot
 * `resumableRpc` terminal buffering, `durableOutbox` retry-until-ack, and a
 * stall-aware silent-server watchdog.
 */
export function createDuplexClientPeer<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
  TClientStreamMeta = undefined,
>(
  opts: DuplexClientPeerOptions<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps,
    TClientStreamMeta
  >,
): DuplexClientPeer<
  TC2S,
  TS2C,
  THelloKey,
  TWelcomeKey,
  TOps,
  TClientStreamMeta
> {
  const { protocol } = opts;
  const localMin = Math.max(
    protocol.minVersion,
    opts.minVersion ?? protocol.minVersion,
  );
  const localMax = Math.min(
    protocol.maxVersion,
    opts.maxVersion ?? protocol.maxVersion,
  );
  const maxReplayFrames = opts.maxReplayFramesPerStream ??
    DEFAULT_MAX_REPLAY_FRAMES;
  const maxPendingRpcResults = Math.max(1, opts.maxPendingRpcResults ?? 64);
  const maxPendingOutbox = Math.max(
    maxPendingRpcResults,
    DEFAULT_MAX_REPLAY_FRAMES,
  );
  const maxMissedServerIntervals = Math.max(
    1,
    opts.maxMissedServerIntervals ?? 3,
  );
  const now = opts.now ?? (() => Date.now());

  type C2SFrame = InferCatalogInputUnion<TC2S>;
  type S2CFrame = InferCatalogUnion<TS2C>;
  type WelcomeFrame = InferCatalogFrame<TS2C, TWelcomeKey>;

  let activeSocket: DuplexTransportSocket | null = null;
  let welcomeReceived = false;
  let welcomed = false;
  let negotiatedVersion: number | null = null;
  let serverPingIntervalMs: number | null = null;
  let lastServerActivityMs = 0;
  let lastWatchdogTickMs = 0;
  let missedServerTicks = 0;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;

  const streams = new Map<
    string,
    InternalClientStream<C2SFrame, S2CFrame, TClientStreamMeta>
  >();
  const pendingRpcResults = new Map<
    string,
    { opName: string; id: string; frame: C2SFrame }
  >();
  const durableOutboxPending = new Map<
    string,
    { opName: string; id: string; frame: C2SFrame }
  >();

  const opKey = (opName: string, id: string): string => `${opName}\0${id}`;

  const clearWatchdog = (): void => {
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const sendRaw = (frame: C2SFrame, useNegotiatedVersion: boolean): boolean => {
    const sock = activeSocket;
    if (!sock || sock.readyState !== WS_OPEN) return false;
    const bounded = opts.boundOutboundFrame
      ? opts.boundOutboundFrame(frame)
      : frame;
    const prepared = prepareDuplexOutboundFrame(
      protocol.clientToServer,
      bounded,
      {
        discriminator: protocol.discriminator,
        maxFrameBytes: protocol.maxFrameBytes,
        negotiatedVersion: useNegotiatedVersion ? negotiatedVersion : null,
        validateOutbound: opts.validateOutbound,
      },
    );
    if (!prepared.ok) return false;
    try {
      sock.send(prepared.serialized);
      return true;
    } catch {
      return false;
    }
  };

  const sendLive = (frame: C2SFrame): boolean => {
    if (!welcomed) return false;
    return sendRaw(frame, true);
  };

  const getReconnectSnapshot = (): ClientReconnectSnapshot<
    TClientStreamMeta
  > => {
    const activeStreams: Record<
      string,
      ClientActiveStreamSnapshot<TClientStreamMeta>[]
    > = {};
    for (const s of streams.values()) {
      let list = activeStreams[s.opName];
      if (!list) {
        list = [];
        activeStreams[s.opName] = list;
      }
      list.push({
        id: s.id,
        lastSeq: s.nextSeq,
        minBufferedSeq: s.replayBuffer.minBufferedSeq,
        maxBufferedSeq: s.replayBuffer.maxBufferedSeq,
        epoch: s.epoch,
        finished: s.finished,
        bufferedCount: s.replayBuffer.size,
        metadata: s.metadata,
      });
    }
    const pendingRpcResultIds: Record<string, string[]> = {};
    for (const entry of pendingRpcResults.values()) {
      let list = pendingRpcResultIds[entry.opName];
      if (!list) {
        list = [];
        pendingRpcResultIds[entry.opName] = list;
      }
      list.push(entry.id);
    }
    const pendingOutboxIds: Record<string, string[]> = {};
    for (const entry of durableOutboxPending.values()) {
      let list = pendingOutboxIds[entry.opName];
      if (!list) {
        list = [];
        pendingOutboxIds[entry.opName] = list;
      }
      list.push(entry.id);
    }
    return { activeStreams, pendingRpcResultIds, pendingOutboxIds };
  };

  const abortAndRemoveStream = (
    opName: string,
    id: string,
    reason: string,
  ): InternalClientStream<C2SFrame, S2CFrame, TClientStreamMeta> | null => {
    const key = opKey(opName, id);
    const stream = streams.get(key);
    if (!stream) return null;
    streams.delete(key);
    stream.replayBuffer.clear();
    for (const pending of stream.pendingChildRpcs.values()) {
      pending.reject(new DuplexProtocolError(reason));
    }
    stream.pendingChildRpcs.clear();
    return stream;
  };

  const tickWatchdog = (): void => {
    const sock = activeSocket;
    if (
      !sock || !welcomed || serverPingIntervalMs === null ||
      serverPingIntervalMs <= 0
    ) {
      return;
    }
    const nowMs = Math.trunc(now());
    const tick = evaluate_watchdog_tick({
      mode: "ClientSilence",
      now_ms: nowMs,
      last_tick_ms: Math.trunc(lastWatchdogTickMs),
      last_activity_ms: Math.trunc(lastServerActivityMs),
      last_ping_sent_ms: 0,
      ping_interval_ms: Math.trunc(serverPingIntervalMs),
      missed_ticks: missedServerTicks,
      max_missed_ticks: maxMissedServerIntervals,
    });
    lastWatchdogTickMs = tick.next_last_tick_ms;
    missedServerTicks = tick.next_missed_ticks;
    if (tick.action === "CloseHeartbeatTimeout") {
      opts.onLog?.(
        "warn",
        "server connection silent; closing half-open duplex socket",
        {
          protocol: protocol.name,
          missedServerTicks,
          silentMs: nowMs - lastServerActivityMs,
        },
      );
      try {
        sock.close(
          protocol.closeCodes.HEARTBEAT_TIMEOUT,
          "Server connection silent",
        );
      } catch {
        // ignore
      }
    }
  };

  const handleWelcome = (welcome: WelcomeFrame): void => {
    const info = protocol.handshake.extractWelcome(welcome);
    if (
      !Number.isInteger(info.protocolVersion) ||
      info.protocolVersion < localMin ||
      info.protocolVersion > localMax
    ) {
      try {
        activeSocket?.close(
          protocol.closeCodes.VERSION_MISMATCH,
          `Unsupported server protocolVersion ${info.protocolVersion}`,
        );
      } catch {
        // ignore
      }
      return;
    }

    const abortWelcomeReplay = (
      reason: string,
      details?: Record<string, unknown>,
    ): void => {
      opts.onLog?.("warn", reason, {
        protocol: protocol.name,
        ...(details ?? {}),
      });
      const sock = activeSocket;
      activeSocket = null;
      welcomeReceived = false;
      welcomed = false;
      clearWatchdog();
      try {
        sock?.close(protocol.closeCodes.INVALID_FRAME, reason);
      } catch {
        // ignore
      }
    };

    // Set `welcomeReceived = true` before replay so synchronous server ACKs /
    // child-RPC replies triggered by replayed frames are accepted while `welcomed`
    // (the outbound live barrier) remains false. `abortWelcomeReplay` resets both
    // and detaches `activeSocket` synchronously on any send failure.
    welcomeReceived = true;
    negotiatedVersion = info.protocolVersion;
    serverPingIntervalMs = info.pingIntervalMs !== undefined &&
        Number.isFinite(info.pingIntervalMs) &&
        info.pingIntervalMs >= 1
      ? Math.min(MAX_TIMER_MS, Math.floor(info.pingIntervalMs))
      : null;
    lastServerActivityMs = now();
    lastWatchdogTickMs = lastServerActivityMs;
    missedServerTicks = 0;

    opts.onBeforeWelcomeReplay?.({
      welcome,
      info,
      negotiatedVersion,
    });

    // 1. Remove any streams declared stale by the server.
    if (info.staleStreamIds) {
      for (const [opName, ids] of Object.entries(info.staleStreamIds)) {
        for (const staleId of ids) {
          const removed = abortAndRemoveStream(
            opName,
            staleId,
            "Stream marked stale by server",
          );
          if (removed) {
            opts.onStaleStream?.(opName, staleId, removed.metadata);
          }
        }
      }
    }

    // 2. Remove any queued resumableRpc results declared stale by the server.
    if (info.staleRpcIds) {
      for (const [opName, ids] of Object.entries(info.staleRpcIds)) {
        for (const staleId of ids) {
          pendingRpcResults.delete(opKey(opName, staleId));
          opts.onStaleRpc?.(opName, staleId);
        }
      }
    }

    // 3. Flush unacked stream replay buffers in strict `seq` order BEFORE opening `welcomed`!
    const fullyAckedStreams: Array<
      readonly [
        string,
        InternalClientStream<C2SFrame, S2CFrame, TClientStreamMeta>,
      ]
    > = [];
    for (const [key, stream] of [...streams.entries()]) {
      const ackedByOp = info.ackedStreamSeqs &&
          Object.hasOwn(info.ackedStreamSeqs, stream.opName)
        ? info.ackedStreamSeqs[stream.opName]
        : undefined;
      const rawAckedSeq = ackedByOp && Object.hasOwn(ackedByOp, stream.id)
        ? ackedByOp[stream.id]
        : undefined;
      const ackedSeq = typeof rawAckedSeq === "number" &&
          Number.isSafeInteger(rawAckedSeq) &&
          rawAckedSeq >= 0
        ? rawAckedSeq
        : 0;
      const streamOp = protocol.operations[stream.opName];
      const supportsReplaySync = streamOp?.kind === "resumable_stream" &&
        streamOp.replaySyncType !== undefined &&
        streamOp.makeReplaySync !== undefined &&
        negotiatedVersion >=
          (protocol.clientToServer[streamOp.replaySyncType]?.sinceVersion ??
            protocol.minVersion);
      const plan = client_plan_welcome_replay({
        entries: stream.replayBuffer.metaEntries(),
        acked_seq: ackedSeq,
        next_seq: stream.nextSeq,
        finished: stream.finished,
        supports_replay_sync: supportsReplaySync,
      });
      const toReplay = stream.replayBuffer.applyRemaining(
        plan.remaining_entries,
      );
      for (const item of toReplay) {
        if (!sendRaw(item.frame, true)) {
          abortWelcomeReplay(
            `Failed to replay stream ${stream.opName} "${stream.id}"`,
            { opName: stream.opName, streamId: stream.id },
          );
          return;
        }
      }
      for (const pendingChild of stream.pendingChildRpcs.values()) {
        if (!sendRaw(pendingChild.frame, true)) {
          abortWelcomeReplay(
            `Failed to replay pending child RPC for ${stream.opName} "${stream.id}"`,
            { opName: stream.opName, streamId: stream.id },
          );
          return;
        }
      }
      if (
        plan.emit_replay_sync &&
        streamOp?.kind === "resumable_stream" &&
        streamOp.makeReplaySync
      ) {
        if (
          !sendRaw(
            streamOp.makeReplaySync(
              stream.id,
              plan.replay_sync_seq ?? stream.nextSeq,
              stream.epoch,
            ) as C2SFrame,
            true,
          )
        ) {
          abortWelcomeReplay(
            `Failed to send replay_sync for ${stream.opName} "${stream.id}"`,
            { opName: stream.opName, streamId: stream.id },
          );
          return;
        }
      }
      if (plan.fully_acked) {
        fullyAckedStreams.push([key, stream]);
      }
    }

    // 4. Flush buffered resumableRpc terminal results BEFORE opening `welcomed`.
    for (const [key, entry] of [...pendingRpcResults.entries()]) {
      if (!sendRaw(entry.frame, true)) {
        abortWelcomeReplay(
          `Failed to replay resumable RPC result ${entry.opName} "${entry.id}"`,
          { opName: entry.opName, rpcId: entry.id },
        );
        return;
      }
      pendingRpcResults.delete(key);
    }

    // 5. Flush unacked durableOutbox results BEFORE opening `welcomed`.
    for (const entry of durableOutboxPending.values()) {
      if (!sendRaw(entry.frame, true)) {
        abortWelcomeReplay(
          `Failed to replay durable outbox ${entry.opName} "${entry.id}"`,
          { opName: entry.opName, outboxId: entry.id },
        );
        return;
      }
    }

    for (const [key, stream] of fullyAckedStreams) {
      if (streams.delete(key)) {
        opts.onStreamFullyAcked?.(stream.opName, stream.id, stream.metadata);
      }
    }

    // 6. Open live send barrier (`replayPendingWelcome` complete).
    welcomed = true;
    clearWatchdog();
    if (
      opts.enableWatchdogTimer !== false &&
      serverPingIntervalMs !== null &&
      serverPingIntervalMs > 0
    ) {
      watchdogTimer = setInterval(tickWatchdog, serverPingIntervalMs);
      unrefTimer(watchdogTimer);
    }

    opts.onWelcomed?.({ welcome, negotiatedVersion });
  };

  const handleServerOperationFrame = (
    frameType: string,
    frame: S2CFrame,
  ): void => {
    if (
      protocol.heartbeat &&
      frameType === protocol.heartbeat.pingType &&
      protocol.heartbeat.makePong
    ) {
      sendLive(protocol.heartbeat.makePong(frame, now()));
    }

    for (const [opName, op] of Object.entries(protocol.operations)) {
      if (op.kind === "resumable_stream") {
        if (frameType === op.ackType) {
          const ack = op.getAckMeta(frame);
          if (!Number.isSafeInteger(ack.seq) || ack.seq < 0) continue;
          const key = opKey(opName, ack.id);
          const stream = streams.get(key);
          if (!stream) continue;
          const ackOut = client_recv_stream_ack({
            entries: stream.replayBuffer.metaEntries(),
            acked_seq: ack.seq,
            finished: stream.finished,
          });
          stream.replayBuffer.applyRemaining(ackOut.remaining_entries);
          if (ackOut.fully_acked) {
            streams.delete(key);
            opts.onStreamFullyAcked?.(opName, ack.id, stream.metadata);
          }
        } else if (op.childRpc && frameType === op.childRpc.responseType) {
          const meta = op.childRpc.getResponseMeta(frame);
          const stream = streams.get(opKey(opName, meta.streamId));
          const pending = stream?.pendingChildRpcs.get(meta.requestId);
          if (stream && pending) {
            stream.pendingChildRpcs.delete(meta.requestId);
            pending.resolve(frame);
          }
        }
      } else if (op.kind === "durable_outbox" && frameType === op.ackType) {
        const id = op.getAckId(frame);
        durableOutboxPending.delete(opKey(opName, id));
      }
    }
  };

  return {
    protocol,

    attachSocket(socket, buildHello) {
      clearWatchdog();
      activeSocket = socket;
      welcomeReceived = false;
      welcomed = false;
      negotiatedVersion = null;

      const emitHello = async () => {
        if (activeSocket !== socket) return;
        let hello: Awaited<ReturnType<typeof buildHello>>;
        try {
          hello = await buildHello(getReconnectSnapshot());
        } catch (err) {
          if (activeSocket !== socket) return;
          opts.onLog?.("warn", "buildHello failed during duplex attach", {
            protocol: protocol.name,
            error: err instanceof Error ? err.message : String(err),
          });
          activeSocket = null;
          try {
            socket.close(
              protocol.closeCodes.HANDSHAKE_FAILED,
              "Failed to build hello frame",
            );
          } catch {
            // ignore
          }
          return;
        }
        if (activeSocket !== socket) return;
        if (!sendRaw(hello as C2SFrame, false)) {
          opts.onLog?.("warn", "failed to send duplex hello frame", {
            protocol: protocol.name,
          });
          activeSocket = null;
          try {
            socket.close(
              protocol.closeCodes.HANDSHAKE_FAILED,
              "Failed to send hello frame",
            );
          } catch {
            // ignore
          }
        }
      };

      if (socket.readyState === WS_OPEN) {
        void emitHello();
      } else {
        (socket as unknown as {
          addEventListener?:
            | ((type: "open", cb: () => void) => void)
            | undefined;
        }).addEventListener?.("open", () => {
          void emitHello();
        });
      }

      socket.addEventListener("message", (ev) => {
        if (activeSocket !== socket) return;
        const parsed = parseDuplexInboundFrame(
          protocol.serverToClient,
          ev.data,
          {
            discriminator: protocol.discriminator,
            maxFrameBytes: protocol.maxFrameBytes,
            negotiatedVersion: welcomeReceived ? negotiatedVersion : null,
          },
        );
        if (!parsed.ok) {
          opts.onLog?.(
            "warn",
            "closing duplex socket on invalid server frame",
            {
              protocol: protocol.name,
              reason: parsed.reason,
              message: parsed.message,
            },
          );
          activeSocket = null;
          welcomeReceived = false;
          welcomed = false;
          clearWatchdog();
          try {
            socket.close(protocol.closeCodes.INVALID_FRAME, parsed.message);
          } catch {
            // ignore
          }
          return;
        }
        lastServerActivityMs = now();
        missedServerTicks = 0;

        if (parsed.type === protocol.handshake.welcomeType) {
          handleWelcome(parsed.frame as WelcomeFrame);
          return;
        }
        if (!welcomeReceived) return;

        handleServerOperationFrame(parsed.type, parsed.frame);
        opts.onMessage?.({
          frame: parsed.frame,
          negotiatedVersion: negotiatedVersion ?? localMax,
        });
      });

      socket.addEventListener("close", (ev) => {
        if (activeSocket === socket) {
          activeSocket = null;
          welcomeReceived = false;
          welcomed = false;
        }
        clearWatchdog();
        opts.onSocketClosed?.({ code: ev?.code, reason: ev?.reason });
      });

      socket.addEventListener("error", () => {
        // Reconnect handling lives in `onSocketClosed`.
      });
    },

    isWelcomed() {
      return welcomed && activeSocket !== null &&
        activeSocket.readyState === WS_OPEN;
    },

    getNegotiatedVersion() {
      return negotiatedVersion;
    },

    getReconnectSnapshot,
    send: sendLive,

    openStream(opName, init) {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_stream") {
        throw new DuplexProtocolError(
          `Unknown resumable_stream operation "${opName}"`,
        );
      }
      const key = opKey(opName, init.id);
      if (streams.has(key)) {
        throw new DuplexProtocolError(
          `Stream ${opName} "${init.id}" is already open`,
        );
      }

      const stream: InternalClientStream<
        C2SFrame,
        S2CFrame,
        TClientStreamMeta
      > = {
        opName,
        id: init.id,
        epoch: init.epoch,
        metadata: init.metadata,
        nextSeq: 0,
        finished: false,
        replayBuffer: new PriorityReplayBuffer<C2SFrame>({
          maxFrames: maxReplayFrames,
          evictionPriorities: opts.replayEvictionPriorities,
        }),
        pendingChildRpcs: new Map(),
      };

      const emitSequenced = (
        build: (seq: number) => C2SFrame,
        terminal: boolean,
      ): number => {
        if (stream.finished) {
          throw new DuplexProtocolError(
            `Stream ${opName} "${init.id}" has already emitted a terminal frame`,
          );
        }
        stream.nextSeq += 1;
        const seq = stream.nextSeq;
        if (terminal) stream.finished = true;
        const rawFrame = build(seq);
        const bounded = opts.boundOutboundFrame
          ? opts.boundOutboundFrame(rawFrame)
          : rawFrame;
        stream.replayBuffer.push(seq, bounded, { terminal });
        sendLive(bounded);
        return seq;
      };

      const handle: ClientStreamHandle<C2SFrame, S2CFrame, TClientStreamMeta> =
        {
          opName,
          id: init.id,
          epoch: init.epoch,
          metadata: init.metadata,
          get lastSeq() {
            return stream.nextSeq;
          },
          get minBufferedSeq() {
            return stream.replayBuffer.minBufferedSeq;
          },
          get maxBufferedSeq() {
            return stream.replayBuffer.maxBufferedSeq;
          },
          get bufferedCount() {
            return stream.replayBuffer.size;
          },
          get finished() {
            return stream.finished;
          },
          emitEvent(build) {
            return emitSequenced(build, false);
          },
          emitComplete(build) {
            return emitSequenced(build, true);
          },
          emitError(build) {
            return emitSequenced(build, true);
          },
          requestChildRpc<TRes = S2CFrame>(reqFrame: C2SFrame): Promise<TRes> {
            if (!op.childRpc) {
              return Promise.reject(
                new DuplexProtocolError(
                  `Operation "${opName}" declares no childRpc`,
                ),
              );
            }
            const meta = op.childRpc.getRequestMeta(reqFrame);
            const bounded = opts.boundOutboundFrame
              ? opts.boundOutboundFrame(reqFrame)
              : reqFrame;
            return new Promise<TRes>((resolve, reject) => {
              stream.pendingChildRpcs.set(meta.requestId, {
                frame: bounded,
                resolve: resolve as unknown as (res: S2CFrame) => void,
                reject,
              });
              sendLive(bounded);
            });
          },
          abortPendingChildRpcs(reason) {
            for (const pending of stream.pendingChildRpcs.values()) {
              pending.reject(new DuplexProtocolError(reason));
            }
            stream.pendingChildRpcs.clear();
          },
        };
      stream.handle = handle;
      streams.set(key, stream);
      return handle;
    },

    getStream(opName, id) {
      return streams.get(opKey(opName, id))?.handle ?? null;
    },

    removeStream(opName, id, reason) {
      return abortAndRemoveStream(opName, id, reason ?? "Stream removed") !==
        null;
    },

    sendOrQueueResumableRpcResult(opName, id, frame) {
      const bounded = opts.boundOutboundFrame
        ? opts.boundOutboundFrame(frame)
        : frame;
      if (sendLive(bounded)) return true;
      const key = opKey(opName, id);
      if (
        pendingRpcResults.size >= maxPendingRpcResults &&
        !pendingRpcResults.has(key)
      ) {
        const oldest = pendingRpcResults.keys().next().value;
        if (oldest !== undefined) pendingRpcResults.delete(oldest);
      }
      pendingRpcResults.set(key, { opName, id, frame: bounded });
      return false;
    },

    clearQueuedResumableRpcResult(opName, id) {
      return pendingRpcResults.delete(opKey(opName, id));
    },

    emitDurableOutboxResult(opName, id, frame) {
      const bounded = opts.boundOutboundFrame
        ? opts.boundOutboundFrame(frame)
        : frame;
      const key = opKey(opName, id);
      if (
        !durableOutboxPending.has(key) &&
        durableOutboxPending.size >= maxPendingOutbox
      ) {
        throw new DuplexProtocolError(
          `Durable outbox pending queue reached capacity (${maxPendingOutbox})`,
        );
      }
      durableOutboxPending.set(key, {
        opName,
        id,
        frame: bounded,
      });
      return sendLive(bounded);
    },

    hasPendingDurableOutboxResult(opName, id) {
      return durableOutboxPending.has(opKey(opName, id));
    },

    tickWatchdog,

    closeSocket(code, reason) {
      const sock = activeSocket;
      if (sock) {
        try {
          sock.close(code ?? 1000, reason ?? "Client closing socket");
        } catch {
          // ignore
        }
      }
    },

    close() {
      clearWatchdog();
      welcomeReceived = false;
      welcomed = false;
      for (const stream of streams.values()) {
        for (const pending of stream.pendingChildRpcs.values()) {
          pending.reject(new DuplexProtocolError("Client peer closed"));
        }
        stream.pendingChildRpcs.clear();
        stream.replayBuffer.clear();
      }
      streams.clear();
      pendingRpcResults.clear();
      durableOutboxPending.clear();
      const sock = activeSocket;
      activeSocket = null;
      if (sock) {
        try {
          sock.close(1000, "Client peer shutting down");
        } catch {
          // ignore
        }
      }
    },
  };
}
