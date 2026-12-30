/**
 * 1,000-seed Differential Randomized Testing (Lean `te-oracle eval-kernel duplex`
 * ↔ TypeScript `src/protocol/duplex/kernel_generated.ts`) and 1,000-seed
 * Deterministic Simulation Testing (DST) of the real `createDuplexServerHub`,
 * `createDuplexClientPeer`, `PriorityReplayBuffer`, and rolling-upgrade wire
 * gating backed by `DuplexKernel`.
 *
 * Run by `./scripts/test-formal`, which builds `te-oracle` and passes its path
 * in `TE_ORACLE`.
 */

import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import {
  createDuplexClientPeer,
  createDuplexServerHub,
  createInMemoryDuplexSocketPair,
  defineDuplexProtocol,
  DUPLEX_CLOSE_CODES,
  parseDuplexInboundFrame,
  prepareDuplexOutboundFrame,
  resumableStream,
} from "../../src/protocol/duplex.ts";
import { generateDuplexDrtVectors } from "./duplex_drt_vectors.ts";

const oraclePath = Deno.env.get("TE_ORACLE");
if (!oraclePath) {
  throw new Error("TE_ORACLE is not set; run ./scripts/test-formal");
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// =============================================================================
// 1. 1,000-Seed Lean `KernelIR.Eval` ↔ TypeScript Differential Test
// =============================================================================

Deno.test("DuplexKernel DRT: 1,000 seeded adversarial vectors match Lean te-oracle eval-kernel bit-for-bit", async () => {
  const vectors = generateDuplexDrtVectors(1000);
  assertEquals(vectors.length, 1000);

  const child = new Deno.Command(oraclePath!, {
    args: ["eval-kernel", "duplex"],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  const requestPayload = vectors
    .map((v) => JSON.stringify({ fn: v.fn, input: v.input }))
    .join("\n") + "\n";

  const writePromise = (async () => {
    const writer = child.stdin.getWriter();
    await writer.write(encoder.encode(requestPayload));
    await writer.close();
  })();

  const [{ code, stdout, stderr }] = await Promise.all([
    child.output(),
    writePromise,
  ]);

  const errText = decoder.decode(stderr).trim();
  assertEquals(
    code,
    0,
    `te-oracle eval-kernel duplex exited with code ${code}: ${errText}`,
  );

  const lines = decoder
    .decode(stdout)
    .split("\n")
    .filter((l) => l.trim().length > 0);
  assertEquals(lines.length, vectors.length);

  for (let i = 0; i < vectors.length; i++) {
    const vec = vectors[i]!;
    const resp = JSON.parse(lines[i]!) as
      | { readonly ok: true; readonly output: unknown }
      | { readonly ok: false; readonly error: string };
    assert(
      resp.ok,
      `seed=${vec.seed} fn=${vec.fn} oracle failed: ${
        resp.ok ? "" : resp.error
      }`,
    );
    assertEquals(
      resp.output,
      vec.expected,
      `DuplexKernel DRT mismatch on seed=${vec.seed} fn=${vec.fn}`,
    );
  }
});

// =============================================================================
// 2. 1,000-Seed Interleaved Stateful DST on `createDuplexServerHub` + `Peer`
// =============================================================================

const DstDuplexProtocol = defineDuplexProtocol({
  name: "DstDuplexProtocol",
  minVersion: 1,
  maxVersion: 2,
  maxFrameBytes: 8192,
  clientToServer: {
    hello: {
      schema: z.strictObject({
        type: z.literal("hello"),
        protocolVersion: z.number().int().positive(),
        minProtocolVersion: z.number().int().positive().optional(),
        peerId: z.string().min(1),
        activeStreams: z.array(
          z.strictObject({
            id: z.string().min(1),
            lastSeq: z.number().int().nonnegative(),
            minBufferedSeq: z.number().int().positive().optional(),
            maxBufferedSeq: z.number().int().positive().optional(),
            bufferedCount: z.number().int().nonnegative().optional(),
          }),
        ).default([]),
      }),
    },
    pong: {
      schema: z.strictObject({
        type: z.literal("pong"),
        ts: z.number().int(),
      }),
    },
    stream_event: {
      schema: z.strictObject({
        type: z.literal("stream_event"),
        streamId: z.string().min(1),
        seq: z.number().int().positive(),
        kind: z.enum(["low", "high"]),
        dryRun: z.boolean().default(false),
      }),
      fields: {
        dryRun: { sinceVersion: 2, onOlderPeer: "omit_if_default" },
      },
    },
    stream_complete: {
      schema: z.strictObject({
        type: z.literal("stream_complete"),
        streamId: z.string().min(1),
        seq: z.number().int().positive(),
      }),
    },
    stream_error: {
      schema: z.strictObject({
        type: z.literal("stream_error"),
        streamId: z.string().min(1),
        seq: z.number().int().positive(),
        message: z.string(),
      }),
    },
    stream_replay_sync: {
      sinceVersion: 2,
      schema: z.strictObject({
        type: z.literal("stream_replay_sync"),
        streamId: z.string().min(1),
        syncedSeq: z.number().int().nonnegative(),
      }),
    },
  },
  serverToClient: {
    welcome: {
      schema: z.strictObject({
        type: z.literal("welcome"),
        peerId: z.string().min(1),
        protocolVersion: z.number().int().positive(),
        pingIntervalMs: z.number().int().positive().optional(),
        ackedStreamSeqs: z.record(z.string(), z.number().int().nonnegative())
          .default({}),
        staleStreamIds: z.array(z.string()).default([]),
      }),
    },
    ping: {
      schema: z.strictObject({
        type: z.literal("ping"),
        ts: z.number().int(),
      }),
    },
    stream_ack: {
      schema: z.strictObject({
        type: z.literal("stream_ack"),
        streamId: z.string().min(1),
        seq: z.number().int().nonnegative(),
      }),
    },
    stream_start: {
      schema: z.strictObject({
        type: z.literal("stream_start"),
        streamId: z.string().min(1),
      }),
    },
  },
  handshake: {
    helloType: "hello",
    welcomeType: "welcome",
    extractHello: (h) => ({
      peerId: h.peerId,
      protocolVersion: h.protocolVersion,
      minProtocolVersion: h.minProtocolVersion,
      activeStreams: {
        work: h.activeStreams.map((s) => ({
          id: s.id,
          lastSeq: s.lastSeq,
          minBufferedSeq: s.minBufferedSeq,
          maxBufferedSeq: s.maxBufferedSeq,
          bufferedCount: s.bufferedCount,
        })),
      },
    }),
    extractWelcome: (w) => ({
      peerId: w.peerId,
      protocolVersion: w.protocolVersion,
      pingIntervalMs: w.pingIntervalMs,
      ackedStreamSeqs: { work: w.ackedStreamSeqs },
      staleStreamIds: { work: w.staleStreamIds },
    }),
  },
  heartbeat: {
    pingType: "ping",
    pongType: "pong",
    makePing: (nowMs) => ({ type: "ping" as const, ts: nowMs }),
    makePong: (_ping, nowMs) => ({ type: "pong" as const, ts: nowMs }),
  },
  operations: {
    work: resumableStream<
      { type: "stream_start"; streamId: string },
      {
        type: "stream_event";
        streamId: string;
        seq: number;
        kind: "low" | "high";
        dryRun?: boolean;
      },
      { type: "stream_complete"; streamId: string; seq: number },
      { type: "stream_error"; streamId: string; seq: number; message: string },
      { type: "stream_ack"; streamId: string; seq: number },
      unknown,
      unknown,
      unknown,
      { type: "stream_replay_sync"; streamId: string; syncedSeq: number }
    >({
      requestType: "stream_start",
      eventType: "stream_event",
      completeType: "stream_complete",
      errorType: "stream_error",
      ackType: "stream_ack",
      replaySyncType: "stream_replay_sync",
      getRequestMeta: (f) => ({ id: f.streamId }),
      getEventMeta: (f) => ({ id: f.streamId, seq: f.seq }),
      getCompleteMeta: (f) => ({ id: f.streamId, seq: f.seq }),
      getErrorMeta: (f) => ({
        id: f.streamId,
        seq: f.seq,
        message: f.message,
      }),
      getAckMeta: (f) => ({ id: f.streamId, seq: f.seq }),
      getReplaySyncMeta: (f) => ({ id: f.streamId, syncedSeq: f.syncedSeq }),
      makeAck: (id, seq) => ({ type: "stream_ack", streamId: id, seq }),
      makeReplaySync: (id, syncedSeq) => ({
        type: "stream_replay_sync",
        streamId: id,
        syncedSeq,
      }),
    }),
  },
});

function makeDstRng(seed: number) {
  let s = (seed ^ 0x85ebca6b) >>> 0;
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0);
  };
  return {
    int: (n: number): number => next() % n,
    bool: (p = 0.5): boolean => (next() / 0x1_0000_0000) < p,
  };
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

Deno.test("DuplexKernel DST: 1,000 seeded reconnect, eviction, replay_sync, v1/v2 downgrade, and stall scenarios preserve DuplexFixed invariants", async () => {
  for (let seed = 1; seed <= 1000; seed++) {
    const rng = makeDstRng(seed);
    const peerMaxVersion = seed % 5 === 0 ? 1 : 2;
    const maxReplayFrames = 1 + rng.int(4);
    let clockMs = 10_000;
    const pingIntervalMs = 5_000;
    let sawSequenceViolationClose = false;
    let sawHeartbeatCloseOnStall = false;
    let dropNextAcks = false;
    let dropReplaySyncOnce = false;
    const deliveredSeqs: number[] = [];
    let lastDeliveredSeq = 0;
    let activePair: ReturnType<typeof createInMemoryDuplexSocketPair> | null =
      null;

    const hub = createDuplexServerHub({
      protocol: DstDuplexProtocol,
      now: () => clockMs,
      pingIntervalMs,
      deadPeerTimeoutMs: 15_000,
      disconnectGraceMs: 60_000,
      buildWelcome: (ctx) => ({
        type: "welcome" as const,
        peerId: ctx.peerId,
        protocolVersion: ctx.negotiatedVersion,
        pingIntervalMs,
        ackedStreamSeqs: ctx.ackedStreamSeqs.work ?? {},
        staleStreamIds: [...(ctx.staleStreamIds.work ?? [])],
      }),
    });

    const peer = createDuplexClientPeer({
      protocol: DstDuplexProtocol,
      minVersion: 1,
      maxVersion: peerMaxVersion,
      maxReplayFramesPerStream: maxReplayFrames,
      replayEvictionPriorities: [
        (frame) => frame.type === "stream_event" && frame.kind === "low",
      ],
      now: () => clockMs,
      enableWatchdogTimer: false,
      onSocketClosed: ({ code }) => {
        if (code === DUPLEX_CLOSE_CODES.SEQUENCE_VIOLATION) {
          sawSequenceViolationClose = true;
        }
      },
    });

    const connectPair = async () => {
      const pair = createInMemoryDuplexSocketPair({
        filterServerToClient: (raw) => {
          if (!dropNextAcks) return true;
          const parsed = JSON.parse(raw) as { type?: string };
          return parsed.type !== "stream_ack";
        },
        filterClientToServer: (raw) => {
          if (!dropReplaySyncOnce) return true;
          const parsed = JSON.parse(raw) as { type?: string };
          if (parsed.type === "stream_replay_sync") {
            dropReplaySyncOnce = false;
            return false;
          }
          return true;
        },
      });
      activePair = pair;
      hub.attachSocket({ peerId: "peer-1", meta: undefined }, pair.server);
      peer.attachSocket(pair.client, (snap) => ({
        type: "hello",
        protocolVersion: peerMaxVersion,
        minProtocolVersion: 1,
        peerId: "peer-1",
        activeStreams: (snap.activeStreams.work ?? []).map((s) => ({
          id: s.id,
          lastSeq: s.lastSeq,
          ...(s.minBufferedSeq !== undefined
            ? { minBufferedSeq: s.minBufferedSeq }
            : {}),
          ...(s.maxBufferedSeq !== undefined
            ? { maxBufferedSeq: s.maxBufferedSeq }
            : {}),
          bufferedCount: s.bufferedCount,
        })),
      }));
      await flushMicrotasks();
    };

    const dropActivePair = async (reason: string) => {
      const pair = activePair;
      if (pair !== null) {
        activePair = null;
        pair.server.close(1006, reason);
        await flushMicrotasks();
      }
    };

    await connectPair();
    assertEquals(peer.isWelcomed(), true, `seed=${seed}: initial welcome`);
    assertEquals(peer.getNegotiatedVersion(), peerMaxVersion);

    // Start one resumable stream on server and open matching handle on client
    const streamPromise = hub.callResumableStream<{
      type: "stream_complete";
      streamId: string;
      seq: number;
    }>(
      "peer-1",
      "work",
      { type: "stream_start", streamId: "s1" },
      {
        onEvent: (frame) => {
          if (frame.type === "stream_event") {
            assert(
              frame.seq > lastDeliveredSeq,
              `seed=${seed}: duplicate or out-of-order delivery seq=${frame.seq} <= ${lastDeliveredSeq}`,
            );
            lastDeliveredSeq = frame.seq;
            deliveredSeqs.push(frame.seq);
          }
        },
      },
    );
    const streamHandle = peer.openStream("work", {
      id: "s1",
      metadata: undefined,
    });
    await flushMicrotasks();

    // Rolling-upgrade wire gate check: v1 strips default dryRun=false, rejects dryRun=true
    if (peerMaxVersion === 1) {
      const stripped = prepareDuplexOutboundFrame(
        DstDuplexProtocol.clientToServer,
        {
          type: "stream_event",
          streamId: "s1",
          seq: 1,
          kind: "high",
          dryRun: false,
        },
        { negotiatedVersion: 1 },
      );
      assert(stripped.ok, `seed=${seed}: v1 default dryRun should strip`);
      assertEquals(
        "dryRun" in JSON.parse(stripped.serialized),
        false,
        `seed=${seed}: v1 serialized payload must omit dryRun`,
      );
      const rejected = prepareDuplexOutboundFrame(
        DstDuplexProtocol.clientToServer,
        {
          type: "stream_event",
          streamId: "s1",
          seq: 1,
          kind: "high",
          dryRun: true,
        },
        { negotiatedVersion: 1 },
      );
      assertEquals(
        rejected.ok,
        false,
        `seed=${seed}: v1 non-default dryRun must reject`,
      );
      const inboundRejected = parseDuplexInboundFrame(
        DstDuplexProtocol.clientToServer,
        JSON.stringify({
          type: "stream_event",
          streamId: "s1",
          seq: 1,
          kind: "high",
          dryRun: true,
        }),
        { negotiatedVersion: 1 },
      );
      assertEquals(inboundRejected.ok, false);
    }

    const steps = 6 + rng.int(10);
    for (let i = 0; i < steps; i++) {
      const action = rng.int(8);
      if (action === 0 || action === 1 || action === 2) {
        // Emit low-priority or high-priority frame (online, offline, or with dropped ACKs!)
        dropNextAcks = rng.bool(0.35);
        const kind = rng.bool(0.6) ? "low" : "high";
        streamHandle.emitEvent((seq) => ({
          type: "stream_event",
          streamId: "s1",
          seq,
          kind,
          dryRun: false,
        }));
        assert(
          streamHandle.bufferedCount <= maxReplayFrames,
          `seed=${seed}: replay buffer exceeded capacity ${maxReplayFrames}`,
        );
        await flushMicrotasks();
        dropNextAcks = false;
      } else if (action === 3) {
        // Disconnect transport (may trigger offline emits & priority eviction next!)
        await dropActivePair("simulated drop");
      } else if (action === 4) {
        // Reconnect transport if disconnected (occasionally dropping replay_sync and
        // re-disconnecting mid-ReplaySyncReplaying to exercise non-atomic replay!)
        if (activePair === null) {
          const midReplayDrop = peerMaxVersion === 2 && rng.bool(0.25);
          dropReplaySyncOnce = midReplayDrop;
          await connectPair();
          if (midReplayDrop) {
            await dropActivePair("mid-replay disconnect before replay_sync");
            dropReplaySyncOnce = false;
          }
        }
      } else if (action === 5) {
        // Event-loop stall (> 0.75 * pingIntervalMs): watchdog MUST defer eviction
        clockMs += pingIntervalMs + Math.floor(pingIntervalMs * 0.9) + 100;
        const wasWelcomed = peer.isWelcomed();
        hub.tickWatchdog();
        peer.tickWatchdog();
        await flushMicrotasks();
        if (wasWelcomed && !peer.isWelcomed()) {
          sawHeartbeatCloseOnStall = true;
        }
      } else if (action === 6) {
        // Normal (non-stall) watchdog tick: ping/pong keeps active socket alive
        clockMs += pingIntervalMs;
        const wasWelcomed = peer.isWelcomed();
        hub.tickWatchdog();
        peer.tickWatchdog();
        await flushMicrotasks();
        if (wasWelcomed) {
          assertEquals(
            peer.isWelcomed(),
            true,
            `seed=${seed}: live peer with healthy ping/pong closed prematurely`,
          );
        }
      } else {
        // Burst emit multiple frames (including over-capacity eviction while offline/online)
        const burst = 2 + rng.int(3);
        for (let b = 0; b < burst; b++) {
          const kind = rng.bool(0.7) ? "low" : "high";
          streamHandle.emitEvent((seq) => ({
            type: "stream_event",
            streamId: "s1",
            seq,
            kind,
            dryRun: false,
          }));
          assert(
            streamHandle.bufferedCount <= maxReplayFrames,
            `seed=${seed}: replay buffer exceeded capacity ${maxReplayFrames}`,
          );
        }
        await flushMicrotasks();
      }
    }

    // Emit terminal completion (possibly while disconnected AND over capacity!)
    dropNextAcks = false;
    dropReplaySyncOnce = false;
    if (rng.bool(0.5)) {
      await dropActivePair("drop before terminal");
    }
    const terminalSeq = streamHandle.emitComplete((seq) => ({
      type: "stream_complete",
      streamId: "s1",
      seq,
    }));
    // Terminal frame MUST survive in replay buffer if offline
    if (activePair === null) {
      assertEquals(
        streamHandle.maxBufferedSeq,
        terminalSeq,
        `seed=${seed}: terminal frame ${terminalSeq} lost from replay buffer`,
      );
      await connectPair();
    }
    await flushMicrotasks();

    const result = await streamPromise;
    assertEquals(
      result.type,
      "stream_complete",
      `seed=${seed}: stream failed to deliver terminal frame`,
    );
    assertEquals(result.seq, terminalSeq);
    assertEquals(
      sawSequenceViolationClose,
      false,
      `seed=${seed}: false 4005 SEQUENCE_VIOLATION on legal reconnect/eviction trace`,
    );
    assertEquals(
      sawHeartbeatCloseOnStall,
      false,
      `seed=${seed}: false 4006 HEARTBEAT_TIMEOUT during event-loop stall`,
    );

    // Every delivered sequence must be strictly ascending
    for (let k = 1; k < deliveredSeqs.length; k++) {
      assert(deliveredSeqs[k]! > deliveredSeqs[k - 1]!);
    }

    // Verify real 4006 HEARTBEAT_TIMEOUT eviction on BOTH ClientSilence and ServerPing watchdogs
    if (seed % 20 === 0) {
      // 1. ClientSilence watchdog: server pings dropped -> client closes with 4006 on tick 3
      let clientSilentCode: number | undefined;
      const clientSilentPair = createInMemoryDuplexSocketPair({
        filterServerToClient: (raw) => {
          const parsed = JSON.parse(raw) as { type?: string };
          return parsed.type !== "ping";
        },
      });
      const clientSilentPeer = createDuplexClientPeer({
        protocol: DstDuplexProtocol,
        now: () => clockMs,
        enableWatchdogTimer: false,
        onSocketClosed: ({ code }) => {
          clientSilentCode = code;
        },
      });
      hub.attachSocket(
        { peerId: `client-silent-${seed}`, meta: undefined },
        clientSilentPair.server,
      );
      clientSilentPeer.attachSocket(clientSilentPair.client, () => ({
        type: "hello",
        protocolVersion: 2,
        peerId: `client-silent-${seed}`,
        activeStreams: [],
      }));
      await flushMicrotasks();
      assertEquals(clientSilentPeer.isWelcomed(), true);
      for (let t = 0; t < 4 && clientSilentPeer.isWelcomed(); t++) {
        clockMs += pingIntervalMs;
        clientSilentPeer.tickWatchdog();
        await flushMicrotasks();
      }
      assertEquals(clientSilentCode, DUPLEX_CLOSE_CODES.HEARTBEAT_TIMEOUT);
      clientSilentPeer.close();

      // 2. ServerPing watchdog: client pongs dropped (peer watchdog idle) -> hub closes with 4006 on tick 4
      let serverSilentCode: number | undefined;
      const serverSilentPair = createInMemoryDuplexSocketPair({
        filterClientToServer: (raw) => {
          const parsed = JSON.parse(raw) as { type?: string };
          return parsed.type !== "pong";
        },
      });
      const serverSilentPeer = createDuplexClientPeer({
        protocol: DstDuplexProtocol,
        now: () => clockMs,
        enableWatchdogTimer: false,
        onSocketClosed: ({ code }) => {
          serverSilentCode = code;
        },
      });
      hub.attachSocket(
        { peerId: `server-silent-${seed}`, meta: undefined },
        serverSilentPair.server,
      );
      serverSilentPeer.attachSocket(serverSilentPair.client, () => ({
        type: "hello",
        protocolVersion: 2,
        peerId: `server-silent-${seed}`,
        activeStreams: [],
      }));
      await flushMicrotasks();
      assertEquals(serverSilentPeer.isWelcomed(), true);
      for (let t = 0; t < 5 && serverSilentPeer.isWelcomed(); t++) {
        clockMs += pingIntervalMs;
        hub.tickWatchdog();
        await flushMicrotasks();
      }
      assertEquals(serverSilentCode, DUPLEX_CLOSE_CODES.HEARTBEAT_TIMEOUT);
      serverSilentPeer.close();
    }

    peer.close();
    hub.close();
  }
});
