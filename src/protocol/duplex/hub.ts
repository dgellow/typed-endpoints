/**
 * Server-side duplex WebSocket hub managing persistent `PeerSession`s,
 * transport socket lifecycles, timers, and multiplexed operations.
 *
 * Handles sockets and timers while delegating wire framing to `./wire.ts` and
 * stream/watchdog decisions to the verified `DuplexKernel` (`./kernel_generated.ts`).
 *
 * @module
 */

import {
  DuplexDisconnectError,
  DuplexProtocolError,
  DuplexRemoteOperationError,
  DuplexTimeoutError,
} from "./errors.ts";
import {
  evaluate_watchdog_tick,
  server_reconcile_stream_reattach,
  server_recv_replay_sync,
  server_recv_stream_frame,
  type ServerStreamState,
} from "./kernel_generated.ts";
import {
  type AnyDuplexOperationDef,
  DEFAULT_MAX_CHILD_RPCS_PER_STREAM,
  type DuplexFrameCatalog,
  type DuplexServerHub,
  type DuplexServerHubOptions,
  type DuplexServerPeerView,
  type DuplexTransportSocket,
  type InferCatalogFrame,
  type InferCatalogInputUnion,
  type InferCatalogUnion,
  MAX_SAFE_INT53,
  MAX_TIMER_MS,
  type ResumableStreamCallbacks,
  type TrackedResumableStreamView,
  unrefTimer,
  WS_OPEN,
} from "./types.ts";
import {
  negotiateDuplexVersion,
  parseDuplexInboundFrame,
  prepareDuplexOutboundFrame,
} from "./wire.ts";

interface InternalTransportConn<TPeerMeta> {
  readonly connToken: symbol;
  readonly peerId: string;
  meta: TPeerMeta;
  readonly socket: DuplexTransportSocket;
  welcomed: boolean;
  negotiatedVersion: number;
  connectedAtMs: number;
  lastActivityMs: number;
  lastWatchdogTickMs: number;
  lastPingSentMs: number;
  missedPings: number;
  helloTimer: ReturnType<typeof setTimeout> | null;
  watchdogTimer: ReturnType<typeof setInterval> | null;
}

interface InternalPeerSession<TPeerMeta, THello> {
  readonly peerId: string;
  meta: TPeerMeta;
  activeConn: InternalTransportConn<TPeerMeta> | null;
  lastHello: THello | null;
  lastProtocolVersion: number | null;
  disconnectGraceTimer: ReturnType<typeof setTimeout> | null;
  disconnectGraceDeadlineMs: number | null;
  readonly activeOutboxIds: Map<string, Set<string>>;
}

interface PendingEphemeralEntry {
  readonly opName: string;
  readonly id: string;
  readonly peerId: string;
  readonly connToken: symbol;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupAbort: (() => void) | null;
  readonly onProgress?: ((msg: unknown) => void) | undefined;
  readonly resolve: (res: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface PendingResumableRpcEntry {
  readonly opName: string;
  readonly id: string;
  readonly peerId: string;
  settled: boolean;
  reattached: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupAbort: (() => void) | null;
  readonly resolve: (res: unknown) => void;
  readonly reject: (err: Error) => void;
}

type CachedChildRpcState =
  | { readonly status: "pending" }
  | { readonly status: "resolved"; readonly response: unknown };

interface PendingResumableStreamEntry<TStreamMeta> {
  readonly opName: string;
  readonly id: string;
  readonly peerId: string;
  readonly epoch: number | undefined;
  metadata: TStreamMeta;
  /** Formally verified stream sequence and replay-barrier state (`DuplexKernel`). */
  kernelState: ServerStreamState;
  settled: boolean;
  cancelSettleTimer: ReturnType<typeof setTimeout> | null;
  cleanupAbort: (() => void) | null;
  readonly childRpcs: Map<string, CachedChildRpcState>;
  callbacks: ResumableStreamCallbacks<unknown, unknown, unknown>;
  readonly resolve: (res: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface PendingDurableWaiter {
  readonly opName: string;
  readonly id: string;
  readonly peerId: string | null;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  readonly resolve: (res: unknown) => void;
  readonly reject: (err: Error) => void;
}

/**
 * Creates a server-side duplex WebSocket hub managing persistent `PeerSession`s,
 * `[minVersion..maxVersion]` negotiation, `sinceVersion` enforcement, stall-aware
 * heartbeat watchdogs, and multiplexed ephemeral/resumable/durable operations.
 */
export function createDuplexServerHub<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
  TPeerMeta = undefined,
  TStreamMeta = undefined,
>(
  opts: DuplexServerHubOptions<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps,
    TPeerMeta,
    TStreamMeta
  >,
): DuplexServerHub<
  TC2S,
  TS2C,
  THelloKey,
  TWelcomeKey,
  TOps,
  TPeerMeta,
  TStreamMeta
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
  const rawHelloTimeout = opts.helloTimeoutMs ?? 10_000;
  const helloTimeoutMs =
    Number.isFinite(rawHelloTimeout) && rawHelloTimeout >= 50
      ? Math.min(MAX_TIMER_MS, Math.floor(rawHelloTimeout))
      : 10_000;
  const rawPingInterval = opts.pingIntervalMs ?? 20_000;
  const pingIntervalMs =
    Number.isFinite(rawPingInterval) && rawPingInterval >= 1
      ? Math.min(MAX_TIMER_MS, Math.floor(rawPingInterval))
      : 0;
  const rawDeadPeerTimeout = opts.deadPeerTimeoutMs ?? 60_000;
  const deadPeerTimeoutMs =
    Number.isFinite(rawDeadPeerTimeout) && rawDeadPeerTimeout >= 1
      ? Math.min(MAX_TIMER_MS, Math.floor(rawDeadPeerTimeout))
      : 0;
  const disconnectGraceMs = Math.min(
    MAX_TIMER_MS,
    Math.max(0, opts.disconnectGraceMs ?? 90_000),
  );
  const bootGraceMs = Math.min(
    MAX_TIMER_MS,
    Math.max(0, opts.bootGraceMs ?? 90_000),
  );
  const now = opts.now ?? (() => Date.now());
  const bootedAtMs = now();

  type C2SFrame = InferCatalogUnion<TC2S>;
  type S2CFrame = InferCatalogInputUnion<TS2C>;
  type HelloFrame = InferCatalogFrame<TC2S, THelloKey>;

  const sessions = new Map<
    string,
    InternalPeerSession<TPeerMeta, HelloFrame>
  >();
  const ephemeralRpcs = new Map<string, PendingEphemeralEntry>();
  const resumableRpcs = new Map<string, PendingResumableRpcEntry>();
  const resumableStreams = new Map<
    string,
    PendingResumableStreamEntry<TStreamMeta>
  >();
  const durableWaiters = new Map<string, PendingDurableWaiter>();
  let bootGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  // Index inbound C2S message types -> operations for O(1) routing.
  const opByC2SType = new Map<
    string,
    Array<
      {
        readonly opName: string;
        readonly op: AnyDuplexOperationDef;
        readonly role: string;
      }
    >
  >();
  const registerOpType = (
    type: string | undefined,
    opName: string,
    op: AnyDuplexOperationDef,
    role: string,
  ) => {
    if (!type) return;
    let list = opByC2SType.get(type);
    if (!list) {
      list = [];
      opByC2SType.set(type, list);
    }
    list.push({ opName, op, role });
  };
  for (const [opName, op] of Object.entries(protocol.operations)) {
    if (op.kind === "ephemeral_rpc") {
      registerOpType(op.responseType, opName, op, "ephemeral_response");
      registerOpType(op.errorType, opName, op, "ephemeral_error");
      registerOpType(op.progressType, opName, op, "ephemeral_progress");
    } else if (op.kind === "resumable_rpc") {
      registerOpType(op.responseType, opName, op, "resumable_rpc_response");
      registerOpType(op.errorType, opName, op, "resumable_rpc_error");
    } else if (op.kind === "resumable_stream") {
      registerOpType(op.eventType, opName, op, "stream_event");
      registerOpType(op.completeType, opName, op, "stream_complete");
      registerOpType(op.errorType, opName, op, "stream_error");
      registerOpType(op.replaySyncType, opName, op, "stream_replay_sync");
      if (op.childRpc) {
        registerOpType(
          op.childRpc.requestType,
          opName,
          op,
          "stream_child_request",
        );
      }
    } else if (op.kind === "durable_outbox") {
      registerOpType(op.resultType, opName, op, "durable_result");
    }
  }

  const opKey = (opName: string, id: string): string => `${opName}\0${id}`;

  const getOrCreateSession = (
    peerId: string,
    meta: TPeerMeta,
  ): InternalPeerSession<TPeerMeta, HelloFrame> => {
    let session = sessions.get(peerId);
    if (!session) {
      session = {
        peerId,
        meta,
        activeConn: null,
        lastHello: null,
        lastProtocolVersion: null,
        disconnectGraceTimer: null,
        disconnectGraceDeadlineMs: null,
        activeOutboxIds: new Map(),
      };
      sessions.set(peerId, session);
    } else {
      session.meta = meta;
    }
    return session;
  };

  const streamView = (
    entry: PendingResumableStreamEntry<TStreamMeta>,
  ): TrackedResumableStreamView<TStreamMeta> => {
    let hasPendingChildRpc = false;
    for (const st of entry.childRpcs.values()) {
      if (st.status === "pending") {
        hasPendingChildRpc = true;
        break;
      }
    }
    return {
      opName: entry.opName,
      id: entry.id,
      peerId: entry.peerId,
      epoch: entry.epoch,
      lastAckedSeq: entry.kernelState.last_acked_seq,
      reattached: entry.kernelState.reattached,
      hasPendingChildRpc,
      metadata: entry.metadata,
    };
  };

  const clearConnTimers = (conn: InternalTransportConn<TPeerMeta>): void => {
    if (conn.helloTimer !== null) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    if (conn.watchdogTimer !== null) {
      clearInterval(conn.watchdogTimer);
      conn.watchdogTimer = null;
    }
  };

  const clearDisconnectGrace = (
    session: InternalPeerSession<TPeerMeta, HelloFrame>,
  ): void => {
    if (session.disconnectGraceTimer !== null) {
      clearTimeout(session.disconnectGraceTimer);
      session.disconnectGraceTimer = null;
    }
    session.disconnectGraceDeadlineMs = null;
  };

  const finishEphemeral = (entry: PendingEphemeralEntry): void => {
    entry.settled = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.cleanupAbort?.();
    entry.cleanupAbort = null;
    ephemeralRpcs.delete(opKey(entry.opName, entry.id));
  };

  const finishResumableRpc = (entry: PendingResumableRpcEntry): void => {
    entry.settled = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.cleanupAbort?.();
    entry.cleanupAbort = null;
    resumableRpcs.delete(opKey(entry.opName, entry.id));
  };

  const finishResumableStream = (
    entry: PendingResumableStreamEntry<TStreamMeta>,
  ): void => {
    entry.settled = true;
    if (entry.cancelSettleTimer !== null) {
      clearTimeout(entry.cancelSettleTimer);
      entry.cancelSettleTimer = null;
    }
    entry.cleanupAbort?.();
    entry.cleanupAbort = null;
    entry.childRpcs.clear();
    resumableStreams.delete(opKey(entry.opName, entry.id));
  };

  const finishDurableWaiter = (entry: PendingDurableWaiter): void => {
    entry.settled = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    durableWaiters.delete(opKey(entry.opName, entry.id));
  };

  const sendToConn = (
    conn: InternalTransportConn<TPeerMeta>,
    frame: S2CFrame,
    useNegotiatedVersion: boolean,
  ): {
    readonly ok: boolean;
    readonly oversized?: true | undefined;
    readonly error?: Error | undefined;
  } => {
    if (conn.socket.readyState !== WS_OPEN) {
      return { ok: false };
    }
    const prepared = prepareDuplexOutboundFrame(
      protocol.serverToClient,
      frame,
      {
        discriminator: protocol.discriminator,
        maxFrameBytes: protocol.maxFrameBytes,
        negotiatedVersion: useNegotiatedVersion ? conn.negotiatedVersion : null,
        validateOutbound: opts.validateOutbound,
      },
    );
    if (!prepared.ok) {
      return {
        ok: false,
        ...(prepared.oversized ? { oversized: true as const } : {}),
        error: prepared.error,
      };
    }
    try {
      conn.socket.send(prepared.serialized);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  };

  const hasUnsettledWork = (peerId: string): boolean => {
    for (const s of resumableStreams.values()) {
      if (s.peerId === peerId && !s.settled) return true;
    }
    for (const r of resumableRpcs.values()) {
      if (r.peerId === peerId && !r.settled) return true;
    }
    return false;
  };

  const remainingBootGraceMs = (): number =>
    Math.max(0, bootedAtMs + bootGraceMs - now());

  const getReconnectGraceDeadlineMs = (peerId: string): number | null => {
    const session = sessions.get(peerId);
    if (
      session?.activeConn && session.activeConn.welcomed &&
      session.activeConn.socket.readyState === WS_OPEN
    ) {
      return null;
    }
    if (!hasUnsettledWork(peerId)) return null;
    const nowMs = now();
    if (
      session?.disconnectGraceDeadlineMs !== null &&
      session?.disconnectGraceDeadlineMs !== undefined &&
      session.disconnectGraceDeadlineMs > nowMs
    ) {
      return session.disconnectGraceDeadlineMs;
    }
    if (remainingBootGraceMs() > 0) {
      for (const s of resumableStreams.values()) {
        if (s.peerId === peerId && !s.settled && !s.kernelState.reattached) {
          return bootedAtMs + bootGraceMs;
        }
      }
      for (const r of resumableRpcs.values()) {
        if (r.peerId === peerId && !r.settled && !r.reattached) {
          return bootedAtMs + bootGraceMs;
        }
      }
    }
    return null;
  };

  const cleanupSessionIfIdle = (peerId: string): void => {
    const session = sessions.get(peerId);
    if (!session) return;
    if (
      session.activeConn === null &&
      session.disconnectGraceTimer === null &&
      !hasUnsettledWork(peerId)
    ) {
      sessions.delete(peerId);
    }
  };

  const expirePeerGrace = (peerId: string, reasonMessage: string): void => {
    const session = sessions.get(peerId);
    if (session) clearDisconnectGrace(session);
    if (
      session?.activeConn && session.activeConn.welcomed &&
      session.activeConn.socket.readyState === WS_OPEN
    ) {
      return;
    }
    for (const entry of [...resumableStreams.values()]) {
      if (entry.peerId === peerId && !entry.settled) {
        finishResumableStream(entry);
        entry.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: entry.opName,
            correlationId: entry.id,
            message: reasonMessage,
          }),
        );
      }
    }
    for (const entry of [...resumableRpcs.values()]) {
      if (entry.peerId === peerId && !entry.settled) {
        finishResumableRpc(entry);
        entry.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: entry.opName,
            correlationId: entry.id,
            message: reasonMessage,
          }),
        );
      }
    }
    cleanupSessionIfIdle(peerId);
  };

  const expireBootOrphans = (): void => {
    if (bootGraceTimer !== null) {
      clearTimeout(bootGraceTimer);
      bootGraceTimer = null;
    }
    for (const entry of [...resumableStreams.values()]) {
      if (!entry.settled && !entry.kernelState.reattached) {
        const view = streamView(entry);
        finishResumableStream(entry);
        opts.onOrphanedStream?.(view);
        entry.reject(
          new DuplexDisconnectError({
            peerId: entry.peerId,
            operationName: entry.opName,
            correlationId: entry.id,
            message:
              `Peer "${entry.peerId}" did not reattach ${entry.opName} "${entry.id}" within boot grace window`,
          }),
        );
      }
    }
    for (const entry of [...resumableRpcs.values()]) {
      if (!entry.settled && !entry.reattached) {
        finishResumableRpc(entry);
        entry.reject(
          new DuplexDisconnectError({
            peerId: entry.peerId,
            operationName: entry.opName,
            correlationId: entry.id,
            message:
              `Peer "${entry.peerId}" did not reattach ${entry.opName} "${entry.id}" within boot grace window`,
          }),
        );
      }
    }
  };

  const armBootGraceTimerIfNeeded = (): void => {
    if (bootGraceTimer !== null) return;
    const rem = remainingBootGraceMs();
    if (rem <= 0) {
      queueMicrotask(expireBootOrphans);
      return;
    }
    bootGraceTimer = setTimeout(expireBootOrphans, rem);
    unrefTimer(bootGraceTimer);
  };

  const evaluateWatchdogForConn = (
    conn: InternalTransportConn<TPeerMeta>,
  ): void => {
    if (closed || pingIntervalMs <= 0) return;
    const session = sessions.get(conn.peerId);
    if (!session || session.activeConn !== conn || !conn.welcomed) return;

    const nowMs = Math.trunc(now());
    const maxMissedPings = deadPeerTimeoutMs > 0
      ? Math.max(1, Math.ceil(deadPeerTimeoutMs / pingIntervalMs))
      : 0;
    const tick = evaluate_watchdog_tick({
      mode: "ServerPing",
      now_ms: nowMs,
      last_tick_ms: Math.trunc(conn.lastWatchdogTickMs),
      last_activity_ms: Math.trunc(conn.lastActivityMs),
      last_ping_sent_ms: Math.trunc(conn.lastPingSentMs),
      ping_interval_ms: Math.trunc(pingIntervalMs),
      missed_ticks: conn.missedPings,
      max_missed_ticks: maxMissedPings,
    });
    conn.lastWatchdogTickMs = tick.next_last_tick_ms;
    conn.missedPings = tick.next_missed_ticks;

    const sendPing = () => {
      if (!protocol.heartbeat && !opts.makePing) return;
      const pingFrame = opts.makePing
        ? opts.makePing({
          peerId: conn.peerId,
          meta: conn.meta,
          nowMs,
          negotiatedVersion: conn.negotiatedVersion,
        })
        : protocol.heartbeat!.makePing(nowMs);
      conn.lastPingSentMs = nowMs;
      sendToConn(conn, pingFrame, true);
    };

    if (tick.action === "StallDeferred") {
      opts.onLog?.(
        "warn",
        "event loop stall detected in duplex watchdog; deferring eviction",
        {
          protocol: protocol.name,
          peerId: conn.peerId,
          stallMs: Math.round(tick.tick_drift_ms),
        },
      );
      sendPing();
      return;
    }

    if (tick.action === "CloseHeartbeatTimeout") {
      clearConnTimers(conn);
      opts.onLog?.("warn", "evicting silent duplex peer after missed pings", {
        protocol: protocol.name,
        peerId: conn.peerId,
        missedPings: conn.missedPings,
        idleMs: nowMs - conn.lastActivityMs,
      });
      try {
        conn.socket.close(
          protocol.closeCodes.HEARTBEAT_TIMEOUT,
          `${protocol.name} heartbeat timeout`,
        );
      } catch {
        // ignore close race
      }
      return;
    }

    sendPing();
  };

  const isEpochStale = (
    entry: PendingResumableStreamEntry<TStreamMeta>,
    frameEpoch: number | undefined,
  ): boolean => {
    if (
      entry.epoch !== undefined && frameEpoch !== undefined &&
      frameEpoch !== entry.epoch
    ) {
      return true;
    }
    if (opts.isStreamEpochStale) {
      return opts.isStreamEpochStale({
        opName: entry.opName,
        streamId: entry.id,
        frameEpoch,
        trackedEpoch: entry.epoch,
        metadata: entry.metadata,
      });
    }
    return false;
  };

  const handleHelloFrame = (
    session: InternalPeerSession<TPeerMeta, HelloFrame>,
    conn: InternalTransportConn<TPeerMeta>,
    hello: HelloFrame,
  ): void => {
    const info = protocol.handshake.extractHello(hello);
    const negotiated = negotiateDuplexVersion({
      localMin,
      localMax,
      peerMax: info.protocolVersion,
      peerMin: info.minProtocolVersion,
    });
    if (negotiated === null) {
      clearConnTimers(conn);
      if (session.activeConn === conn) session.activeConn = null;
      try {
        conn.socket.close(
          protocol.closeCodes.VERSION_MISMATCH,
          `Unsupported ${protocol.name} protocol version ${info.protocolVersion} (supported ${localMin}..${localMax})`,
        );
      } catch {
        // ignore
      }
      return;
    }

    if (info.peerId !== conn.peerId) {
      clearConnTimers(conn);
      if (session.activeConn === conn) session.activeConn = null;
      try {
        conn.socket.close(
          protocol.closeCodes.UNAUTHORIZED_PEER,
          `Peer ID mismatch in hello (expected "${conn.peerId}", got "${info.peerId}")`,
        );
      } catch {
        // ignore
      }
      return;
    }

    if (opts.validateHello) {
      const verdict = opts.validateHello({
        peerId: conn.peerId,
        meta: conn.meta,
        hello,
        negotiatedVersion: negotiated,
      });
      if (!verdict.ok) {
        clearConnTimers(conn);
        if (session.activeConn === conn) session.activeConn = null;
        cleanupSessionIfIdle(conn.peerId);
        try {
          conn.socket.close(
            verdict.code ?? protocol.closeCodes.UNAUTHORIZED_PEER,
            verdict.reason,
          );
        } catch {
          // ignore
        }
        return;
      }
    }

    if (conn.helloTimer !== null) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    clearDisconnectGrace(session);

    conn.negotiatedVersion = negotiated;
    conn.lastActivityMs = now();
    session.lastHello = hello;
    session.lastProtocolVersion = negotiated;

    const failInvalidHelloWatermark = (reason: string): void => {
      clearConnTimers(conn);
      if (session.activeConn === conn) session.activeConn = null;
      cleanupSessionIfIdle(conn.peerId);
      try {
        conn.socket.close(protocol.closeCodes.INVALID_FRAME, reason);
      } catch {
        // ignore
      }
    };

    const isValidSeqWatermark = (value: number | undefined): boolean =>
      value === undefined ||
      (Number.isSafeInteger(value) && value >= 0 && value < MAX_SAFE_INT53);

    // Pre-validate all hello reattach watermarks before mutating any stream state.
    for (const [opName, op] of Object.entries(protocol.operations)) {
      if (op.kind !== "resumable_stream") continue;
      const reportedList = info.activeStreams &&
          Object.hasOwn(info.activeStreams, opName)
        ? info.activeStreams[opName]!
        : [];
      for (const reported of reportedList) {
        if (
          !Number.isSafeInteger(reported.lastSeq) ||
          reported.lastSeq < 0 ||
          reported.lastSeq >= MAX_SAFE_INT53 ||
          !isValidSeqWatermark(reported.minBufferedSeq) ||
          !isValidSeqWatermark(reported.maxBufferedSeq) ||
          !isValidSeqWatermark(reported.bufferedCount)
        ) {
          failInvalidHelloWatermark(
            `Invalid reattach sequence watermark for ${opName} "${reported.id}"`,
          );
          return;
        }
      }
    }

    // Reconcile resumableStreams reported in `hello`.
    const ackedStreamSeqs: Record<string, Record<string, number>> = {};
    const staleStreamIds: Record<string, string[]> = {};
    const reattachedStreamIds: Record<string, string[]> = {};

    for (const [opName, op] of Object.entries(protocol.operations)) {
      if (op.kind !== "resumable_stream") continue;
      const ackedForOp: Record<string, number> = {};
      const staleForOp: string[] = [];
      const reattachedForOp: string[] = [];
      const reportedList = info.activeStreams &&
          Object.hasOwn(info.activeStreams, opName)
        ? info.activeStreams[opName]!
        : [];
      const reportedIds = new Set<string>();

      for (const reported of reportedList) {
        reportedIds.add(reported.id);
        const tracked = resumableStreams.get(opKey(opName, reported.id));
        if (
          !tracked ||
          tracked.peerId !== conn.peerId ||
          tracked.settled ||
          isEpochStale(tracked, reported.epoch)
        ) {
          staleForOp.push(reported.id);
          continue;
        }
        const replaySyncMinVersion = op.replaySyncType !== undefined
          ? (protocol.clientToServer[op.replaySyncType]?.sinceVersion ??
            protocol.minVersion)
          : Number.POSITIVE_INFINITY;
        const supportsReplaySync = op.replaySyncType !== undefined &&
          negotiated >= replaySyncMinVersion;
        tracked.kernelState = server_reconcile_stream_reattach({
          stream: tracked.kernelState,
          reported_last_seq: reported.lastSeq,
          reported_min_buffered_seq: reported.minBufferedSeq ?? null,
          reported_max_buffered_seq: reported.maxBufferedSeq ?? null,
          reported_buffered_count: reported.bufferedCount ?? null,
          supports_replay_sync: supportsReplaySync,
        });
        ackedForOp[reported.id] = tracked.kernelState.last_acked_seq;
        reattachedForOp.push(reported.id);
        opts.onStreamReattached?.(streamView(tracked));
      }

      if (info.activeStreams && Object.hasOwn(info.activeStreams, opName)) {
        for (const tracked of [...resumableStreams.values()]) {
          if (
            tracked.opName === opName &&
            tracked.peerId === conn.peerId &&
            !tracked.settled &&
            !reportedIds.has(tracked.id)
          ) {
            finishResumableStream(tracked);
            tracked.reject(
              new DuplexDisconnectError({
                peerId: conn.peerId,
                operationName: opName,
                correlationId: tracked.id,
                message:
                  `Peer "${conn.peerId}" reconnected without active ${opName} "${tracked.id}"`,
              }),
            );
          }
        }
      }

      ackedStreamSeqs[opName] = ackedForOp;
      staleStreamIds[opName] = staleForOp;
      reattachedStreamIds[opName] = reattachedForOp;
    }

    // Reconcile resumableRpcs reported in `hello` (when the client reports `activeRpcs[opName]`).
    const staleRpcIds: Record<string, string[]> = {};
    for (const [opName, op] of Object.entries(protocol.operations)) {
      if (op.kind !== "resumable_rpc") continue;
      const reportedForOp = info.activeRpcs &&
          Object.hasOwn(info.activeRpcs, opName)
        ? info.activeRpcs[opName]
        : undefined;
      const staleForOp: string[] = [];
      if (reportedForOp !== undefined) {
        const reportedSet = new Set(reportedForOp);
        for (const id of reportedSet) {
          const tracked = resumableRpcs.get(opKey(opName, id));
          if (!tracked || tracked.peerId !== conn.peerId || tracked.settled) {
            staleForOp.push(id);
          } else {
            tracked.reattached = true;
          }
        }
        for (const tracked of [...resumableRpcs.values()]) {
          if (
            tracked.opName === opName &&
            tracked.peerId === conn.peerId &&
            !tracked.settled &&
            !reportedSet.has(tracked.id)
          ) {
            finishResumableRpc(tracked);
            tracked.reject(
              new DuplexDisconnectError({
                peerId: conn.peerId,
                operationName: opName,
                correlationId: tracked.id,
                message:
                  `Peer "${conn.peerId}" reconnected without active ${opName} "${tracked.id}"`,
              }),
            );
          }
        }
      }
      staleRpcIds[opName] = staleForOp;
    }

    const welcomeFrame = opts.buildWelcome({
      peerId: conn.peerId,
      meta: conn.meta,
      negotiatedVersion: negotiated,
      hello,
      ackedStreamSeqs,
      staleStreamIds,
      staleRpcIds,
      reattachedStreamIds,
      pingIntervalMs,
      disconnectGraceMs,
    });
    // Mark `conn.welcomed = true` BEFORE sending `welcome` so synchronous transports
    // that immediately deliver client replay frames inside `socket.send(welcome)`
    // are accepted; roll back cleanly if sending `welcome` fails.
    conn.welcomed = true;
    const welcomeSent = sendToConn(conn, welcomeFrame as S2CFrame, true);
    if (!welcomeSent.ok) {
      conn.welcomed = false;
      failInvalidHelloWatermark(
        welcomeSent.error?.message ?? "Failed to send welcome frame",
      );
      return;
    }

    if (pingIntervalMs > 0 && (protocol.heartbeat || opts.makePing)) {
      conn.lastWatchdogTickMs = now();
      conn.lastPingSentMs = 0;
      conn.missedPings = 0;
      conn.watchdogTimer = setInterval(() => {
        evaluateWatchdogForConn(conn);
      }, pingIntervalMs);
      unrefTimer(conn.watchdogTimer);
    }

    opts.onPeerConnected?.({
      peerId: conn.peerId,
      meta: conn.meta,
      negotiatedVersion: negotiated,
      hello,
    });
  };

  const handleOperationFrame = (
    session: InternalPeerSession<TPeerMeta, HelloFrame>,
    conn: InternalTransportConn<TPeerMeta>,
    frameType: string,
    frame: C2SFrame,
  ): void => {
    const routes = opByC2SType.get(frameType);
    if (!routes) return;

    for (const { opName, op, role } of routes) {
      if (op.kind === "ephemeral_rpc") {
        if (role === "ephemeral_progress" && op.getProgressId) {
          const id = op.getProgressId(frame);
          const pending = ephemeralRpcs.get(opKey(opName, id));
          if (
            pending && !pending.settled && pending.connToken === conn.connToken
          ) {
            pending.onProgress?.(frame);
          }
        } else if (role === "ephemeral_response") {
          const id = op.getResponseId(frame);
          const pending = ephemeralRpcs.get(opKey(opName, id));
          if (
            pending && !pending.settled && pending.connToken === conn.connToken
          ) {
            finishEphemeral(pending);
            pending.resolve(frame);
          }
        } else if (role === "ephemeral_error" && op.getErrorId) {
          const id = op.getErrorId(frame);
          const pending = ephemeralRpcs.get(opKey(opName, id));
          if (
            pending && !pending.settled && pending.connToken === conn.connToken
          ) {
            finishEphemeral(pending);
            const msg = op.getErrorMessage?.(frame);
            pending.reject(
              new DuplexRemoteOperationError(
                conn.peerId,
                opName,
                id,
                frame,
                msg,
              ),
            );
          }
        }
      } else if (op.kind === "resumable_rpc") {
        if (role === "resumable_rpc_response") {
          const id = op.getResponseId(frame);
          const pending = resumableRpcs.get(opKey(opName, id));
          if (pending && !pending.settled && pending.peerId === conn.peerId) {
            finishResumableRpc(pending);
            pending.resolve(frame);
          }
        } else if (role === "resumable_rpc_error" && op.getErrorId) {
          const id = op.getErrorId(frame);
          const pending = resumableRpcs.get(opKey(opName, id));
          if (pending && !pending.settled && pending.peerId === conn.peerId) {
            finishResumableRpc(pending);
            const msg = op.getErrorMessage?.(frame);
            pending.reject(
              new DuplexRemoteOperationError(
                conn.peerId,
                opName,
                id,
                frame,
                msg,
              ),
            );
          }
        }
      } else if (op.kind === "resumable_stream") {
        if (role === "stream_event") {
          const meta = op.getEventMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.id));
          if (!stream || stream.peerId !== conn.peerId || stream.settled) {
            if (op.makeCancel) {
              sendToConn(
                conn,
                op.makeCancel(
                  meta.id,
                  `Unknown or settled ${opName}`,
                ) as S2CFrame,
                true,
              );
            }
            continue;
          }
          if (isEpochStale(stream, meta.epoch)) {
            if (op.makeCancel) {
              sendToConn(
                conn,
                op.makeCancel(meta.id, "Stale stream epoch") as S2CFrame,
                true,
              );
            }
            continue;
          }
          if (
            !Number.isSafeInteger(meta.seq) ||
            meta.seq < 1 ||
            meta.seq >= MAX_SAFE_INT53
          ) {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Invalid non-safe-integer ${frameType} seq ${meta.seq}`,
              );
            } catch {
              // ignore
            }
            return;
          }
          const decision = server_recv_stream_frame({
            stream: stream.kernelState,
            seq: meta.seq,
            terminal: false,
          });
          if (decision.action === "CloseSequenceViolation") {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                meta.seq <= stream.kernelState.last_acked_seq
                  ? `Non-monotonic replay ${frameType} seq ${meta.seq} after ${stream.kernelState.last_acked_seq}`
                  : `Out-of-order ${frameType} seq ${meta.seq} (expected ${
                    stream.kernelState.last_acked_seq + 1
                  })`,
              );
            } catch {
              // ignore
            }
            return;
          }
          stream.kernelState = decision.next_stream;
          if (decision.action === "DuplicateAck") {
            sendToConn(
              conn,
              op.makeAck(
                meta.id,
                decision.ack_seq ?? stream.kernelState.last_acked_seq,
              ) as S2CFrame,
              true,
            );
            continue;
          }
          stream.callbacks.onEvent?.(frame);
          sendToConn(
            conn,
            op.makeAck(
              meta.id,
              decision.ack_seq ?? stream.kernelState.last_acked_seq,
            ) as S2CFrame,
            true,
          );
        } else if (role === "stream_replay_sync" && op.getReplaySyncMeta) {
          const meta = op.getReplaySyncMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.id));
          if (
            !stream ||
            stream.peerId !== conn.peerId ||
            stream.settled ||
            isEpochStale(stream, meta.epoch)
          ) {
            continue;
          }
          if (
            !Number.isSafeInteger(meta.syncedSeq) ||
            meta.syncedSeq < 0 ||
            meta.syncedSeq >= MAX_SAFE_INT53
          ) {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Invalid ${frameType} syncedSeq ${meta.syncedSeq}`,
              );
            } catch {
              // ignore
            }
            return;
          }
          const syncOut = server_recv_replay_sync({
            stream: stream.kernelState,
            synced_seq: meta.syncedSeq,
          });
          if (syncOut.action === "CloseSequenceViolation") {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Unexpected ${frameType} (mode=${stream.kernelState.sync_mode}, syncedSeq=${meta.syncedSeq}, lastAckedSeq=${stream.kernelState.last_acked_seq})`,
              );
            } catch {
              // ignore
            }
            return;
          }
          stream.kernelState = syncOut.next_stream;
        } else if (role === "stream_child_request" && op.childRpc) {
          const childDef = op.childRpc;
          const meta = childDef.getRequestMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.streamId));
          if (
            !stream ||
            stream.peerId !== conn.peerId ||
            stream.settled ||
            isEpochStale(stream, meta.epoch)
          ) {
            sendToConn(
              conn,
              childDef.makeRejectedResponse(
                meta.streamId,
                meta.requestId,
                `${opName} is no longer active`,
              ) as S2CFrame,
              true,
            );
            continue;
          }
          const existing = stream.childRpcs.get(meta.requestId);
          if (existing) {
            if (existing.status === "resolved") {
              sendToConn(conn, existing.response as S2CFrame, true);
            }
            continue;
          }
          const handler = stream.callbacks.onChildRpc;
          if (!handler) {
            sendToConn(
              conn,
              childDef.makeRejectedResponse(
                meta.streamId,
                meta.requestId,
                `No childRpc handler registered for ${opName}`,
              ) as S2CFrame,
              true,
            );
            continue;
          }
          if (stream.childRpcs.size >= DEFAULT_MAX_CHILD_RPCS_PER_STREAM) {
            sendToConn(
              conn,
              childDef.makeRejectedResponse(
                meta.streamId,
                meta.requestId,
                `${opName} childRpc capacity (${DEFAULT_MAX_CHILD_RPCS_PER_STREAM}) exceeded`,
              ) as S2CFrame,
              true,
            );
            continue;
          }
          stream.childRpcs.set(meta.requestId, { status: "pending" });
          void Promise.resolve()
            .then(() => handler(frame))
            .then((responseFrame) => {
              stream.childRpcs.set(meta.requestId, {
                status: "resolved",
                response: responseFrame,
              });
              const liveConn = sessions.get(stream.peerId)?.activeConn;
              if (liveConn && liveConn.welcomed && !stream.settled) {
                sendToConn(liveConn, responseFrame as S2CFrame, true);
              }
            })
            .catch((err) => {
              const reason = err instanceof Error ? err.message : String(err);
              const rejected = childDef.makeRejectedResponse(
                meta.streamId,
                meta.requestId,
                reason,
              );
              stream.childRpcs.set(meta.requestId, {
                status: "resolved",
                response: rejected,
              });
              const liveConn = sessions.get(stream.peerId)?.activeConn;
              if (liveConn && liveConn.welcomed && !stream.settled) {
                sendToConn(liveConn, rejected as S2CFrame, true);
              }
            });
        } else if (role === "stream_complete") {
          const meta = op.getCompleteMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.id));
          if (!stream || stream.peerId !== conn.peerId || stream.settled) {
            continue;
          }
          if (isEpochStale(stream, meta.epoch)) {
            finishResumableStream(stream);
            stream.reject(
              new DuplexProtocolError(
                `Stream ${opName} "${meta.id}" rejected due to stale epoch`,
              ),
            );
            continue;
          }
          if (
            !Number.isSafeInteger(meta.seq) ||
            meta.seq < 1 ||
            meta.seq >= MAX_SAFE_INT53
          ) {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Invalid non-safe-integer ${frameType} seq ${meta.seq}`,
              );
            } catch {
              // ignore
            }
            return;
          }
          const decision = server_recv_stream_frame({
            stream: stream.kernelState,
            seq: meta.seq,
            terminal: true,
          });
          if (decision.action !== "DeliverAndAck") {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                meta.seq <= stream.kernelState.last_acked_seq
                  ? `Out-of-order terminal ${frameType} seq ${meta.seq} (lastAckedSeq=${stream.kernelState.last_acked_seq})`
                  : `Out-of-order ${frameType} seq ${meta.seq} (expected ${
                    stream.kernelState.last_acked_seq + 1
                  })`,
              );
            } catch {
              // ignore
            }
            return;
          }
          stream.kernelState = decision.next_stream;
          sendToConn(
            conn,
            op.makeAck(
              meta.id,
              decision.ack_seq ?? stream.kernelState.last_acked_seq,
            ) as S2CFrame,
            true,
          );
          finishResumableStream(stream);
          stream.resolve(frame);
        } else if (role === "stream_error" && op.getErrorMeta) {
          const meta = op.getErrorMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.id));
          if (!stream || stream.peerId !== conn.peerId || stream.settled) {
            continue;
          }
          if (isEpochStale(stream, meta.epoch)) {
            finishResumableStream(stream);
            stream.reject(
              new DuplexProtocolError(
                `Stream ${opName} "${meta.id}" error rejected due to stale epoch`,
              ),
            );
            continue;
          }
          if (
            !Number.isSafeInteger(meta.seq) ||
            meta.seq < 1 ||
            meta.seq >= MAX_SAFE_INT53
          ) {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Invalid non-safe-integer ${frameType} seq ${meta.seq}`,
              );
            } catch {
              // ignore
            }
            return;
          }
          const decision = server_recv_stream_frame({
            stream: stream.kernelState,
            seq: meta.seq,
            terminal: true,
          });
          if (decision.action !== "DeliverAndAck") {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Out-of-order ${frameType} seq ${meta.seq} (expected ${
                  stream.kernelState.last_acked_seq + 1
                })`,
              );
            } catch {
              // ignore
            }
            return;
          }
          stream.kernelState = decision.next_stream;
          sendToConn(
            conn,
            op.makeAck(
              meta.id,
              decision.ack_seq ?? stream.kernelState.last_acked_seq,
            ) as S2CFrame,
            true,
          );
          finishResumableStream(stream);
          stream.reject(
            new DuplexRemoteOperationError(
              conn.peerId,
              opName,
              meta.id,
              frame,
              meta.message,
            ),
          );
        }
      } else if (op.kind === "durable_outbox" && role === "durable_result") {
        const id = op.getResultId(frame);
        session.activeOutboxIds.get(opName)?.delete(id);
        void Promise.resolve()
          .then(() =>
            opts.onDurableResult?.({
              peerId: conn.peerId,
              meta: conn.meta,
              opName,
              id,
              frame,
            })
          )
          .then(() => {
            // Send `ackType` STRICTLY AFTER `onDurableResult` persistence resolves!
            const liveConn = sessions.get(conn.peerId)?.activeConn;
            if (liveConn && liveConn.welcomed) {
              sendToConn(liveConn, op.makeAck(id, frame) as S2CFrame, true);
            }
            const waiter = durableWaiters.get(opKey(opName, id));
            if (
              waiter &&
              !waiter.settled &&
              (waiter.peerId === null || waiter.peerId === conn.peerId)
            ) {
              finishDurableWaiter(waiter);
              waiter.resolve(frame);
            }
          })
          .catch((err) => {
            // Do NOT send ack or settle waiter on persistence error so peer retries on reconnect!
            opts.onLog?.(
              "error",
              "durableOutbox onDurableResult persistence failed; withholding ack",
              {
                protocol: protocol.name,
                peerId: conn.peerId,
                opName,
                id,
                error: err instanceof Error ? err.message : String(err),
              },
            );
          });
      }
    }
  };

  const attachSocket: DuplexServerHub<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps,
    TPeerMeta,
    TStreamMeta
  >["attachSocket"] = (peer, socket) => {
    if (closed) {
      try {
        socket.close(1001, `${protocol.name} hub shutting down`);
      } catch {
        // ignore
      }
      return;
    }

    const session = getOrCreateSession(peer.peerId, peer.meta);
    const prev = session.activeConn;
    if (prev) {
      clearConnTimers(prev);
      session.activeConn = null;
      // Reject ephemeral RPCs bound to the superseded socket immediately.
      for (const ep of [...ephemeralRpcs.values()]) {
        if (ep.connToken === prev.connToken && !ep.settled) {
          finishEphemeral(ep);
          ep.reject(
            new DuplexDisconnectError({
              peerId: peer.peerId,
              operationName: ep.opName,
              correlationId: ep.id,
              closeCode: protocol.closeCodes.SUPERSEDED,
              closeReason: `Superseded by newer ${protocol.name} connection`,
            }),
          );
        }
      }
      try {
        prev.socket.close(
          protocol.closeCodes.SUPERSEDED,
          `Superseded by newer ${protocol.name} connection`,
        );
      } catch {
        // ignore
      }
    }

    const nowMs = now();
    const conn: InternalTransportConn<TPeerMeta> = {
      connToken: Symbol(peer.peerId),
      peerId: peer.peerId,
      meta: peer.meta,
      socket,
      welcomed: false,
      negotiatedVersion: localMax,
      connectedAtMs: nowMs,
      lastActivityMs: nowMs,
      lastWatchdogTickMs: nowMs,
      lastPingSentMs: 0,
      missedPings: 0,
      helloTimer: setTimeout(() => {
        if (!conn.welcomed && session.activeConn === conn) {
          clearConnTimers(conn);
          session.activeConn = null;
          cleanupSessionIfIdle(peer.peerId);
          try {
            socket.close(
              protocol.closeCodes.HANDSHAKE_FAILED,
              `Missing ${protocol.handshake.helloType} handshake`,
            );
          } catch {
            // ignore
          }
        }
      }, helloTimeoutMs),
      watchdogTimer: null,
    };
    unrefTimer(conn.helloTimer);
    session.activeConn = conn;

    socket.addEventListener("message", (ev) => {
      if (session.activeConn !== conn) return;
      const parsed = parseDuplexInboundFrame(protocol.clientToServer, ev.data, {
        discriminator: protocol.discriminator,
        maxFrameBytes: protocol.maxFrameBytes,
        negotiatedVersion: conn.welcomed ? conn.negotiatedVersion : null,
      });
      if (!parsed.ok) {
        clearConnTimers(conn);
        if (session.activeConn === conn) session.activeConn = null;
        cleanupSessionIfIdle(conn.peerId);
        try {
          socket.close(protocol.closeCodes.INVALID_FRAME, parsed.message);
        } catch {
          // ignore
        }
        return;
      }

      conn.lastActivityMs = now();
      conn.missedPings = 0;

      if (!conn.welcomed) {
        if (parsed.type !== protocol.handshake.helloType) {
          clearConnTimers(conn);
          if (session.activeConn === conn) session.activeConn = null;
          cleanupSessionIfIdle(conn.peerId);
          try {
            socket.close(
              protocol.closeCodes.HANDSHAKE_FAILED,
              `Expected "${protocol.handshake.helloType}" as first frame`,
            );
          } catch {
            // ignore
          }
          return;
        }
        handleHelloFrame(session, conn, parsed.frame as HelloFrame);
        return;
      }

      if (parsed.type === protocol.handshake.helloType) {
        // Duplicate hello on an already-welcomed socket is ignored cleanly.
        return;
      }

      handleOperationFrame(session, conn, parsed.type, parsed.frame);
      if (session.activeConn === conn && conn.welcomed) {
        opts.onMessage?.({
          peerId: conn.peerId,
          meta: conn.meta,
          negotiatedVersion: conn.negotiatedVersion,
          frame: parsed.frame,
        });
      }
    });

    socket.addEventListener("close", (ev) => {
      clearConnTimers(conn);
      // Reject every ephemeralRpc bound to THIS TransportSocket immediately.
      for (const ep of [...ephemeralRpcs.values()]) {
        if (ep.connToken === conn.connToken && !ep.settled) {
          finishEphemeral(ep);
          ep.reject(
            new DuplexDisconnectError({
              peerId: conn.peerId,
              operationName: ep.opName,
              correlationId: ep.id,
              closeCode: ev?.code,
              closeReason: ev?.reason,
            }),
          );
        }
      }

      if (session.activeConn !== conn) return;
      session.activeConn = null;
      session.activeOutboxIds.clear();

      const hasWork = !closed && hasUnsettledWork(conn.peerId);
      const enteringGrace = hasWork && disconnectGraceMs > 0;

      if (hasWork) {
        if (disconnectGraceMs === 0) {
          expirePeerGrace(
            conn.peerId,
            `Peer "${conn.peerId}" disconnected (reconnect grace disabled)`,
          );
        } else {
          for (const stream of resumableStreams.values()) {
            if (stream.peerId === conn.peerId && !stream.settled) {
              opts.onStreamDisconnectedGrace?.(streamView(stream));
            }
          }
          clearDisconnectGrace(session);
          session.disconnectGraceDeadlineMs = now() + disconnectGraceMs;
          session.disconnectGraceTimer = setTimeout(() => {
            expirePeerGrace(
              conn.peerId,
              `Peer "${conn.peerId}" did not reconnect within ${disconnectGraceMs}ms`,
            );
          }, disconnectGraceMs);
          unrefTimer(session.disconnectGraceTimer);
        }
      }

      if (conn.welcomed) {
        opts.onPeerDisconnected?.({
          peerId: conn.peerId,
          meta: conn.meta,
          code: ev?.code,
          reason: ev?.reason,
          enteringReconnectGrace: enteringGrace,
        });
      }
      cleanupSessionIfIdle(conn.peerId);
    });

    socket.addEventListener("error", () => {
      // Cleanup runs in the close handler.
    });
  };

  const getActiveWelcomedConn = (
    peerId: string,
  ): InternalTransportConn<TPeerMeta> | null => {
    const conn = sessions.get(peerId)?.activeConn ?? null;
    if (!conn || !conn.welcomed || conn.socket.readyState !== WS_OPEN) {
      return null;
    }
    return conn;
  };

  return {
    protocol,
    attachSocket,

    updatePeerMeta(peerId, meta) {
      const session = sessions.get(peerId);
      if (session) {
        session.meta = meta;
        if (session.activeConn) session.activeConn.meta = meta;
      }
    },

    isConnected(peerId) {
      return getActiveWelcomedConn(peerId) !== null;
    },

    getPeerSession(peerId) {
      const session = sessions.get(peerId);
      if (!session) return null;
      const conn = getActiveWelcomedConn(peerId);
      return {
        peerId: session.peerId,
        meta: session.meta,
        connected: conn !== null,
        protocolVersion: conn
          ? conn.negotiatedVersion
          : session.lastProtocolVersion,
        lastHello: session.lastHello,
        connectedAtMs: conn ? conn.connectedAtMs : null,
        lastActivityMs: conn ? conn.lastActivityMs : null,
        reconnectGraceDeadlineMs: getReconnectGraceDeadlineMs(peerId),
      };
    },

    listConnectedPeers() {
      const list: DuplexServerPeerView<TPeerMeta, HelloFrame>[] = [];
      for (const session of sessions.values()) {
        const conn = getActiveWelcomedConn(session.peerId);
        if (!conn) continue;
        list.push({
          peerId: session.peerId,
          meta: session.meta,
          connected: true,
          protocolVersion: conn.negotiatedVersion,
          lastHello: session.lastHello,
          connectedAtMs: conn.connectedAtMs,
          lastActivityMs: conn.lastActivityMs,
          reconnectGraceDeadlineMs: null,
        });
      }
      return list;
    },

    hasUnsettledWork,
    getReconnectGraceDeadlineMs,
    remainingBootGraceMs,

    send(peerId, frame) {
      const conn = getActiveWelcomedConn(peerId);
      if (!conn) return { ok: false };
      return sendToConn(conn, frame, true);
    },

    callEphemeralRpc<TRes = C2SFrame>(
      peerId: string,
      opName: keyof TOps & string,
      request: S2CFrame,
      callOpts?: {
        readonly timeoutMs?: number | undefined;
        readonly signal?: AbortSignal | undefined;
        readonly onProgress?: ((frame: C2SFrame) => void) | undefined;
      },
    ): Promise<TRes> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "ephemeral_rpc") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown ephemeral_rpc operation "${opName}"`,
          ),
        );
      }
      const conn = getActiveWelcomedConn(peerId);
      if (!conn) {
        return Promise.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: opName,
            correlationId: op.getRequestId(request),
            message: `Peer "${peerId}" is not connected`,
          }),
        );
      }
      if (callOpts?.signal?.aborted) {
        return Promise.reject(new Error(`${opName} aborted before dispatch`));
      }
      const id = op.getRequestId(request);
      const key = opKey(opName, id);
      if (ephemeralRpcs.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(`Duplicate in-flight ${opName} "${id}"`),
        );
      }

      return new Promise<TRes>((resolve, reject) => {
        const entry: PendingEphemeralEntry = {
          opName,
          id,
          peerId,
          connToken: conn.connToken,
          settled: false,
          timer: null,
          cleanupAbort: null,
          onProgress: callOpts?.onProgress as
            | ((msg: unknown) => void)
            | undefined,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        if (callOpts?.timeoutMs !== undefined && callOpts.timeoutMs > 0) {
          const timeoutMs = callOpts.timeoutMs;
          entry.timer = setTimeout(() => {
            if (entry.settled) return;
            finishEphemeral(entry);
            if (op.makeCancel) {
              const live = getActiveWelcomedConn(peerId);
              if (live && live.connToken === conn.connToken) {
                sendToConn(
                  live,
                  op.makeCancel(id, "timed out") as S2CFrame,
                  true,
                );
              }
            }
            reject(new DuplexTimeoutError(peerId, opName, id, timeoutMs));
          }, timeoutMs);
          unrefTimer(entry.timer);
        }
        if (callOpts?.signal) {
          const onAbort = () => {
            if (entry.settled) return;
            finishEphemeral(entry);
            if (op.makeCancel) {
              const live = getActiveWelcomedConn(peerId);
              if (live && live.connToken === conn.connToken) {
                sendToConn(
                  live,
                  op.makeCancel(id, "aborted") as S2CFrame,
                  true,
                );
              }
            }
            reject(new Error(`${opName} "${id}" aborted`));
          };
          callOpts.signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanupAbort = () =>
            callOpts.signal?.removeEventListener("abort", onAbort);
        }

        ephemeralRpcs.set(key, entry);
        const sent = sendToConn(conn, request, true);
        if (!sent.ok) {
          finishEphemeral(entry);
          reject(
            sent.error ??
              new DuplexDisconnectError({
                peerId,
                operationName: opName,
                correlationId: id,
                message:
                  `Failed to transmit ${opName} "${id}" to peer "${peerId}"`,
              }),
          );
        }
      });
    },

    callResumableRpc<TRes = C2SFrame>(
      peerId: string,
      opName: keyof TOps & string,
      request: S2CFrame,
      callOpts?: {
        readonly timeoutMs?: number | undefined;
        readonly signal?: AbortSignal | undefined;
      },
    ): Promise<TRes> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_rpc") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown resumable_rpc operation "${opName}"`,
          ),
        );
      }
      const conn = getActiveWelcomedConn(peerId);
      if (!conn) {
        return Promise.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: opName,
            correlationId: op.getRequestId(request),
            message: `Peer "${peerId}" is not connected`,
          }),
        );
      }
      if (callOpts?.signal?.aborted) {
        return Promise.reject(new Error(`${opName} aborted before dispatch`));
      }
      const id = op.getRequestId(request);
      const key = opKey(opName, id);
      if (resumableRpcs.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(`Duplicate in-flight ${opName} "${id}"`),
        );
      }

      return new Promise<TRes>((resolve, reject) => {
        const entry: PendingResumableRpcEntry = {
          opName,
          id,
          peerId,
          settled: false,
          reattached: true,
          timer: null,
          cleanupAbort: null,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        if (callOpts?.timeoutMs !== undefined && callOpts.timeoutMs > 0) {
          const timeoutMs = callOpts.timeoutMs;
          entry.timer = setTimeout(() => {
            if (entry.settled) return;
            finishResumableRpc(entry);
            if (op.makeCancel) {
              const live = getActiveWelcomedConn(peerId);
              if (live) {
                sendToConn(
                  live,
                  op.makeCancel(id, "timed out") as S2CFrame,
                  true,
                );
              }
            }
            reject(new DuplexTimeoutError(peerId, opName, id, timeoutMs));
          }, timeoutMs);
          unrefTimer(entry.timer);
        }
        if (callOpts?.signal) {
          const onAbort = () => {
            if (entry.settled) return;
            finishResumableRpc(entry);
            if (op.makeCancel) {
              const live = getActiveWelcomedConn(peerId);
              if (live) {
                sendToConn(
                  live,
                  op.makeCancel(id, "aborted") as S2CFrame,
                  true,
                );
              }
            }
            reject(new Error(`${opName} "${id}" aborted`));
          };
          callOpts.signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanupAbort = () =>
            callOpts.signal?.removeEventListener("abort", onAbort);
        }

        resumableRpcs.set(key, entry);
        const sent = sendToConn(conn, request, true);
        if (!sent.ok) {
          finishResumableRpc(entry);
          reject(
            sent.error ??
              new DuplexDisconnectError({
                peerId,
                operationName: opName,
                correlationId: id,
                message:
                  `Failed to transmit ${opName} "${id}" to peer "${peerId}"`,
              }),
          );
        }
      });
    },

    seedReattachableRpc<TRes = C2SFrame>(
      peerId: string,
      opName: keyof TOps & string,
      seed: { readonly id: string; readonly timeoutMs?: number | undefined },
    ): Promise<TRes> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_rpc") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown resumable_rpc operation "${opName}"`,
          ),
        );
      }
      const key = opKey(opName, seed.id);
      if (resumableRpcs.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(`Duplicate seeded ${opName} "${seed.id}"`),
        );
      }
      return new Promise<TRes>((resolve, reject) => {
        const entry: PendingResumableRpcEntry = {
          opName,
          id: seed.id,
          peerId,
          settled: false,
          reattached: false,
          timer: null,
          cleanupAbort: null,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        if (seed.timeoutMs !== undefined && seed.timeoutMs > 0) {
          const timeoutMs = seed.timeoutMs;
          entry.timer = setTimeout(() => {
            if (entry.settled) return;
            finishResumableRpc(entry);
            reject(new DuplexTimeoutError(peerId, opName, seed.id, timeoutMs));
          }, timeoutMs);
          unrefTimer(entry.timer);
        }
        resumableRpcs.set(key, entry);
        armBootGraceTimerIfNeeded();
      });
    },

    cancelResumableRpc(opName, id, reason, rejectError) {
      const op = protocol.operations[opName];
      const entry = resumableRpcs.get(opKey(opName, id));
      if (!entry || entry.settled) return false;
      if (op && op.kind === "resumable_rpc" && op.makeCancel) {
        const live = getActiveWelcomedConn(entry.peerId);
        if (live) {
          sendToConn(live, op.makeCancel(id, reason) as S2CFrame, true);
        }
      }
      finishResumableRpc(entry);
      entry.reject(
        rejectError ?? new Error(reason ?? `${opName} "${id}" cancelled`),
      );
      return true;
    },

    listActiveRpcIds(peerId, opName) {
      const out: string[] = [];
      for (const entry of resumableRpcs.values()) {
        if (
          entry.peerId === peerId &&
          !entry.settled &&
          (opName === undefined || entry.opName === opName)
        ) {
          out.push(entry.id);
        }
      }
      for (const entry of ephemeralRpcs.values()) {
        if (
          entry.peerId === peerId &&
          !entry.settled &&
          (opName === undefined || entry.opName === opName)
        ) {
          out.push(entry.id);
        }
      }
      return out;
    },

    callResumableStream<
      TComplete = C2SFrame,
      TEv = C2SFrame,
      TChildReq = C2SFrame,
      TChildRes = S2CFrame,
    >(
      peerId: string,
      opName: keyof TOps & string,
      request: S2CFrame,
      callbacks?: ResumableStreamCallbacks<TEv, TChildReq, TChildRes>,
      callOpts?: {
        readonly signal?: AbortSignal | undefined;
        readonly metadata?: TStreamMeta | undefined;
      },
    ): Promise<TComplete> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_stream") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown resumable_stream operation "${opName}"`,
          ),
        );
      }
      const reqMeta = op.getRequestMeta(request);
      const conn = getActiveWelcomedConn(peerId);
      if (!conn) {
        return Promise.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: opName,
            correlationId: reqMeta.id,
            message: `Peer "${peerId}" is not connected`,
          }),
        );
      }
      if (callOpts?.signal?.aborted) {
        return Promise.reject(new Error(`${opName} aborted before dispatch`));
      }
      const key = opKey(opName, reqMeta.id);
      if (resumableStreams.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(
            `Duplicate in-flight ${opName} "${reqMeta.id}"`,
          ),
        );
      }

      return new Promise<TComplete>((resolve, reject) => {
        const entry: PendingResumableStreamEntry<TStreamMeta> = {
          opName,
          id: reqMeta.id,
          peerId,
          epoch: reqMeta.epoch,
          metadata: callOpts?.metadata as TStreamMeta,
          kernelState: {
            last_acked_seq: 0,
            reattach_max_seq: 0,
            reattach_acked_seq: 0,
            sync_mode: op.replaySyncType !== undefined &&
                conn.negotiatedVersion !== null &&
                conn.negotiatedVersion >=
                  (protocol.clientToServer[op.replaySyncType]?.sinceVersion ??
                    protocol.minVersion)
              ? "ReplaySyncLive"
              : "Legacy",
            tail_eviction_boundary: null,
            reattached: true,
          },
          settled: false,
          cancelSettleTimer: null,
          cleanupAbort: null,
          childRpcs: new Map(),
          callbacks: (callbacks ?? {}) as ResumableStreamCallbacks<
            unknown,
            unknown,
            unknown
          >,
          resolve: resolve as (res: unknown) => void,
          reject,
        };

        if (callOpts?.signal) {
          const onAbort = () => {
            if (entry.settled) return;
            const live = getActiveWelcomedConn(peerId);
            if (live && op.makeCancel) {
              sendToConn(
                live,
                op.makeCancel(reqMeta.id, "aborted") as S2CFrame,
                true,
              );
            }
            finishResumableStream(entry);
            reject(new Error(`${opName} "${reqMeta.id}" aborted`));
          };
          callOpts.signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanupAbort = () =>
            callOpts.signal?.removeEventListener("abort", onAbort);
        }

        resumableStreams.set(key, entry);
        const sent = sendToConn(conn, request, true);
        if (!sent.ok) {
          finishResumableStream(entry);
          reject(
            sent.error ??
              new DuplexDisconnectError({
                peerId,
                operationName: opName,
                correlationId: reqMeta.id,
                message:
                  `Failed to transmit ${opName} "${reqMeta.id}" to peer "${peerId}"`,
              }),
          );
        }
      });
    },

    seedReattachableStream<
      TComplete = C2SFrame,
      TEv = C2SFrame,
      TChildReq = C2SFrame,
      TChildRes = S2CFrame,
    >(
      peerId: string,
      opName: keyof TOps & string,
      seed: {
        readonly id: string;
        readonly epoch?: number | undefined;
        readonly lastAckedSeq?: number | undefined;
        readonly metadata: TStreamMeta;
        readonly callbacks?:
          | ResumableStreamCallbacks<TEv, TChildReq, TChildRes>
          | undefined;
      },
    ): Promise<TComplete> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_stream") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown resumable_stream operation "${opName}"`,
          ),
        );
      }
      const key = opKey(opName, seed.id);
      if (resumableStreams.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(`Duplicate seeded ${opName} "${seed.id}"`),
        );
      }
      return new Promise<TComplete>((resolve, reject) => {
        const initialAcked = Math.max(0, seed.lastAckedSeq ?? 0);
        const entry: PendingResumableStreamEntry<TStreamMeta> = {
          opName,
          id: seed.id,
          peerId,
          epoch: seed.epoch,
          metadata: seed.metadata,
          kernelState: {
            last_acked_seq: initialAcked,
            reattach_max_seq: initialAcked,
            reattach_acked_seq: initialAcked,
            sync_mode: "Legacy",
            tail_eviction_boundary: null,
            reattached: false,
          },
          settled: false,
          cancelSettleTimer: null,
          cleanupAbort: null,
          childRpcs: new Map(),
          callbacks: (seed.callbacks ?? {}) as ResumableStreamCallbacks<
            unknown,
            unknown,
            unknown
          >,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        resumableStreams.set(key, entry);
        armBootGraceTimerIfNeeded();
      });
    },

    updateStreamMetadata(opName, id, updater) {
      const entry = resumableStreams.get(opKey(opName, id));
      if (!entry || entry.settled) return false;
      entry.metadata = updater(entry.metadata);
      return true;
    },

    getActiveStream(opName, id) {
      const entry = resumableStreams.get(opKey(opName, id));
      if (!entry || entry.settled) return null;
      return streamView(entry);
    },

    listActiveStreams(peerId, opName) {
      const out: TrackedResumableStreamView<TStreamMeta>[] = [];
      for (const entry of resumableStreams.values()) {
        if (entry.settled) continue;
        if (peerId !== undefined && entry.peerId !== peerId) continue;
        if (opName !== undefined && entry.opName !== opName) continue;
        out.push(streamView(entry));
      }
      return out;
    },

    cancelResumableStream(opName, id, cancelOpts) {
      const op = protocol.operations[opName];
      const entry = resumableStreams.get(opKey(opName, id));
      if (!entry || entry.settled) return false;
      const reason = cancelOpts?.reason ?? "Cancelled";
      const live = getActiveWelcomedConn(entry.peerId);
      const sentCancel = Boolean(
        live &&
          op &&
          op.kind === "resumable_stream" &&
          op.makeCancel &&
          sendToConn(live, op.makeCancel(id, reason) as S2CFrame, true).ok,
      );
      const graceMs = cancelOpts?.settleGraceMs ?? 0;
      if (sentCancel && graceMs > 0) {
        if (entry.cancelSettleTimer === null) {
          entry.cancelSettleTimer = setTimeout(() => {
            if (entry.settled) return;
            finishResumableStream(entry);
            entry.reject(
              cancelOpts?.rejectError ??
                new Error(`${opName} "${id}" cancelled: ${reason}`),
            );
          }, graceMs);
          unrefTimer(entry.cancelSettleTimer);
        }
        return true;
      }
      finishResumableStream(entry);
      entry.reject(
        cancelOpts?.rejectError ??
          new Error(`${opName} "${id}" cancelled: ${reason}`),
      );
      return true;
    },

    dispatchDurableOutbox(peerId, opName, dispatchFrame) {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "durable_outbox") {
        throw new DuplexProtocolError(
          `Unknown durable_outbox operation "${opName}"`,
        );
      }
      const session = sessions.get(peerId);
      const conn = getActiveWelcomedConn(peerId);
      if (!session || !conn) return false;
      const id = op.getDispatchId(dispatchFrame);
      let set = session.activeOutboxIds.get(opName);
      if (!set) {
        set = new Set();
        session.activeOutboxIds.set(opName, set);
      }
      set.add(id);
      const sent = sendToConn(conn, dispatchFrame, true);
      if (!sent.ok) {
        set.delete(id);
        return false;
      }
      return true;
    },

    dispatchDurableOutboxAndWait<TResult = C2SFrame>(
      peerId: string,
      opName: keyof TOps & string,
      dispatchFrame: S2CFrame,
      waitOpts?: { readonly timeoutMs?: number | undefined },
    ): Promise<TResult> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "durable_outbox") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown durable_outbox operation "${opName}"`,
          ),
        );
      }
      const id = op.getDispatchId(dispatchFrame);
      // Register waiter BEFORE sending over wire so synchronous loopback results never race.
      const waiterPromise = this.waitForDurableOutbox<TResult>(opName, id, {
        peerId,
        timeoutMs: waitOpts?.timeoutMs,
      });
      if (!this.dispatchDurableOutbox(peerId, opName, dispatchFrame)) {
        const w = durableWaiters.get(opKey(opName, id));
        if (w) finishDurableWaiter(w);
        void waiterPromise.catch(() => {});
        return Promise.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: opName,
            correlationId: id,
            message: `Peer "${peerId}" is not connected`,
          }),
        );
      }
      return waiterPromise;
    },

    waitForDurableOutbox<TResult = C2SFrame>(
      opName: keyof TOps & string,
      id: string,
      waitOpts?: {
        readonly peerId?: string | undefined;
        readonly timeoutMs?: number | undefined;
      },
    ): Promise<TResult> {
      const key = opKey(opName, id);
      const prev = durableWaiters.get(key);
      if (prev) finishDurableWaiter(prev);

      return new Promise<TResult>((resolve, reject) => {
        const timeoutMs = waitOpts?.timeoutMs ?? 120_000;
        const entry: PendingDurableWaiter = {
          opName,
          id,
          peerId: waitOpts?.peerId ?? null,
          settled: false,
          timer: timeoutMs > 0
            ? setTimeout(() => {
              if (entry.settled) return;
              finishDurableWaiter(entry);
              reject(
                new DuplexTimeoutError(
                  waitOpts?.peerId ?? "unknown",
                  opName,
                  id,
                  timeoutMs,
                ),
              );
            }, timeoutMs)
            : null,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        if (entry.timer !== null) unrefTimer(entry.timer);
        durableWaiters.set(key, entry);
      });
    },

    hasActiveDurableOutboxOnWire(peerId, opName, id) {
      return Boolean(
        sessions.get(peerId)?.activeOutboxIds.get(opName)?.has(id),
      );
    },

    disconnectPeer(peerId, discOpts) {
      const session = sessions.get(peerId);
      if (!session) return false;
      clearDisconnectGrace(session);
      const conn = session.activeConn;
      session.activeConn = null;
      session.activeOutboxIds.clear();

      if (discOpts?.rejectActiveWork) {
        const errFactory = (opName: string, id: string) =>
          discOpts.rejectError ??
            new DuplexDisconnectError({
              peerId,
              operationName: opName,
              correlationId: id,
              closeCode: discOpts.code,
              closeReason: discOpts.reason,
            });
        for (const stream of [...resumableStreams.values()]) {
          if (stream.peerId === peerId && !stream.settled) {
            finishResumableStream(stream);
            stream.reject(errFactory(stream.opName, stream.id));
          }
        }
        for (const rpc of [...resumableRpcs.values()]) {
          if (rpc.peerId === peerId && !rpc.settled) {
            finishResumableRpc(rpc);
            rpc.reject(errFactory(rpc.opName, rpc.id));
          }
        }
        for (const waiter of [...durableWaiters.values()]) {
          if (waiter.peerId === peerId && !waiter.settled) {
            finishDurableWaiter(waiter);
            waiter.reject(errFactory(waiter.opName, waiter.id));
          }
        }
      }

      if (!conn) {
        cleanupSessionIfIdle(peerId);
        return false;
      }
      clearConnTimers(conn);
      for (const ep of [...ephemeralRpcs.values()]) {
        if (ep.connToken === conn.connToken && !ep.settled) {
          finishEphemeral(ep);
          ep.reject(
            discOpts?.rejectError ??
              new DuplexDisconnectError({
                peerId,
                operationName: ep.opName,
                correlationId: ep.id,
                closeCode: discOpts?.code,
                closeReason: discOpts?.reason,
              }),
          );
        }
      }
      cleanupSessionIfIdle(peerId);
      try {
        conn.socket.close(
          discOpts?.code ?? protocol.closeCodes.UNAUTHORIZED_PEER,
          discOpts?.reason ?? "Disconnected by server",
        );
      } catch {
        // ignore
      }
      return true;
    },

    tickWatchdog() {
      for (const session of sessions.values()) {
        if (session.activeConn) {
          evaluateWatchdogForConn(session.activeConn);
        }
      }
    },

    tickGraceTimers() {
      const nowMs = now();
      if (bootGraceTimer !== null && nowMs >= bootedAtMs + bootGraceMs) {
        expireBootOrphans();
      }
      for (const session of sessions.values()) {
        if (
          session.disconnectGraceDeadlineMs !== null &&
          nowMs >= session.disconnectGraceDeadlineMs
        ) {
          expirePeerGrace(
            session.peerId,
            `Peer "${session.peerId}" did not reconnect within ${disconnectGraceMs}ms`,
          );
        }
      }
    },

    close(closeOpts) {
      closed = true;
      if (bootGraceTimer !== null) {
        clearTimeout(bootGraceTimer);
        bootGraceTimer = null;
      }
      for (const session of sessions.values()) {
        clearDisconnectGrace(session);
        const conn = session.activeConn;
        session.activeConn = null;
        if (conn) {
          clearConnTimers(conn);
          try {
            conn.socket.close(
              closeOpts?.code ?? 1001,
              closeOpts?.reason ?? `${protocol.name} hub shutting down`,
            );
          } catch {
            // ignore
          }
        }
      }
      for (const ep of [...ephemeralRpcs.values()]) {
        finishEphemeral(ep);
        ep.reject(new DuplexProtocolError(`${protocol.name} hub closed`));
      }
      for (const rpc of [...resumableRpcs.values()]) {
        finishResumableRpc(rpc);
        rpc.reject(new DuplexProtocolError(`${protocol.name} hub closed`));
      }
      for (const stream of [...resumableStreams.values()]) {
        finishResumableStream(stream);
        stream.reject(new DuplexProtocolError(`${protocol.name} hub closed`));
      }
      for (const waiter of [...durableWaiters.values()]) {
        finishDurableWaiter(waiter);
        waiter.reject(new DuplexProtocolError(`${protocol.name} hub closed`));
      }
      sessions.clear();
    },
  };
}
