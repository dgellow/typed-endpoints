import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
} from "@std/assert";
import { z } from "zod";
import {
  createDuplexClientPeer,
  createDuplexServerHub,
  createInMemoryDuplexSocketPair,
  defineDuplexProtocol,
  DUPLEX_CLOSE_CODES,
  DuplexDisconnectError,
  DuplexRemoteOperationError,
  DuplexVersionError,
  durableOutbox,
  ephemeralRpc,
  exceedsUtf8Bytes,
  parseDuplexInboundFrame,
  prepareDuplexOutboundFrame,
  PriorityReplayBuffer,
  resumableRpc,
  resumableStream,
  utf8ByteLength,
} from "./duplex.ts";

// ---------------------------------------------------------------------------
// Reference [v1..v2] Multiplexed Protocol Fixture
// ---------------------------------------------------------------------------

const StreamEventPayloadSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("init"), model: z.string() }),
  z.strictObject({
    type: z.literal("text_delta"),
    stepIndex: z.number().int().nonnegative(),
    text: z.string(),
  }),
  z.strictObject({
    type: z.literal("step"),
    stepIndex: z.number().int().nonnegative(),
    name: z.string(),
  }),
  z.strictObject({ type: z.literal("stderr"), line: z.string() }),
]);

const TestDuplexProtocol = defineDuplexProtocol({
  name: "TestControlPlane",
  minVersion: 1,
  maxVersion: 2,
  maxFrameBytes: 4096,
  clientToServer: {
    hello: {
      schema: z.strictObject({
        type: z.literal("hello"),
        protocolVersion: z.number().int().positive(),
        minProtocolVersion: z.number().int().positive().optional(),
        peerId: z.string().min(1),
        activeTurns: z.array(
          z.strictObject({
            id: z.string().min(1),
            epoch: z.number().int().positive(),
            lastSeq: z.number().int().nonnegative(),
            minBufferedSeq: z.number().int().positive().optional(),
          }),
        ).default([]),
        activeBuilds: z.array(z.string().min(1)).optional(),
      }),
    },
    pong: {
      schema: z.strictObject({
        type: z.literal("pong"),
        ts: z.number(),
      }),
    },
    check_complete: {
      schema: z.strictObject({
        type: z.literal("check_complete"),
        checkId: z.string().min(1),
        exitCode: z.number().int(),
        hydrated: z.boolean().optional(),
      }),
    },
    check_error: {
      schema: z.strictObject({
        type: z.literal("check_error"),
        checkId: z.string().min(1),
        message: z.string(),
      }),
    },
    clear_cache_ack: {
      sinceVersion: 2,
      onOlderPeer: "reject",
      schema: z.strictObject({
        type: z.literal("clear_cache_ack"),
        requestId: z.string().min(1),
        freedBytes: z.number().int().nonnegative(),
      }),
    },
    build_complete: {
      schema: z.strictObject({
        type: z.literal("build_complete"),
        buildId: z.string().min(1),
        sha256: z.string().min(1),
      }),
    },
    build_error: {
      schema: z.strictObject({
        type: z.literal("build_error"),
        buildId: z.string().min(1),
        message: z.string(),
      }),
    },
    turn_event: {
      schema: z.strictObject({
        type: z.literal("turn_event"),
        turnId: z.string().min(1),
        epoch: z.number().int().positive(),
        seq: z.number().int().positive(),
        event: StreamEventPayloadSchema,
      }),
    },
    turn_permission_request: {
      schema: z.strictObject({
        type: z.literal("turn_permission_request"),
        requestId: z.string().min(1),
        turnId: z.string().min(1),
        epoch: z.number().int().positive(),
        tool: z.string().min(1),
      }),
    },
    turn_complete: {
      schema: z.strictObject({
        type: z.literal("turn_complete"),
        turnId: z.string().min(1),
        epoch: z.number().int().positive(),
        seq: z.number().int().positive(),
        output: z.string(),
      }),
    },
    turn_error: {
      schema: z.strictObject({
        type: z.literal("turn_error"),
        turnId: z.string().min(1),
        epoch: z.number().int().positive(),
        seq: z.number().int().positive(),
        message: z.string(),
        code: z.string().optional(),
      }),
    },
    deploy_result: {
      schema: z.strictObject({
        type: z.literal("deploy_result"),
        result: z.strictObject({
          deploymentId: z.string().min(1),
          status: z.enum(["succeeded", "rolled_back", "failed"]),
        }),
      }),
    },
  },
  serverToClient: {
    welcome: {
      schema: z.strictObject({
        type: z.literal("welcome"),
        protocolVersion: z.number().int().positive(),
        peerId: z.string().min(1),
        pingIntervalMs: z.number().int().positive().optional(),
        ackedTurnSeqs: z.record(z.string(), z.number().int().nonnegative()),
        staleTurnIds: z.array(z.string()),
        staleBuildIds: z.array(z.string()),
      }),
    },
    ping: {
      schema: z.strictObject({
        type: z.literal("ping"),
        ts: z.number(),
      }),
    },
    dispatch_check: {
      fields: {
        hydrate: { sinceVersion: 2, onOlderPeer: "omit" },
      },
      schema: z.strictObject({
        type: z.literal("dispatch_check"),
        checkId: z.string().min(1),
        command: z.string().min(1),
        hydrate: z.strictObject({ lockfile: z.string() }).optional(),
      }),
    },
    cancel_check: {
      schema: z.strictObject({
        type: z.literal("cancel_check"),
        checkId: z.string().min(1),
      }),
    },
    clear_cache: {
      sinceVersion: 2,
      onOlderPeer: "reject",
      schema: z.strictObject({
        type: z.literal("clear_cache"),
        requestId: z.string().min(1),
      }),
    },
    dispatch_build: {
      schema: z.strictObject({
        type: z.literal("dispatch_build"),
        buildId: z.string().min(1),
      }),
    },
    cancel_build: {
      schema: z.strictObject({
        type: z.literal("cancel_build"),
        buildId: z.string().min(1),
      }),
    },
    dispatch_turn: {
      schema: z.strictObject({
        type: z.literal("dispatch_turn"),
        turnId: z.string().min(1),
        epoch: z.number().int().positive(),
        prompt: z.string(),
      }),
    },
    ack: {
      schema: z.strictObject({
        type: z.literal("ack"),
        turnId: z.string().min(1),
        seq: z.number().int().positive(),
      }),
    },
    cancel_turn: {
      schema: z.strictObject({
        type: z.literal("cancel_turn"),
        turnId: z.string().min(1),
        reason: z.string().optional(),
      }),
    },
    turn_permission_decision: {
      schema: z.strictObject({
        type: z.literal("turn_permission_decision"),
        requestId: z.string().min(1),
        turnId: z.string().min(1),
        allow: z.boolean(),
        reason: z.string().optional(),
      }),
    },
    deploy_release: {
      schema: z.strictObject({
        type: z.literal("deploy_release"),
        deploy: z.strictObject({
          deploymentId: z.string().min(1),
          version: z.string().min(1),
        }),
      }),
    },
    deploy_result_ack: {
      schema: z.strictObject({
        type: z.literal("deploy_result_ack"),
        deploymentId: z.string().min(1),
      }),
    },
  },
  handshake: {
    helloType: "hello",
    welcomeType: "welcome",
    extractHello: (msg) => ({
      peerId: msg.peerId,
      protocolVersion: msg.protocolVersion,
      minProtocolVersion: msg.minProtocolVersion,
      activeStreams: { turns: msg.activeTurns },
      ...(msg.activeBuilds !== undefined
        ? { activeRpcs: { builds: msg.activeBuilds } }
        : {}),
    }),
    extractWelcome: (msg) => ({
      peerId: msg.peerId,
      protocolVersion: msg.protocolVersion,
      pingIntervalMs: msg.pingIntervalMs,
      ackedStreamSeqs: { turns: msg.ackedTurnSeqs },
      staleStreamIds: { turns: msg.staleTurnIds },
      staleRpcIds: { builds: msg.staleBuildIds },
    }),
  },
  heartbeat: {
    pingType: "ping",
    pongType: "pong",
    makePing: (nowMs) => ({ type: "ping" as const, ts: nowMs }),
    makePong: (ping) => ({
      type: "pong" as const,
      ts: ping.ts,
    }),
  },
  operations: {
    checks: ephemeralRpc<
      {
        type: "dispatch_check";
        checkId: string;
        command: string;
        hydrate?: { lockfile: string };
      },
      {
        type: "check_complete";
        checkId: string;
        exitCode: number;
        hydrated?: boolean;
      },
      { type: "check_error"; checkId: string; message: string },
      unknown,
      { type: "cancel_check"; checkId: string }
    >({
      requestType: "dispatch_check",
      responseType: "check_complete",
      errorType: "check_error",
      cancelType: "cancel_check",
      getRequestId: (r) => r.checkId,
      getResponseId: (r) => r.checkId,
      getErrorId: (e) => e.checkId,
      getErrorMessage: (e) => e.message,
      makeCancel: (checkId) => ({ type: "cancel_check", checkId }),
    }),
    clearCache: ephemeralRpc<
      { type: "clear_cache"; requestId: string },
      { type: "clear_cache_ack"; requestId: string; freedBytes: number }
    >({
      requestType: "clear_cache",
      responseType: "clear_cache_ack",
      getRequestId: (r) => r.requestId,
      getResponseId: (r) => r.requestId,
    }),
    builds: resumableRpc<
      { type: "dispatch_build"; buildId: string },
      { type: "build_complete"; buildId: string; sha256: string },
      { type: "build_error"; buildId: string; message: string },
      { type: "cancel_build"; buildId: string }
    >({
      requestType: "dispatch_build",
      responseType: "build_complete",
      errorType: "build_error",
      cancelType: "cancel_build",
      getRequestId: (r) => r.buildId,
      getResponseId: (r) => r.buildId,
      getErrorId: (e) => e.buildId,
      getErrorMessage: (e) => e.message,
      makeCancel: (buildId) => ({ type: "cancel_build", buildId }),
    }),
    turns: resumableStream<
      { type: "dispatch_turn"; turnId: string; epoch: number; prompt: string },
      {
        type: "turn_event";
        turnId: string;
        epoch: number;
        seq: number;
        event: z.infer<typeof StreamEventPayloadSchema>;
      },
      {
        type: "turn_complete";
        turnId: string;
        epoch: number;
        seq: number;
        output: string;
      },
      {
        type: "turn_error";
        turnId: string;
        epoch: number;
        seq: number;
        message: string;
        code?: string;
      },
      { type: "ack"; turnId: string; seq: number },
      { type: "cancel_turn"; turnId: string; reason?: string },
      {
        type: "turn_permission_request";
        requestId: string;
        turnId: string;
        epoch: number;
        tool: string;
      },
      {
        type: "turn_permission_decision";
        requestId: string;
        turnId: string;
        allow: boolean;
        reason?: string;
      }
    >({
      requestType: "dispatch_turn",
      eventType: "turn_event",
      completeType: "turn_complete",
      errorType: "turn_error",
      ackType: "ack",
      cancelType: "cancel_turn",
      getRequestMeta: (r) => ({ id: r.turnId, epoch: r.epoch }),
      getEventMeta: (e) => ({ id: e.turnId, seq: e.seq, epoch: e.epoch }),
      getCompleteMeta: (c) => ({ id: c.turnId, seq: c.seq, epoch: c.epoch }),
      getErrorMeta: (e) => ({
        id: e.turnId,
        seq: e.seq,
        epoch: e.epoch,
        message: e.message,
      }),
      getAckMeta: (a) => ({ id: a.turnId, seq: a.seq }),
      makeAck: (turnId, seq) => ({ type: "ack", turnId, seq }),
      makeCancel: (turnId, reason) => ({
        type: "cancel_turn",
        turnId,
        ...(reason !== undefined ? { reason } : {}),
      }),
      childRpc: {
        requestType: "turn_permission_request",
        responseType: "turn_permission_decision",
        getRequestMeta: (req) => ({
          streamId: req.turnId,
          requestId: req.requestId,
          epoch: req.epoch,
        }),
        getResponseMeta: (res) => ({
          streamId: res.turnId,
          requestId: res.requestId,
        }),
        makeRejectedResponse: (turnId, requestId, reason) => ({
          type: "turn_permission_decision",
          requestId,
          turnId,
          allow: false,
          reason,
        }),
      },
    }),
    deployments: durableOutbox<
      {
        type: "deploy_release";
        deploy: { deploymentId: string; version: string };
      },
      {
        type: "deploy_result";
        result: {
          deploymentId: string;
          status: "succeeded" | "rolled_back" | "failed";
        };
      },
      { type: "deploy_result_ack"; deploymentId: string }
    >({
      dispatchType: "deploy_release",
      resultType: "deploy_result",
      ackType: "deploy_result_ack",
      getDispatchId: (m) => m.deploy.deploymentId,
      getResultId: (m) => m.result.deploymentId,
      getAckId: (m) => m.deploymentId,
      makeAck: (deploymentId) => ({ type: "deploy_result_ack", deploymentId }),
    }),
  },
});

const flushMicrotasks = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

Deno.test("duplex utf8ByteLength & exceedsUtf8Bytes: exact surrogate accounting without allocations", () => {
  const encoder = new TextEncoder();
  for (
    const sample of ["", "hello", "éàü", "日本語テスト", "🔥🚀✨", "a🔥日本語b"]
  ) {
    assertEquals(utf8ByteLength(sample), encoder.encode(sample).byteLength);
  }
  const multiByte = "🔥".repeat(1025); // 4100 UTF-8 bytes, 2050 UTF-16 code units
  assertEquals(exceedsUtf8Bytes(multiByte, 4096), true);
  assertEquals(exceedsUtf8Bytes(multiByte, 4100), false);

  const buf = new PriorityReplayBuffer<{ kind: "low" | "high" | "done" }>({
    maxFrames: 3,
    evictionPriorities: [(f) => f.kind === "low"],
  });
  buf.push(1, { kind: "high" });
  buf.push(2, { kind: "low" });
  buf.push(3, { kind: "high" });
  buf.push(4, { kind: "done" }, { terminal: true });
  assertEquals(buf.entries().map((e) => e.seq), [1, 3, 4]);
  assertEquals(buf.minBufferedSeq, 1);
  assertEquals(buf.maxBufferedSeq, 4);
});

Deno.test("duplex handshake, close codes (4001..4004), and rolling [v1, v2] field omit vs message reject", async () => {
  let nowMs = 1_000_000;
  const hub = createDuplexServerHub({
    protocol: TestDuplexProtocol,
    pingIntervalMs: 0,
    now: () => nowMs,
    buildWelcome: (ctx) => ({
      type: "welcome" as const,
      protocolVersion: ctx.negotiatedVersion,
      peerId: ctx.peerId,
      ackedTurnSeqs: ctx.ackedStreamSeqs.turns ?? {},
      staleTurnIds: [...(ctx.staleStreamIds.turns ?? [])],
      staleBuildIds: [...(ctx.staleRpcIds.builds ?? [])],
    }),
  });

  try {
    // 1. Pre-hello non-hello frame -> 4001 HANDSHAKE_FAILED
    const p1 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "wrk_1", meta: undefined }, p1.server);
    p1.client.send(JSON.stringify({ type: "pong", ts: 1 }));
    assertEquals(
      p1.serverCloseEvents[0]?.code,
      DUPLEX_CLOSE_CODES.HANDSHAKE_FAILED,
    );

    // 2. Incompatible protocol version -> 4002 VERSION_MISMATCH
    const p2 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "wrk_1", meta: undefined }, p2.server);
    p2.client.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 3,
        minProtocolVersion: 3,
        peerId: "wrk_1",
      }),
    );
    assertEquals(
      p2.serverCloseEvents[0]?.code,
      DUPLEX_CLOSE_CODES.VERSION_MISMATCH,
    );

    // 3. Peer ID mismatch -> 4003 UNAUTHORIZED_PEER
    const p3 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "wrk_1", meta: undefined }, p3.server);
    p3.client.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 2,
        peerId: "wrk_impersonator",
      }),
    );
    assertEquals(
      p3.serverCloseEvents[0]?.code,
      DUPLEX_CLOSE_CODES.UNAUTHORIZED_PEER,
    );

    // 4. Oversized frame (> 4096 UTF-8 bytes) rejected BEFORE JSON.parse -> 4004 INVALID_FRAME
    const p4 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "wrk_1", meta: undefined }, p4.server);
    p4.injectToServer("🔥".repeat(1100));
    assertEquals(
      p4.serverCloseEvents[0]?.code,
      DUPLEX_CLOSE_CODES.INVALID_FRAME,
    );

    // 5. Rolling upgrade: v1 client connects to v2 server
    const receivedOnV1Client: Record<string, unknown>[] = [];
    const p5 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "wrk_v1", meta: undefined }, p5.server);
    p5.client.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      receivedOnV1Client.push(msg);
      if (msg.type === "dispatch_check") {
        p5.client.send(
          JSON.stringify({
            type: "check_complete",
            checkId: msg.checkId,
            exitCode: 0,
          }),
        );
      }
    });
    p5.client.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        peerId: "wrk_v1",
      }),
    );
    assertEquals(hub.getPeerSession("wrk_v1")?.protocolVersion, 1);

    // `clear_cache` has `sinceVersion: 2, onOlderPeer: "reject"` -> throws DuplexVersionError!
    const vErr = await assertRejects(
      () =>
        hub.callEphemeralRpc("wrk_v1", "clearCache", {
          type: "clear_cache",
          requestId: "cc_1",
        }),
      DuplexVersionError,
    );
    assertEquals(vErr.requiredVersion, 2);
    assertEquals(vErr.peerVersion, 1);

    // `dispatch_check.hydrate` has `sinceVersion: 2, onOlderPeer: "omit"` -> stripped cleanly!
    const checkRes = await hub.callEphemeralRpc<{
      type: "check_complete";
      checkId: string;
      exitCode: number;
    }>("wrk_v1", "checks", {
      type: "dispatch_check",
      checkId: "chk_1",
      command: "deno test",
      hydrate: { lockfile: "deno.lock" },
    });
    assertEquals(checkRes.exitCode, 0);
    const dispatched = receivedOnV1Client.find((m) =>
      m.type === "dispatch_check"
    );
    if (!dispatched) throw new Error("expected dispatch_check frame");
    assertEquals("hydrate" in dispatched, false);
    nowMs += 100;
  } finally {
    hub.close();
  }
});

Deno.test("duplex PriorityReplayBuffer interior eviction, pre-welcome barrier, childRpc dedup, and ephemeral vs resumable disconnect", async () => {
  const nowMs = 2_000_000;
  const hub = createDuplexServerHub({
    protocol: TestDuplexProtocol,
    pingIntervalMs: 0,
    disconnectGraceMs: 60_000,
    now: () => nowMs,
    buildWelcome: (ctx) => ({
      type: "welcome" as const,
      protocolVersion: ctx.negotiatedVersion,
      peerId: ctx.peerId,
      ackedTurnSeqs: ctx.ackedStreamSeqs.turns ?? {},
      staleTurnIds: [...(ctx.staleStreamIds.turns ?? [])],
      staleBuildIds: [...(ctx.staleRpcIds.builds ?? [])],
    }),
  });

  // Configure client with small maxReplayFramesPerStream=5 to deterministically force interior eviction!
  const client = createDuplexClientPeer({
    protocol: TestDuplexProtocol,
    maxReplayFramesPerStream: 5,
    enableWatchdogTimer: false,
    now: () => nowMs,
    replayEvictionPriorities: [
      (f) => f.type === "turn_event" && f.event.type === "stderr",
      (f) => f.type === "turn_event" && f.event.type === "text_delta",
      (f) => f.type === "turn_event",
    ],
  });

  const connectPair = () => {
    const pair = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "wrk_1", meta: undefined }, pair.server);
    client.attachSocket(pair.client, (snap) => ({
      type: "hello",
      protocolVersion: 2,
      minProtocolVersion: 1,
      peerId: "wrk_1",
      activeTurns: (snap.activeStreams.turns ?? []).map((t) => ({
        id: t.id,
        epoch: t.epoch ?? 1,
        lastSeq: t.lastSeq,
        ...(t.minBufferedSeq !== undefined
          ? { minBufferedSeq: t.minBufferedSeq }
          : {}),
      })),
      activeBuilds: [...(snap.pendingRpcResultIds.builds ?? [])],
    }));
    return pair;
  };

  try {
    let pair = connectPair();
    await flushMicrotasks();
    assert(hub.isConnected("wrk_1"));
    assert(client.isWelcomed());

    const seenEvents: string[] = [];
    let permHandlerCalls = 0;

    let streamHandle: ReturnType<typeof client.openStream> | null = null;
    client.closeSocket; // keep reference
    const clientDispatched: string[] = [];

    // Re-create client with `onMessage` handling `dispatch_turn` and `dispatch_build`.
    client.close();
    const peer = createDuplexClientPeer({
      protocol: TestDuplexProtocol,
      maxReplayFramesPerStream: 5,
      enableWatchdogTimer: false,
      now: () => nowMs,
      replayEvictionPriorities: [
        (f) => f.type === "turn_event" && f.event.type === "stderr",
        (f) => f.type === "turn_event" && f.event.type === "text_delta",
        (f) => f.type === "turn_event",
      ],
      onMessage: ({ frame }) => {
        if (frame.type === "dispatch_turn") {
          clientDispatched.push(frame.turnId);
          streamHandle = peer.openStream("turns", {
            id: frame.turnId,
            epoch: frame.epoch,
            metadata: undefined,
          });
        }
      },
    });

    pair = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "wrk_1", meta: undefined }, pair.server);
    peer.attachSocket(pair.client, (snap) => ({
      type: "hello",
      protocolVersion: 2,
      minProtocolVersion: 1,
      peerId: "wrk_1",
      activeTurns: (snap.activeStreams.turns ?? []).map((t) => ({
        id: t.id,
        epoch: t.epoch ?? 1,
        lastSeq: t.lastSeq,
        ...(t.minBufferedSeq !== undefined
          ? { minBufferedSeq: t.minBufferedSeq }
          : {}),
      })),
      activeBuilds: ["bld_1"],
    }));
    await flushMicrotasks();

    // Start an ephemeral check, a resumable build, and a resumable turn simultaneously.
    const checkPromise = hub.callEphemeralRpc("wrk_1", "checks", {
      type: "dispatch_check",
      checkId: "chk_drop",
      command: "deno check",
    });
    const buildPromise = hub.callResumableRpc<{
      type: "build_complete";
      buildId: string;
      sha256: string;
    }>("wrk_1", "builds", {
      type: "dispatch_build",
      buildId: "bld_1",
    });
    const turnPromise = hub.callResumableStream("wrk_1", "turns", {
      type: "dispatch_turn",
      turnId: "turn_1",
      epoch: 1,
      prompt: "build it",
    }, {
      onEvent: (ev) => {
        if (ev.type === "turn_event") {
          seenEvents.push(`${ev.seq}:${ev.event.type}`);
        }
      },
      onChildRpc: (req) => {
        permHandlerCalls += 1;
        if (req.type !== "turn_permission_request") {
          throw new Error("unexpected childRpc");
        }
        return {
          type: "turn_permission_decision" as const,
          requestId: req.requestId,
          turnId: req.turnId,
          allow: true,
        };
      },
    });

    if (!streamHandle) throw new Error("expected streamHandle");
    const activeTurn = streamHandle as unknown as ReturnType<
      typeof peer.openStream
    >;

    // Emit seq=1 (`init`) while connected; server acks seq=1 immediately.
    activeTurn.emitEvent((seq) => ({
      type: "turn_event",
      turnId: "turn_1",
      epoch: 1,
      seq,
      event: { type: "init", model: "neon" },
    }));
    assertEquals(seenEvents, ["1:init"]);

    // Start a nested childRpc, then drop transport mid-flight!
    const permPromise = activeTurn.requestChildRpc<{
      type: "turn_permission_decision";
      allow: boolean;
    }>({
      type: "turn_permission_request",
      requestId: "perm_1",
      turnId: "turn_1",
      epoch: 1,
      tool: "Bash",
    });

    pair.drop(1006, "Tailnet roam");

    // Ephemeral RPC must reject IMMEDIATELY on transport drop!
    await assertRejects(() => checkPromise, DuplexDisconnectError);
    // PeerSession must still hold unsettled resumable work in grace window!
    assertEquals(hub.hasUnsettledWork("wrk_1"), true);

    // Pre-welcome barrier: live `send()` while disconnected returns false.
    assertEquals(peer.send({ type: "pong", ts: 99 }), false);

    // Queue build completion while disconnected.
    assertEquals(
      peer.sendOrQueueResumableRpcResult("builds", "bld_1", {
        type: "build_complete",
        buildId: "bld_1",
        sha256: "deadbeef",
      }),
      false,
    );

    // Emit 7 frames while disconnected into a 5-frame PriorityReplayBuffer:
    // seq=2 (step - structural), seq=3 (stderr - low priority, WILL BE EVICTED IN INTERIOR!),
    // seq=4 (text_delta - WILL BE EVICTED IN INTERIOR!), seq=5..8 (steps - structural).
    // Buffer retains [seq=2, seq=5, seq=6, seq=7, seq=8] -> minBufferedSeq=2, interior gap 3..4!
    const emitTurnEvent = (
      ev: z.infer<typeof StreamEventPayloadSchema>,
    ): void => {
      activeTurn.emitEvent((seq) => ({
        type: "turn_event",
        turnId: "turn_1",
        epoch: 1,
        seq,
        event: ev,
      }));
    };
    emitTurnEvent({ type: "step", stepIndex: 0, name: "s0" }); // seq 2
    emitTurnEvent({ type: "stderr", line: "noise" }); // seq 3 (evicted)
    emitTurnEvent({ type: "text_delta", stepIndex: 1, text: "hello" }); // seq 4 (evicted)
    emitTurnEvent({ type: "step", stepIndex: 1, name: "s1" }); // seq 5
    emitTurnEvent({ type: "step", stepIndex: 2, name: "s2" }); // seq 6
    emitTurnEvent({ type: "step", stepIndex: 3, name: "s3" }); // seq 7
    emitTurnEvent({ type: "step", stepIndex: 4, name: "s4" }); // seq 8

    assertEquals(activeTurn.minBufferedSeq, 2);
    assertEquals(activeTurn.bufferedCount, 5);

    // Reconnect! Welcome replay flushes [seq=2, 5, 6, 7, 8], replays perm_1 (deduplicated!), and flushes bld_1!
    const pair2 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "wrk_1", meta: undefined }, pair2.server);
    peer.attachSocket(pair2.client, (snap) => ({
      type: "hello",
      protocolVersion: 2,
      minProtocolVersion: 1,
      peerId: "wrk_1",
      activeTurns: (snap.activeStreams.turns ?? []).map((t) => ({
        id: t.id,
        epoch: t.epoch ?? 1,
        lastSeq: t.lastSeq,
        ...(t.minBufferedSeq !== undefined
          ? { minBufferedSeq: t.minBufferedSeq }
          : {}),
      })),
      activeBuilds: [...(snap.pendingRpcResultIds.builds ?? [])],
    }));
    await flushMicrotasks();

    // Zero 4005 livelock despite interior priority-evicted gap 3..4!
    assertEquals(pair2.serverCloseEvents.length, 0);
    assertEquals(seenEvents, [
      "1:init",
      "2:step",
      "5:step",
      "6:step",
      "7:step",
      "8:step",
    ]);

    const permDecision = await permPromise;
    assertEquals(permDecision.allow, true);
    assertEquals(
      permHandlerCalls,
      1,
      "onChildRpc must be deduplicated across reconnect replay",
    );

    const buildRes = await buildPromise;
    assertEquals(buildRes.sha256, "deadbeef");

    // Now test LIVE sequence violation (seq=10 when expected seq=9) -> immediate 4005 close!
    pair2.client.send(
      JSON.stringify({
        type: "turn_event",
        turnId: "turn_1",
        epoch: 1,
        seq: 10,
        event: { type: "step", stepIndex: 9, name: "gap" },
      }),
    );
    assertEquals(
      pair2.serverCloseEvents[0]?.code,
      DUPLEX_CLOSE_CODES.SEQUENCE_VIOLATION,
    );

    // Reconnect once more and finish cleanly at seq=9!
    const pair3 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "wrk_1", meta: undefined }, pair3.server);
    peer.attachSocket(pair3.client, (snap) => ({
      type: "hello",
      protocolVersion: 2,
      minProtocolVersion: 1,
      peerId: "wrk_1",
      activeTurns: (snap.activeStreams.turns ?? []).map((t) => ({
        id: t.id,
        epoch: t.epoch ?? 1,
        lastSeq: t.lastSeq,
        ...(t.minBufferedSeq !== undefined
          ? { minBufferedSeq: t.minBufferedSeq }
          : {}),
      })),
    }));
    await flushMicrotasks();

    activeTurn.emitComplete((seq) => ({
      type: "turn_complete",
      turnId: "turn_1",
      epoch: 1,
      seq,
      output: "shipped",
    }));
    const completed = await turnPromise;
    assertEquals(completed.type, "turn_complete");
    if (completed.type === "turn_complete") {
      assertEquals(completed.output, "shipped");
    }
    assertEquals(
      peer.getStream("turns", "turn_1"),
      null,
      "fully acked finished stream must be cleaned up",
    );
    peer.close();
  } finally {
    client.close();
    hub.close();
  }
});

Deno.test("duplex durableOutbox (post-persistence ack + unsolicited post-restart result) and stall-aware 4006 watchdog", async () => {
  let nowMs = 5_000_000;
  let failNextPersistence = true;
  const persisted: string[] = [];

  const makeHub = () =>
    createDuplexServerHub({
      protocol: TestDuplexProtocol,
      pingIntervalMs: 10_000,
      deadPeerTimeoutMs: 20_000, // maxMissedPings = 2
      now: () => nowMs,
      buildWelcome: (ctx) => ({
        type: "welcome" as const,
        protocolVersion: ctx.negotiatedVersion,
        peerId: ctx.peerId,
        pingIntervalMs: ctx.pingIntervalMs,
        ackedTurnSeqs: {},
        staleTurnIds: [],
        staleBuildIds: [],
      }),
      onDurableResult: ({ id, frame }) => {
        if (failNextPersistence) {
          failNextPersistence = false;
          throw new Error("Simulated SQLite BUSY");
        }
        if (frame.type === "deploy_result") {
          persisted.push(`${id}:${frame.result.status}`);
        }
      },
    });

  let hub = makeHub();
  const peer = createDuplexClientPeer({
    protocol: TestDuplexProtocol,
    enableWatchdogTimer: false,
    now: () => nowMs,
  });

  try {
    const p1 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "act_1", meta: undefined }, p1.server);
    peer.attachSocket(p1.client, () => ({
      type: "hello",
      protocolVersion: 2,
      peerId: "act_1",
    }));
    await flushMicrotasks();

    const deployWait = hub.dispatchDurableOutboxAndWait(
      "act_1",
      "deployments",
      {
        type: "deploy_release",
        deploy: { deploymentId: "dep_1", version: "1.2.0" },
      },
    );

    // First attempt: persistence throws -> server withholds `deploy_result_ack`!
    peer.emitDurableOutboxResult("deployments", "dep_1", {
      type: "deploy_result",
      result: { deploymentId: "dep_1", status: "succeeded" },
    });
    await flushMicrotasks();
    assertEquals(persisted, []);
    assertEquals(
      peer.hasPendingDurableOutboxResult("deployments", "dep_1"),
      true,
      "client must retain unacked deploy_result when persistence fails",
    );

    // Drop transport; deployWait MUST NOT reject on transient disconnect!
    p1.drop(1006, "Restarting");
    const p2 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "act_1", meta: undefined }, p2.server);
    peer.attachSocket(p2.client, () => ({
      type: "hello",
      protocolVersion: 2,
      peerId: "act_1",
    }));
    await flushMicrotasks();

    const settled = await deployWait;
    assertEquals(settled.type, "deploy_result");
    assertEquals(persisted, ["dep_1:succeeded"]);
    assertEquals(
      peer.hasPendingDurableOutboxResult("deployments", "dep_1"),
      false,
    );

    // Simulate FULL SERVER RESTART (brand-new `hub` with zero in-memory `deploy_release` state!)
    // receiving an unsolicited `deploy_result` for `dep_self_upgrade`!
    hub.close();
    hub = makeHub();
    peer.emitDurableOutboxResult("deployments", "dep_self_upgrade", {
      type: "deploy_result",
      result: { deploymentId: "dep_self_upgrade", status: "succeeded" },
    });
    const p3 = createInMemoryDuplexSocketPair({
      // Filter client pongs later when we test genuine heartbeat silence!
      filterClientToServer: (raw) =>
        !raw.includes('"type":"pong"') || allowPongs,
    });
    let allowPongs = true;
    hub.attachSocket({ peerId: "act_1", meta: undefined }, p3.server);
    peer.attachSocket(p3.client, () => ({
      type: "hello",
      protocolVersion: 2,
      peerId: "act_1",
    }));
    await flushMicrotasks();

    assertEquals(persisted, ["dep_1:succeeded", "dep_self_upgrade:succeeded"]);
    assertEquals(
      peer.hasPendingDurableOutboxResult("deployments", "dep_self_upgrade"),
      false,
    );

    // Test stall-aware watchdog:
    // Silence client pongs, send initial ping at t + 10s.
    allowPongs = false;
    nowMs += 10_000;
    hub.tickWatchdog(); // sends ping #1
    // Simulate huge 45s event-loop freeze (`tickDriftMs = 35_000 > 7_500`): must DEFER eviction!
    nowMs += 45_000;
    hub.tickWatchdog();
    assertEquals(
      p3.serverCloseEvents.length,
      0,
      "event-loop stall must defer watchdog eviction",
    );

    // Two normal 10s ticks with silent peer -> evicts with 4006 HEARTBEAT_TIMEOUT!
    nowMs += 10_000;
    hub.tickWatchdog(); // missedPings = 1
    assertEquals(p3.serverCloseEvents.length, 0);
    nowMs += 10_000;
    hub.tickWatchdog(); // missedPings = 2 >= maxMissedPings -> close(4006)!
    assertEquals(
      p3.serverCloseEvents[0]?.code,
      DUPLEX_CLOSE_CODES.HEARTBEAT_TIMEOUT,
    );
  } finally {
    peer.close();
    hub.close();
  }
});

Deno.test("duplex adversarial walks: 30 seeded walks across drops, priority eviction, 4001..4006 faults, rolling v1 downgrade, childRpc dedup, and durableOutbox restarts", async () => {
  const walks = 30;
  let rngState = 0x0600_f022 >>> 0;
  const nextUint32 = (): number => {
    rngState ^= rngState << 13;
    rngState ^= rngState >>> 17;
    rngState ^= rngState << 5;
    return rngState >>> 0;
  };
  const rng = {
    nextInt: (maxExclusive: number) =>
      maxExclusive <= 1 ? 0 : nextUint32() % maxExclusive,
  };
  const faultCounts: Record<string, number> = {};
  const findings: Array<{ walk: number; fault: string; detail: string }> = [];

  for (let walk = 0; walk < walks; walk++) {
    const ctx = {
      walk,
      rng,
      recordFault(kind: string) {
        faultCounts[kind] = (faultCounts[kind] ?? 0) + 1;
      },
      fail(fault: string, detail: string) {
        findings.push({ walk, fault, detail });
      },
    };
    {
      let nowMs = 10_000_000 + ctx.walk * 100_000;
      let shouldFailPersist = ctx.rng.nextInt(2) === 0;
      const persistedOutbox = new Map<string, string>();
      const deliveredStreamSeqs = new Map<string, number[]>();
      const childRpcExecutions = new Map<string, number>();

      const makeHub = () =>
        createDuplexServerHub({
          protocol: TestDuplexProtocol,
          pingIntervalMs: 10_000,
          deadPeerTimeoutMs: 20_000,
          disconnectGraceMs: 60_000,
          now: () => nowMs,
          buildWelcome: (w) => ({
            type: "welcome" as const,
            protocolVersion: w.negotiatedVersion,
            peerId: w.peerId,
            pingIntervalMs: w.pingIntervalMs,
            ackedTurnSeqs: w.ackedStreamSeqs.turns ?? {},
            staleTurnIds: [...(w.staleStreamIds.turns ?? [])],
            staleBuildIds: [...(w.staleRpcIds.builds ?? [])],
          }),
          onDurableResult: ({ id, frame }) => {
            if (shouldFailPersist) {
              shouldFailPersist = false;
              throw new Error("injected SQLite busy");
            }
            if (frame.type === "deploy_result") {
              persistedOutbox.set(id, frame.result.status);
            }
          },
        });

      let hub = makeHub();
      const clientVersion = ctx.rng.nextInt(4) === 0 ? 1 : 2;
      const peer = createDuplexClientPeer({
        protocol: TestDuplexProtocol,
        minVersion: 1,
        maxVersion: clientVersion,
        maxReplayFramesPerStream: 4,
        enableWatchdogTimer: false,
        now: () => nowMs,
        replayEvictionPriorities: [
          (f) => f.type === "turn_event" && f.event.type === "stderr",
          (f) => f.type === "turn_event" && f.event.type === "text_delta",
        ],
        onMessage: ({ frame }) => {
          if (frame.type === "dispatch_check") {
            peer.send({
              type: "check_complete",
              checkId: frame.checkId,
              exitCode: 0,
            });
          } else if (frame.type === "clear_cache") {
            peer.send({
              type: "clear_cache_ack",
              requestId: frame.requestId,
              freedBytes: 128,
            });
          } else if (frame.type === "dispatch_deploy" as string) {
            // unused
          }
        },
      });

      let allowPongs = true;
      const connect = () => {
        const pair = createInMemoryDuplexSocketPair({
          filterClientToServer: (raw) =>
            allowPongs || !raw.includes('"type":"pong"'),
        });
        hub.attachSocket({ peerId: "peer_fuzz", meta: undefined }, pair.server);
        peer.attachSocket(pair.client, (snap) => ({
          type: "hello",
          protocolVersion: clientVersion,
          minProtocolVersion: 1,
          peerId: "peer_fuzz",
          activeTurns: (snap.activeStreams.turns ?? []).map((t) => ({
            id: t.id,
            epoch: t.epoch ?? 1,
            lastSeq: t.lastSeq,
            ...(t.minBufferedSeq !== undefined
              ? { minBufferedSeq: t.minBufferedSeq }
              : {}),
          })),
          activeBuilds: [...(snap.pendingRpcResultIds.builds ?? [])],
        }));
        return pair;
      };

      try {
        // Inject handshake/framing negative probes on disposable sockets
        const probeFault = ctx.walk % 5;
        if (probeFault === 0) {
          ctx.recordFault("pre_hello_violation_4001");
          const bad = createInMemoryDuplexSocketPair();
          hub.attachSocket({ peerId: "probe", meta: undefined }, bad.server);
          bad.client.send(JSON.stringify({ type: "pong", ts: 1 }));
          if (bad.serverCloseEvents[0]?.code !== 4001) {
            ctx.fail("pre_hello_violation_4001", "expected 4001 close");
          }
        } else if (probeFault === 1) {
          ctx.recordFault("version_mismatch_4002");
          const bad = createInMemoryDuplexSocketPair();
          hub.attachSocket({ peerId: "probe", meta: undefined }, bad.server);
          bad.client.send(
            JSON.stringify({
              type: "hello",
              protocolVersion: 99,
              peerId: "probe",
            }),
          );
          if (bad.serverCloseEvents[0]?.code !== 4002) {
            ctx.fail("version_mismatch_4002", "expected 4002 close");
          }
        } else if (probeFault === 2) {
          ctx.recordFault("unauthorized_peer_4003");
          const bad = createInMemoryDuplexSocketPair();
          hub.attachSocket({ peerId: "probe", meta: undefined }, bad.server);
          bad.client.send(
            JSON.stringify({
              type: "hello",
              protocolVersion: 2,
              peerId: "other",
            }),
          );
          if (bad.serverCloseEvents[0]?.code !== 4003) {
            ctx.fail("unauthorized_peer_4003", "expected 4003 close");
          }
        } else if (probeFault === 3) {
          ctx.recordFault("oversized_frame_4004");
          const bad = createInMemoryDuplexSocketPair();
          hub.attachSocket({ peerId: "probe", meta: undefined }, bad.server);
          bad.injectToServer("x".repeat(5000));
          if (bad.serverCloseEvents[0]?.code !== 4004) {
            ctx.fail(
              "oversized_frame_4004",
              "expected 4004 close on >4096B frame",
            );
          }
        } else {
          ctx.recordFault("malformed_frame_4004");
          const bad = createInMemoryDuplexSocketPair();
          hub.attachSocket({ peerId: "probe", meta: undefined }, bad.server);
          bad.injectToServer("{not valid json");
          if (bad.serverCloseEvents[0]?.code !== 4004) {
            ctx.fail(
              "malformed_frame_4004",
              "expected 4004 close on malformed JSON",
            );
          }
        }

        let pair = connect();
        await flushMicrotasks();

        // Rolling v1 downgrade checks
        if (clientVersion === 1) {
          ctx.recordFault("rolling_v1_downgrade");
          let threwVersion = false;
          try {
            await hub.callEphemeralRpc("peer_fuzz", "clearCache", {
              type: "clear_cache",
              requestId: "cc_fuzz",
            });
          } catch (e) {
            threwVersion = e instanceof DuplexVersionError;
          }
          if (!threwVersion) {
            ctx.fail(
              "rolling_v1_downgrade",
              "v2-only clear_cache did not reject on v1 peer",
            );
          }
          const chk = await hub.callEphemeralRpc<{ exitCode: number }>(
            "peer_fuzz",
            "checks",
            {
              type: "dispatch_check",
              checkId: "chk_v1",
              command: "true",
              hydrate: { lockfile: "deno.lock" },
            },
          );
          if (chk.exitCode !== 0) {
            ctx.fail(
              "rolling_v1_downgrade",
              "dispatch_check with omitted hydrate failed on v1 peer",
            );
          }
        }

        // Resumable stream + drops + interior priority eviction + duplicate childRpc + live 4005
        const turnId = `turn_${ctx.walk}`;
        deliveredStreamSeqs.set(turnId, []);
        let clientStream: ReturnType<typeof peer.openStream> | null = null;
        const turnPromise = hub.callResumableStream("peer_fuzz", "turns", {
          type: "dispatch_turn",
          turnId,
          epoch: 1,
          prompt: "fuzz",
        }, {
          onEvent: (ev) => {
            if (ev.type === "turn_event") {
              const arr = deliveredStreamSeqs.get(turnId)!;
              if (arr.length > 0 && ev.seq <= arr[arr.length - 1]!) {
                ctx.fail(
                  "invariant",
                  `non-monotonic seq ${ev.seq} delivered for ${turnId}`,
                );
              }
              arr.push(ev.seq);
            }
          },
          onChildRpc: (req) => {
            if (req.type !== "turn_permission_request") {
              throw new Error("bad childRpc");
            }
            const k = `${req.turnId}:${req.requestId}`;
            childRpcExecutions.set(k, (childRpcExecutions.get(k) ?? 0) + 1);
            return {
              type: "turn_permission_decision" as const,
              requestId: req.requestId,
              turnId: req.turnId,
              allow: true,
            };
          },
        });

        clientStream = peer.openStream("turns", {
          id: turnId,
          epoch: 1,
          metadata: undefined,
        });
        clientStream.emitEvent((seq) => ({
          type: "turn_event",
          turnId,
          epoch: 1,
          seq,
          event: { type: "init", model: "neon" },
        }));

        const permReq = {
          type: "turn_permission_request" as const,
          requestId: "perm_fuzz",
          turnId,
          epoch: 1,
          tool: "Bash",
        };
        const permPromise = clientStream.requestChildRpc(permReq);
        // Inject duplicate childRpc frame directly on wire
        ctx.recordFault("duplicate_child_rpc");
        pair.client.send(JSON.stringify(permReq));

        // Drop transport & emit >4 frames to trigger interior priority eviction
        ctx.recordFault("transport_drop");
        pair.drop(1006, "fuzz drop");
        ctx.recordFault("priority_eviction_burst");
        const structuralSeqs: number[] = [1];
        for (let i = 0; i < 6; i++) {
          const isNoise = i === 1 || i === 2;
          const s = clientStream.emitEvent((seq) => ({
            type: "turn_event",
            turnId,
            epoch: 1,
            seq,
            event: isNoise
              ? { type: "stderr", line: "noise" }
              : { type: "step", stepIndex: i, name: `s${i}` },
          }));
          if (!isNoise) structuralSeqs.push(s);
        }

        pair = connect();
        await flushMicrotasks();
        await permPromise;

        if ((childRpcExecutions.get(`${turnId}:perm_fuzz`) ?? 0) !== 1) {
          ctx.fail(
            "duplicate_child_rpc",
            "childRpc handler ran more than once",
          );
        }

        // Inject live 4005 seq violation on even walks
        if (ctx.walk % 2 === 0) {
          ctx.recordFault("live_seq_gap_4005");
          pair.client.send(
            JSON.stringify({
              type: "turn_event",
              turnId,
              epoch: 1,
              seq: clientStream.lastSeq + 5,
              event: { type: "step", stepIndex: 99, name: "bad" },
            }),
          );
          if (pair.serverCloseEvents[0]?.code !== 4005) {
            ctx.fail(
              "live_seq_gap_4005",
              "expected 4005 close on live seq gap",
            );
          }
          pair = connect();
          await flushMicrotasks();
        }

        if (ctx.rng.nextInt(3) === 0) {
          clientStream.emitError((seq) => ({
            type: "turn_error",
            turnId,
            epoch: 1,
            seq,
            message: "fuzz err",
            code: "FUZZ",
          }));
          const err = await assertRejects(
            () => turnPromise,
            DuplexRemoteOperationError,
          );
          assertInstanceOf(err, DuplexRemoteOperationError);
        } else {
          clientStream.emitComplete((seq) => ({
            type: "turn_complete",
            turnId,
            epoch: 1,
            seq,
            output: "ok",
          }));
          await turnPromise;
        }

        const gotSeqs = deliveredStreamSeqs.get(turnId)!;
        for (const reqSeq of structuralSeqs) {
          if (!gotSeqs.includes(reqSeq)) {
            ctx.fail(
              "priority_eviction_burst",
              `structural seq ${reqSeq} lost (got ${gotSeqs.join(",")})`,
            );
          }
        }

        // Durable outbox retry + unsolicited post-restart acceptance
        ctx.recordFault("durable_outbox_retry_and_restart");
        const depId = `dep_${ctx.walk}`;
        peer.emitDurableOutboxResult("deployments", depId, {
          type: "deploy_result",
          result: { deploymentId: depId, status: "succeeded" },
        });
        await flushMicrotasks();
        if (!persistedOutbox.has(depId)) {
          // Persistence failed on first try -> simulate server restart and reconnect!
          hub.close();
          hub = makeHub();
          pair = connect();
          await flushMicrotasks();
        }
        if (persistedOutbox.get(depId) !== "succeeded") {
          ctx.fail(
            "durable_outbox_retry_and_restart",
            "durableOutbox result not persisted",
          );
        }
        if (peer.hasPendingDurableOutboxResult("deployments", depId)) {
          ctx.fail(
            "durable_outbox_retry_and_restart",
            "durableOutbox result remained unacked after persistence",
          );
        }

        // Stall-aware watchdog vs 4006 timeout
        ctx.recordFault("event_loop_stall_vs_timeout_4006");
        allowPongs = false;
        nowMs += 10_000;
        hub.tickWatchdog();
        nowMs += 50_000; // stall!
        hub.tickWatchdog();
        if (pair.serverCloseEvents.length !== 0) {
          ctx.fail(
            "event_loop_stall_vs_timeout_4006",
            "stalled tick falsely evicted peer",
          );
        }
        nowMs += 10_000;
        hub.tickWatchdog();
        nowMs += 10_000;
        hub.tickWatchdog();
        if (pair.serverCloseEvents[0]?.code !== 4006) {
          ctx.fail(
            "event_loop_stall_vs_timeout_4006",
            "silent peer was not evicted with 4006",
          );
        }
      } finally {
        peer.close();
        hub.close();
      }
    }
  }

  assertEquals(findings, []);
  assertEquals(faultCounts.priority_eviction_burst, 30);
  assertEquals(faultCounts.durable_outbox_retry_and_restart, 30);
  assertEquals(faultCounts.event_loop_stall_vs_timeout_4006, 30);
});

Deno.test("duplex (DuplexFixed Theorem 10): tail priority eviction & in-RTT replaySync barrier avoid false 4005", async () => {
  const SyncProto = defineDuplexProtocol({
    name: "TailEvictionSyncProto",
    minVersion: 1,
    maxVersion: 2,
    clientToServer: {
      hello: {
        schema: z.strictObject({
          type: z.literal("hello"),
          protocolVersion: z.number().int().positive(),
          peerId: z.string().min(1),
          activeTurns: z.array(z.strictObject({
            id: z.string().min(1),
            epoch: z.number().int().positive(),
            lastSeq: z.number().int().nonnegative(),
            minBufferedSeq: z.number().int().positive().optional(),
          })).optional(),
        }),
      },
      turn_event: {
        schema: z.strictObject({
          type: z.literal("turn_event"),
          turnId: z.string().min(1),
          epoch: z.number().int().positive(),
          seq: z.number().int().positive(),
          kind: z.enum(["step", "stderr"]),
        }),
      },
      turn_replay_sync: {
        schema: z.strictObject({
          type: z.literal("turn_replay_sync"),
          turnId: z.string().min(1),
          epoch: z.number().int().positive(),
          syncedSeq: z.number().int().nonnegative(),
        }),
      },
      turn_complete: {
        schema: z.strictObject({
          type: z.literal("turn_complete"),
          turnId: z.string().min(1),
          epoch: z.number().int().positive(),
          seq: z.number().int().positive(),
        }),
      },
    },
    serverToClient: {
      welcome: {
        schema: z.strictObject({
          type: z.literal("welcome"),
          serverProtocolVersion: z.number().int().positive(),
          peerId: z.string().min(1),
          ackedTurnSeqs: z.record(z.string(), z.number().int().nonnegative()),
        }),
      },
      start_turn: {
        schema: z.strictObject({
          type: z.literal("start_turn"),
          turnId: z.string().min(1),
          epoch: z.number().int().positive(),
        }),
      },
      turn_ack: {
        schema: z.strictObject({
          type: z.literal("turn_ack"),
          turnId: z.string().min(1),
          seq: z.number().int().nonnegative(),
        }),
      },
    },
    handshake: {
      helloType: "hello",
      welcomeType: "welcome",
      extractHello: (h) => ({
        peerId: h.peerId,
        protocolVersion: h.protocolVersion,
        activeStreams: { turns: h.activeTurns ?? [] },
      }),
      extractWelcome: (w) => ({
        peerId: w.peerId,
        protocolVersion: w.serverProtocolVersion,
        ackedStreamSeqs: { turns: w.ackedTurnSeqs },
      }),
    },
    operations: {
      turns: resumableStream({
        requestType: "start_turn",
        eventType: "turn_event",
        completeType: "turn_complete",
        ackType: "turn_ack",
        replaySyncType: "turn_replay_sync",
        getRequestMeta: (m) => ({ id: m.turnId, epoch: m.epoch }),
        getEventMeta: (m) => ({ id: m.turnId, seq: m.seq, epoch: m.epoch }),
        getCompleteMeta: (m) => ({ id: m.turnId, seq: m.seq, epoch: m.epoch }),
        getAckMeta: (m) => ({ id: m.turnId, seq: m.seq }),
        makeAck: (id, seq) => ({ type: "turn_ack", turnId: id, seq }),
        getReplaySyncMeta: (m) => ({
          id: m.turnId,
          syncedSeq: m.syncedSeq,
          epoch: m.epoch,
        }),
        makeReplaySync: (id, syncedSeq, epoch) => ({
          type: "turn_replay_sync",
          turnId: id,
          epoch: epoch ?? 1,
          syncedSeq,
        }),
      }),
    },
  });

  const delivered: string[] = [];
  const hub = createDuplexServerHub({
    protocol: SyncProto,
    pingIntervalMs: 0,
    buildWelcome: ({ peerId, negotiatedVersion, ackedStreamSeqs }) => ({
      type: "welcome" as const,
      serverProtocolVersion: negotiatedVersion,
      peerId,
      ackedTurnSeqs: ackedStreamSeqs.turns ?? {},
    }),
  });
  // Buffer capacity = 1 so low-priority tail frames (`stderr`) are immediately evicted!
  const peer = createDuplexClientPeer({
    protocol: SyncProto,
    maxReplayFramesPerStream: 1,
    replayEvictionPriorities: [
      (f) => f.type === "turn_event" && f.kind === "stderr",
    ],
    enableWatchdogTimer: false,
  });

  try {
    const pair1 = createInMemoryDuplexSocketPair();
    hub.attachSocket({ peerId: "p1", meta: undefined }, pair1.server);
    peer.attachSocket(pair1.client, () => ({
      type: "hello",
      protocolVersion: 2,
      peerId: "p1",
      activeTurns: [],
    }));
    await flushMicrotasks();

    const stream = peer.openStream("turns", {
      id: "t1",
      epoch: 1,
      metadata: undefined,
    });
    const turnPromise = hub.callResumableStream(
      "p1",
      "turns",
      { type: "start_turn", turnId: "t1", epoch: 1 },
      {
        onEvent: (ev) => {
          if (ev.type === "turn_event") delivered.push(`${ev.seq}:${ev.kind}`);
        },
      },
    );

    // Disconnect before emitting frames!
    pair1.server.close(1012, "drop");
    await flushMicrotasks();

    // 1. Pre-hello tail eviction: emit seq=1 (step, kept) then seq=2 (stderr, evicted from tail!).
    stream.emitEvent((seq) => ({
      type: "turn_event",
      turnId: "t1",
      epoch: 1,
      seq,
      kind: "step",
    }));
    stream.emitEvent((seq) => ({
      type: "turn_event",
      turnId: "t1",
      epoch: 1,
      seq,
      kind: "stderr",
    }));
    assertEquals(stream.lastSeq, 2);
    assertEquals(stream.bufferedCount, 1);

    // 2. Reconnect, pause server welcome delivery so we can trigger IN-RTT tail eviction
    //    (emit seq=3 stderr and evict it during the hello <-> welcome RTT)!
    const pair2 = createInMemoryDuplexSocketPair();
    const heldS2C: string[] = [];
    const origServerSend = pair2.server.send.bind(pair2.server);
    pair2.server.send = (data: string) => {
      heldS2C.push(data);
    };
    hub.attachSocket({ peerId: "p1", meta: undefined }, pair2.server);
    peer.attachSocket(pair2.client, (snap) => ({
      type: "hello",
      protocolVersion: 2,
      peerId: "p1",
      activeTurns: (snap.activeStreams.turns ?? []).map((s) => ({
        id: s.id,
        epoch: s.epoch ?? 1,
        lastSeq: s.lastSeq,
        ...(s.minBufferedSeq !== undefined
          ? { minBufferedSeq: s.minBufferedSeq }
          : {}),
      })),
    }));
    await flushMicrotasks();

    // While welcome is still in flight, emit seq=3 (stderr -> evicted!) so nextSeq=3 > hello.lastSeq=2!
    stream.emitEvent((seq) => ({
      type: "turn_event",
      turnId: "t1",
      epoch: 1,
      seq,
      kind: "stderr",
    }));
    assertEquals(stream.lastSeq, 3);

    // Release welcome -> client drains [1], sends `turn_replay_sync(syncedSeq=3)`, opens welcomed!
    pair2.server.send = origServerSend;
    for (const msg of heldS2C) origServerSend(msg);
    await flushMicrotasks();

    // Emit live seq=4 (step) and seq=5 (complete): ZERO 4005 sequence violations!
    stream.emitEvent((seq) => ({
      type: "turn_event",
      turnId: "t1",
      epoch: 1,
      seq,
      kind: "step",
    }));
    stream.emitComplete((seq) => ({
      type: "turn_complete",
      turnId: "t1",
      epoch: 1,
      seq,
    }));
    await turnPromise;
    assertEquals(pair2.serverCloseEvents.length, 0);
    assertEquals(delivered, ["1:step", "4:step"]);
  } finally {
    peer.close();
    hub.close();
  }
});

Deno.test("duplex (QueryEvolution Theorem 5): onOlderPeer omit_if_default rejects semantic drift and omit refuses wire-required fields", () => {
  const catalog = {
    deploy: {
      schema: z.strictObject({
        type: z.literal("deploy"),
        dryRun: z.boolean().default(false),
        requiredV2: z.string(),
      }),
      fields: {
        dryRun: { sinceVersion: 2, onOlderPeer: "omit_if_default" as const },
        requiredV2: { sinceVersion: 2, onOlderPeer: "omit" as const },
      },
    },
  };

  // Default value (`dryRun: false`) cleanly omits on v1 peer when required field is omitted from test catalog:
  const safeCatalog = {
    deploy: {
      schema: z.strictObject({
        type: z.literal("deploy"),
        dryRun: z.boolean().default(false),
      }),
      fields: {
        dryRun: { sinceVersion: 2, onOlderPeer: "omit_if_default" as const },
      },
    },
  };
  const okDowngrade = prepareDuplexOutboundFrame(
    safeCatalog,
    { type: "deploy", dryRun: false },
    { negotiatedVersion: 1 },
  );
  assertEquals(okDowngrade.ok, true);
  if (okDowngrade.ok) {
    assertEquals(JSON.parse(okDowngrade.serialized), { type: "deploy" });
  }

  // Non-default value (`dryRun: true`) MUST fail closed with DuplexVersionError on v1 peer!
  const unsafeDowngrade = prepareDuplexOutboundFrame(
    safeCatalog,
    { type: "deploy", dryRun: true },
    { negotiatedVersion: 1 },
  );
  assertEquals(unsafeDowngrade.ok, false);
  if (!unsafeDowngrade.ok) {
    assertInstanceOf(unsafeDowngrade.error, DuplexVersionError);
  }

  // `onOlderPeer: "omit"` on a wire-required field MUST fail closed with DuplexVersionError!
  const unsafeRequired = prepareDuplexOutboundFrame(
    catalog,
    { type: "deploy", dryRun: false, requiredV2: "must-keep" },
    { negotiatedVersion: 1 },
  );
  assertEquals(unsafeRequired.ok, false);
  if (!unsafeRequired.ok) {
    assertInstanceOf(unsafeRequired.error, DuplexVersionError);
  }

  // Finding 3 + 8: `validateOutbound: true` MUST validate BEFORE version downgrade so Zod
  // `.default(false)` never re-injects stripped v2 fields, and `.nullable()` unwraps cleanly!
  const nullableDefaultCatalog = {
    deploy: {
      schema: z.strictObject({
        type: z.literal("deploy"),
        dryRun: z.boolean().default(false).nullable(),
        extraNote: z.string().optional(),
      }),
      fields: {
        dryRun: { sinceVersion: 2, onOlderPeer: "omit_if_default" as const },
        extraNote: { sinceVersion: 2, onOlderPeer: "omit" as const },
      },
    },
  };
  const okValidated = prepareDuplexOutboundFrame(
    nullableDefaultCatalog,
    { type: "deploy", dryRun: false },
    { negotiatedVersion: 1, validateOutbound: true },
  );
  assertEquals(okValidated.ok, true);
  if (okValidated.ok) {
    assertEquals(JSON.parse(okValidated.serialized), { type: "deploy" });
  }
  const rejectNull = prepareDuplexOutboundFrame(
    nullableDefaultCatalog,
    { type: "deploy", dryRun: null },
    { negotiatedVersion: 1, validateOutbound: true },
  );
  assertEquals(rejectNull.ok, false);
  if (!rejectNull.ok) {
    assertInstanceOf(rejectNull.error, DuplexVersionError);
  }
  const rejectTrue = prepareDuplexOutboundFrame(
    nullableDefaultCatalog,
    { type: "deploy", dryRun: true },
    { negotiatedVersion: 1, validateOutbound: true },
  );
  assertEquals(rejectTrue.ok, false);
  if (!rejectTrue.ok) {
    assertInstanceOf(rejectTrue.error, DuplexVersionError);
  }

  // Finding 8: Inbound v2 fields received on a v1 connection MUST fail closed regardless of `onOlderPeer`.
  const inboundV2Omit = parseDuplexInboundFrame(
    nullableDefaultCatalog,
    JSON.stringify({ type: "deploy", extraNote: "sneaky-v2" }),
    { negotiatedVersion: 1 },
  );
  assertEquals(inboundV2Omit.ok, false);
  if (!inboundV2Omit.ok) {
    assertEquals(inboundV2Omit.reason, "version_violation");
  }
  const inboundV2OmitIfDefault = parseDuplexInboundFrame(
    nullableDefaultCatalog,
    JSON.stringify({ type: "deploy", dryRun: false }),
    { negotiatedVersion: 1 },
  );
  assertEquals(inboundV2OmitIfDefault.ok, false);
  if (!inboundV2OmitIfDefault.ok) {
    assertEquals(inboundV2OmitIfDefault.reason, "version_violation");
  }
});

Deno.test("duplex (review hardening Finding 4): rejects skipped-replay loophole and enforces strict Live seq after replaySync", async () => {
  // Part A: Legacy (no `replaySync`) protocol — skipping unevicted buffered frames
  // `[1, 2, 3]` straight to `seq = 4` MUST trigger `4005` (`SEQUENCE_VIOLATION`)!
  {
    const LegacyProto = defineDuplexProtocol({
      name: "LegacySkipGuardProto",
      minVersion: 1,
      maxVersion: 1,
      clientToServer: {
        hello: {
          schema: z.strictObject({
            type: z.literal("hello"),
            protocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
            activeTurns: z.array(
              z.strictObject({
                id: z.string().min(1),
                epoch: z.number().int().positive(),
                lastSeq: z.number().int().nonnegative(),
                minBufferedSeq: z.number().int().positive().optional(),
                maxBufferedSeq: z.number().int().positive().optional(),
              }),
            ).default([]),
          }),
        },
        turn_event: {
          schema: z.strictObject({
            type: z.literal("turn_event"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
            seq: z.number().int().positive(),
          }),
        },
        turn_complete: {
          schema: z.strictObject({
            type: z.literal("turn_complete"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
            seq: z.number().int().positive(),
          }),
        },
      },
      serverToClient: {
        welcome: {
          schema: z.strictObject({
            type: z.literal("welcome"),
            serverProtocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
            ackedTurnSeqs: z.record(z.string(), z.number().int().nonnegative()),
          }),
        },
        start_turn: {
          schema: z.strictObject({
            type: z.literal("start_turn"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
          }),
        },
        turn_ack: {
          schema: z.strictObject({
            type: z.literal("turn_ack"),
            turnId: z.string().min(1),
            seq: z.number().int().nonnegative(),
          }),
        },
      },
      handshake: {
        helloType: "hello",
        welcomeType: "welcome",
        extractHello: (m) => ({
          peerId: m.peerId,
          protocolVersion: m.protocolVersion,
          activeStreams: { turns: m.activeTurns },
        }),
        extractWelcome: (m) => ({
          peerId: m.peerId,
          protocolVersion: m.serverProtocolVersion,
          ackedStreamSeqs: { turns: m.ackedTurnSeqs },
        }),
      },
      operations: {
        turns: resumableStream({
          requestType: "start_turn",
          eventType: "turn_event",
          completeType: "turn_complete",
          ackType: "turn_ack",
          getRequestMeta: (m) => ({ id: m.turnId, epoch: m.epoch }),
          getEventMeta: (m) => ({ id: m.turnId, seq: m.seq, epoch: m.epoch }),
          getCompleteMeta: (m) => ({
            id: m.turnId,
            seq: m.seq,
            epoch: m.epoch,
          }),
          getAckMeta: (m) => ({ id: m.turnId, seq: m.seq }),
          makeAck: (id, seq) => ({
            type: "turn_ack" as const,
            turnId: id,
            seq,
          }),
        }),
      },
    });

    const hub = createDuplexServerHub({
      protocol: LegacyProto,
      pingIntervalMs: 0,
      buildWelcome: ({ peerId, negotiatedVersion, ackedStreamSeqs }) => ({
        type: "welcome" as const,
        serverProtocolVersion: negotiatedVersion,
        peerId,
        ackedTurnSeqs: ackedStreamSeqs.turns ?? {},
      }),
    });
    const pair1 = createInMemoryDuplexSocketPair();
    try {
      hub.attachSocket({ peerId: "p1", meta: undefined }, pair1.server);
      pair1.client.send(JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        peerId: "p1",
        activeTurns: [],
      }));
      await flushMicrotasks();

      const turnPromise = hub.callResumableStream("p1", "turns", {
        type: "start_turn",
        turnId: "t1",
        epoch: 1,
      });
      await flushMicrotasks();
      pair1.server.close(1012, "drop");
      await flushMicrotasks();

      // Reconnect declaring `lastSeq: 3, minBufferedSeq: 1, maxBufferedSeq: 3` (none evicted!),
      // then jump directly to `seq: 4` skipping `[1, 2, 3]`: server MUST close with 4005!
      const pair2 = createInMemoryDuplexSocketPair();
      hub.attachSocket({ peerId: "p1", meta: undefined }, pair2.server);
      pair2.client.send(JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        peerId: "p1",
        activeTurns: [{
          id: "t1",
          epoch: 1,
          lastSeq: 3,
          minBufferedSeq: 1,
          maxBufferedSeq: 3,
        }],
      }));
      await flushMicrotasks();
      pair2.client.send(JSON.stringify({
        type: "turn_event",
        turnId: "t1",
        epoch: 1,
        seq: 4,
      }));
      await flushMicrotasks();

      assertEquals(pair2.serverCloseEvents.length, 1);
      assertEquals(
        pair2.serverCloseEvents[0]!.code,
        DUPLEX_CLOSE_CODES.SEQUENCE_VIOLATION,
      );
      hub.close();
      await assertRejects(() => turnPromise);
    } finally {
      hub.close();
    }
  }

  // Part B: `replaySync` protocol — (1) `makeReplaySync` sent unconditionally even when
  // `nextSeq === ackedSeq`, and (2) once in `Live`, a gap (`seq = 2` after `syncedSeq = 0`)
  // MUST fail with `4005`!
  {
    const SyncProto = defineDuplexProtocol({
      name: "StrictLiveReplaySyncProto",
      minVersion: 1,
      maxVersion: 1,
      clientToServer: {
        hello: {
          schema: z.strictObject({
            type: z.literal("hello"),
            protocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
            activeTurns: z.array(
              z.strictObject({
                id: z.string().min(1),
                epoch: z.number().int().positive(),
                lastSeq: z.number().int().nonnegative(),
              }),
            ).default([]),
          }),
        },
        turn_event: {
          schema: z.strictObject({
            type: z.literal("turn_event"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
            seq: z.number().int().positive(),
          }),
        },
        turn_complete: {
          schema: z.strictObject({
            type: z.literal("turn_complete"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
            seq: z.number().int().positive(),
          }),
        },
        turn_replay_sync: {
          schema: z.strictObject({
            type: z.literal("turn_replay_sync"),
            turnId: z.string().min(1),
            syncedSeq: z.number().int().nonnegative(),
          }),
        },
      },
      serverToClient: {
        welcome: {
          schema: z.strictObject({
            type: z.literal("welcome"),
            serverProtocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
            ackedTurnSeqs: z.record(z.string(), z.number().int().nonnegative()),
          }),
        },
        start_turn: {
          schema: z.strictObject({
            type: z.literal("start_turn"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
          }),
        },
        turn_ack: {
          schema: z.strictObject({
            type: z.literal("turn_ack"),
            turnId: z.string().min(1),
            seq: z.number().int().nonnegative(),
          }),
        },
      },
      handshake: {
        helloType: "hello",
        welcomeType: "welcome",
        extractHello: (m) => ({
          peerId: m.peerId,
          protocolVersion: m.protocolVersion,
          activeStreams: { turns: m.activeTurns },
        }),
        extractWelcome: (m) => ({
          peerId: m.peerId,
          protocolVersion: m.serverProtocolVersion,
          ackedStreamSeqs: { turns: m.ackedTurnSeqs },
        }),
      },
      operations: {
        turns: resumableStream({
          requestType: "start_turn",
          eventType: "turn_event",
          completeType: "turn_complete",
          ackType: "turn_ack",
          replaySyncType: "turn_replay_sync",
          getRequestMeta: (m) => ({ id: m.turnId, epoch: m.epoch }),
          getEventMeta: (m) => ({ id: m.turnId, seq: m.seq, epoch: m.epoch }),
          getCompleteMeta: (m) => ({
            id: m.turnId,
            seq: m.seq,
            epoch: m.epoch,
          }),
          getAckMeta: (m) => ({ id: m.turnId, seq: m.seq }),
          makeAck: (id, seq) => ({
            type: "turn_ack" as const,
            turnId: id,
            seq,
          }),
          getReplaySyncMeta: (m) => ({
            id: m.turnId,
            syncedSeq: m.syncedSeq,
          }),
          makeReplaySync: (id, syncedSeq) => ({
            type: "turn_replay_sync" as const,
            turnId: id,
            syncedSeq,
          }),
        }),
      },
    });

    const hub = createDuplexServerHub({
      protocol: SyncProto,
      pingIntervalMs: 0,
      buildWelcome: ({ peerId, negotiatedVersion, ackedStreamSeqs }) => ({
        type: "welcome" as const,
        serverProtocolVersion: negotiatedVersion,
        peerId,
        ackedTurnSeqs: ackedStreamSeqs.turns ?? {},
      }),
    });
    const peer = createDuplexClientPeer({
      protocol: SyncProto,
      enableWatchdogTimer: false,
    });
    const pair1 = createInMemoryDuplexSocketPair();
    try {
      hub.attachSocket({ peerId: "p1", meta: undefined }, pair1.server);
      peer.attachSocket(pair1.client, () => ({
        type: "hello",
        protocolVersion: 1,
        peerId: "p1",
        activeTurns: [],
      }));
      await flushMicrotasks();

      peer.openStream("turns", {
        id: "t1",
        epoch: 1,
        metadata: undefined,
      });
      const turnPromise = hub.callResumableStream("p1", "turns", {
        type: "start_turn",
        turnId: "t1",
        epoch: 1,
      });
      await flushMicrotasks();

      // Disconnect with zero frames emitted (`nextSeq === ackedSeq === 0`).
      pair1.server.close(1012, "drop");
      await flushMicrotasks();

      // Reconnect: peer MUST still send `turn_replay_sync(syncedSeq: 0)` to move server to Live!
      const pair2 = createInMemoryDuplexSocketPair();
      const sentByClient: unknown[] = [];
      const origClientSend = pair2.client.send.bind(pair2.client);
      pair2.client.send = (data: string) => {
        sentByClient.push(JSON.parse(data));
        origClientSend(data);
      };
      hub.attachSocket({ peerId: "p1", meta: undefined }, pair2.server);
      peer.attachSocket(pair2.client, (snap) => ({
        type: "hello",
        protocolVersion: 1,
        peerId: "p1",
        activeTurns: (snap.activeStreams.turns ?? []).map((s) => ({
          id: s.id,
          epoch: s.epoch ?? 1,
          lastSeq: s.lastSeq,
        })),
      }));
      await flushMicrotasks();

      assert(
        sentByClient.some((m) =>
          (m as { type?: string; syncedSeq?: number }).type ===
            "turn_replay_sync" &&
          (m as { syncedSeq?: number }).syncedSeq === 0
        ),
        "client must emit replaySync barrier even when nextSeq === ackedSeq",
      );

      // Now server is in Live with lastAckedSeq = 0; injecting a gap (`seq = 2`) MUST close with 4005!
      origClientSend(JSON.stringify({
        type: "turn_event",
        turnId: "t1",
        epoch: 1,
        seq: 2,
      }));
      await flushMicrotasks();
      assertEquals(pair2.serverCloseEvents.length, 1);
      assertEquals(
        pair2.serverCloseEvents[0]!.code,
        DUPLEX_CLOSE_CODES.SEQUENCE_VIOLATION,
      );
      hub.close();
      await assertRejects(() => turnPromise);
    } finally {
      peer.close();
      hub.close();
    }
  }
});

Deno.test("duplex hardening: legacy hello without min/maxBufferedSeq preserves frames, replaySync version/Live/monotonic guards, and validateOutbound default handling", async () => {
  // C1: Legacy protocol whose `hello` activeTurns only transmits `{ id, epoch, lastSeq }`
  // (omitting optional `minBufferedSeq` / `maxBufferedSeq`) MUST NOT drop unacked buffered
  // events or terminal complete frames on reconnect!
  {
    const MinimalHelloProto = defineDuplexProtocol({
      name: "MinimalHelloLegacyProto",
      minVersion: 1,
      maxVersion: 1,
      clientToServer: {
        hello: {
          schema: z.strictObject({
            type: z.literal("hello"),
            protocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
            activeTurns: z.array(
              z.strictObject({
                id: z.string().min(1),
                epoch: z.number().int().positive(),
                lastSeq: z.number().int().nonnegative(),
              }),
            ).default([]),
          }),
        },
        turn_event: {
          schema: z.strictObject({
            type: z.literal("turn_event"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
            seq: z.number().int().positive(),
            text: z.string(),
          }),
        },
        turn_complete: {
          schema: z.strictObject({
            type: z.literal("turn_complete"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
            seq: z.number().int().positive(),
          }),
        },
      },
      serverToClient: {
        welcome: {
          schema: z.strictObject({
            type: z.literal("welcome"),
            serverProtocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
            ackedTurnSeqs: z.record(z.string(), z.number().int().nonnegative()),
          }),
        },
        start_turn: {
          schema: z.strictObject({
            type: z.literal("start_turn"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
          }),
        },
        turn_ack: {
          schema: z.strictObject({
            type: z.literal("turn_ack"),
            turnId: z.string().min(1),
            seq: z.number().int().nonnegative(),
          }),
        },
      },
      handshake: {
        helloType: "hello",
        welcomeType: "welcome",
        extractHello: (m) => ({
          peerId: m.peerId,
          protocolVersion: m.protocolVersion,
          activeStreams: { turns: m.activeTurns },
        }),
        extractWelcome: (m) => ({
          peerId: m.peerId,
          protocolVersion: m.serverProtocolVersion,
          ackedStreamSeqs: { turns: m.ackedTurnSeqs },
        }),
      },
      operations: {
        turns: resumableStream({
          requestType: "start_turn",
          eventType: "turn_event",
          completeType: "turn_complete",
          ackType: "turn_ack",
          getRequestMeta: (m) => ({ id: m.turnId, epoch: m.epoch }),
          getEventMeta: (m) => ({ id: m.turnId, seq: m.seq, epoch: m.epoch }),
          getCompleteMeta: (m) => ({
            id: m.turnId,
            seq: m.seq,
            epoch: m.epoch,
          }),
          getAckMeta: (m) => ({ id: m.turnId, seq: m.seq }),
          makeAck: (id, seq) => ({
            type: "turn_ack" as const,
            turnId: id,
            seq,
          }),
        }),
      },
    });

    const delivered: string[] = [];
    const hub = createDuplexServerHub({
      protocol: MinimalHelloProto,
      pingIntervalMs: 0,
      buildWelcome: ({ peerId, negotiatedVersion, ackedStreamSeqs }) => ({
        type: "welcome" as const,
        serverProtocolVersion: negotiatedVersion,
        peerId,
        ackedTurnSeqs: ackedStreamSeqs.turns ?? {},
      }),
    });
    const peer = createDuplexClientPeer({
      protocol: MinimalHelloProto,
      enableWatchdogTimer: false,
    });
    try {
      const pair1 = createInMemoryDuplexSocketPair();
      hub.attachSocket({ peerId: "p1", meta: undefined }, pair1.server);
      peer.attachSocket(pair1.client, () => ({
        type: "hello",
        protocolVersion: 1,
        peerId: "p1",
        activeTurns: [],
      }));
      await flushMicrotasks();

      const stream = peer.openStream("turns", {
        id: "t1",
        epoch: 1,
        metadata: undefined,
      });
      const turnPromise = hub.callResumableStream(
        "p1",
        "turns",
        { type: "start_turn", turnId: "t1", epoch: 1 },
        {
          onEvent: (ev) => {
            if (ev.type === "turn_event") {
              delivered.push(`${ev.seq}:${ev.text}`);
            }
          },
        },
      );
      await flushMicrotasks();

      // Disconnect, buffer 2 events + terminal complete while disconnected!
      pair1.server.close(1012, "drop");
      await flushMicrotasks();
      stream.emitEvent((seq) => ({
        type: "turn_event",
        turnId: "t1",
        epoch: 1,
        seq,
        text: "a",
      }));
      stream.emitEvent((seq) => ({
        type: "turn_event",
        turnId: "t1",
        epoch: 1,
        seq,
        text: "b",
      }));
      stream.emitComplete((seq) => ({
        type: "turn_complete",
        turnId: "t1",
        epoch: 1,
        seq,
      }));

      // Reconnect sending ONLY `{ id, epoch, lastSeq }` (no min/maxBufferedSeq)!
      const pair2 = createInMemoryDuplexSocketPair();
      hub.attachSocket({ peerId: "p1", meta: undefined }, pair2.server);
      peer.attachSocket(pair2.client, (snap) => ({
        type: "hello",
        protocolVersion: 1,
        peerId: "p1",
        activeTurns: (snap.activeStreams.turns ?? []).map((s) => ({
          id: s.id,
          epoch: s.epoch ?? 1,
          lastSeq: s.lastSeq,
        })),
      }));
      await flushMicrotasks();

      const done = await turnPromise as {
        readonly type: "turn_complete";
        readonly seq: number;
      };
      assertEquals(done.seq, 3);
      assertEquals(delivered, ["1:a", "2:b"]);
    } finally {
      peer.close();
      hub.close();
    }
  }

  // H2: (a) rolling-upgrade v1 peer when `replaySyncType` has `sinceVersion: 2` still enforces 4005,
  //     (b) `stream_replay_sync` in `Live` mode triggers `4005`,
  //     (c) non-monotonic replay (`[seq=5, seq=3]`) while `Replaying` triggers `4005`.
  {
    const RollingSyncProto = defineDuplexProtocol({
      name: "RollingReplaySyncProto",
      minVersion: 1,
      maxVersion: 2,
      clientToServer: {
        hello: {
          schema: z.strictObject({
            type: z.literal("hello"),
            protocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
            activeTurns: z.array(
              z.strictObject({
                id: z.string().min(1),
                epoch: z.number().int().positive(),
                lastSeq: z.number().int().nonnegative(),
              }),
            ).default([]),
          }),
        },
        turn_event: {
          schema: z.strictObject({
            type: z.literal("turn_event"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
            seq: z.number().int().positive(),
          }),
        },
        turn_complete: {
          schema: z.strictObject({
            type: z.literal("turn_complete"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
            seq: z.number().int().positive(),
          }),
        },
        turn_replay_sync: {
          sinceVersion: 2,
          schema: z.strictObject({
            type: z.literal("turn_replay_sync"),
            turnId: z.string().min(1),
            syncedSeq: z.number().int().nonnegative(),
          }),
        },
      },
      serverToClient: {
        welcome: {
          schema: z.strictObject({
            type: z.literal("welcome"),
            serverProtocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
            ackedTurnSeqs: z.record(z.string(), z.number().int().nonnegative()),
          }),
        },
        start_turn: {
          schema: z.strictObject({
            type: z.literal("start_turn"),
            turnId: z.string().min(1),
            epoch: z.number().int().positive(),
          }),
        },
        turn_ack: {
          schema: z.strictObject({
            type: z.literal("turn_ack"),
            turnId: z.string().min(1),
            seq: z.number().int().nonnegative(),
          }),
        },
      },
      handshake: {
        helloType: "hello",
        welcomeType: "welcome",
        extractHello: (m) => ({
          peerId: m.peerId,
          protocolVersion: m.protocolVersion,
          activeStreams: { turns: m.activeTurns },
        }),
        extractWelcome: (m) => ({
          peerId: m.peerId,
          protocolVersion: m.serverProtocolVersion,
          ackedStreamSeqs: { turns: m.ackedTurnSeqs },
        }),
      },
      operations: {
        turns: resumableStream({
          requestType: "start_turn",
          eventType: "turn_event",
          completeType: "turn_complete",
          ackType: "turn_ack",
          replaySyncType: "turn_replay_sync",
          getRequestMeta: (m) => ({ id: m.turnId, epoch: m.epoch }),
          getEventMeta: (m) => ({ id: m.turnId, seq: m.seq, epoch: m.epoch }),
          getCompleteMeta: (m) => ({
            id: m.turnId,
            seq: m.seq,
            epoch: m.epoch,
          }),
          getAckMeta: (m) => ({ id: m.turnId, seq: m.seq }),
          makeAck: (id, seq) => ({
            type: "turn_ack" as const,
            turnId: id,
            seq,
          }),
          getReplaySyncMeta: (m) => ({
            id: m.turnId,
            syncedSeq: m.syncedSeq,
          }),
          makeReplaySync: (id, syncedSeq) => ({
            type: "turn_replay_sync" as const,
            turnId: id,
            syncedSeq,
          }),
        }),
      },
    });

    // H2a: v1 peer reconnect does NOT enter `replaying` forever -> gap `seq = 5` closes with 4005!
    const hub = createDuplexServerHub({
      protocol: RollingSyncProto,
      pingIntervalMs: 0,
      buildWelcome: ({ peerId, negotiatedVersion, ackedStreamSeqs }) => ({
        type: "welcome" as const,
        serverProtocolVersion: negotiatedVersion,
        peerId,
        ackedTurnSeqs: ackedStreamSeqs.turns ?? {},
      }),
    });
    try {
      const p1a = createInMemoryDuplexSocketPair();
      hub.attachSocket({ peerId: "v1-peer", meta: undefined }, p1a.server);
      p1a.client.send(JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        peerId: "v1-peer",
        activeTurns: [],
      }));
      await flushMicrotasks();
      const tV1 = hub.callResumableStream("v1-peer", "turns", {
        type: "start_turn",
        turnId: "t-v1",
        epoch: 1,
      });
      await flushMicrotasks();
      p1a.server.close(1012, "drop");
      await flushMicrotasks();

      const p1b = createInMemoryDuplexSocketPair();
      hub.attachSocket({ peerId: "v1-peer", meta: undefined }, p1b.server);
      p1b.client.send(JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        peerId: "v1-peer",
        activeTurns: [{ id: "t-v1", epoch: 1, lastSeq: 0 }],
      }));
      await flushMicrotasks();
      p1b.client.send(JSON.stringify({
        type: "turn_event",
        turnId: "t-v1",
        epoch: 1,
        seq: 5,
      }));
      await flushMicrotasks();
      assertEquals(
        p1b.serverCloseEvents[0]?.code,
        DUPLEX_CLOSE_CODES.SEQUENCE_VIOLATION,
      );

      // H2b: v2 peer in Live mode sending forged `turn_replay_sync(9999)` closes with 4005!
      const p2a = createInMemoryDuplexSocketPair();
      hub.attachSocket({ peerId: "v2-live", meta: undefined }, p2a.server);
      p2a.client.send(JSON.stringify({
        type: "hello",
        protocolVersion: 2,
        peerId: "v2-live",
        activeTurns: [],
      }));
      await flushMicrotasks();
      const tV2Live = hub.callResumableStream("v2-live", "turns", {
        type: "start_turn",
        turnId: "t-live",
        epoch: 1,
      });
      await flushMicrotasks();
      p2a.client.send(JSON.stringify({
        type: "turn_replay_sync",
        turnId: "t-live",
        syncedSeq: 9999,
      }));
      await flushMicrotasks();
      assertEquals(
        p2a.serverCloseEvents[0]?.code,
        DUPLEX_CLOSE_CODES.SEQUENCE_VIOLATION,
      );

      // H2c: v2 peer sending non-monotonic `[seq=5, seq=3]` while `Replaying` closes with 4005!
      const p2b1 = createInMemoryDuplexSocketPair();
      hub.attachSocket({ peerId: "v2-mono", meta: undefined }, p2b1.server);
      p2b1.client.send(JSON.stringify({
        type: "hello",
        protocolVersion: 2,
        peerId: "v2-mono",
        activeTurns: [],
      }));
      await flushMicrotasks();
      const tV2Mono = hub.callResumableStream("v2-mono", "turns", {
        type: "start_turn",
        turnId: "t-mono",
        epoch: 1,
      });
      await flushMicrotasks();
      p2b1.server.close(1012, "drop");
      await flushMicrotasks();
      const p2b2 = createInMemoryDuplexSocketPair();
      hub.attachSocket({ peerId: "v2-mono", meta: undefined }, p2b2.server);
      p2b2.client.send(JSON.stringify({
        type: "hello",
        protocolVersion: 2,
        peerId: "v2-mono",
        activeTurns: [{ id: "t-mono", epoch: 1, lastSeq: 5 }],
      }));
      await flushMicrotasks();
      p2b2.client.send(JSON.stringify({
        type: "turn_event",
        turnId: "t-mono",
        epoch: 1,
        seq: 5,
      }));
      p2b2.client.send(JSON.stringify({
        type: "turn_event",
        turnId: "t-mono",
        epoch: 1,
        seq: 3,
      }));
      await flushMicrotasks();
      assertEquals(
        p2b2.serverCloseEvents[0]?.code,
        DUPLEX_CLOSE_CODES.SEQUENCE_VIOLATION,
      );

      hub.close();
      await assertRejects(() => tV1);
      await assertRejects(() => tV2Live);
      await assertRejects(() => tV2Mono);
    } finally {
      hub.close();
    }
  }

  // M3: `validateOutbound: true` with omitted `.default(...)` under `onOlderPeer: "reject"`,
  // non-deterministic default factory under `"omit_if_default"`, and `.pipe`/`.transform` unwrapping!
  {
    let seqCounter = 0;
    const defaultCatalog = {
      deploy: {
        schema: z.strictObject({
          type: z.literal("deploy"),
          v2RejectDefault: z.boolean().default(false),
          v2RandomDefault: z.string().default(() => `id-${++seqCounter}`),
          v2PipedDefault: z.boolean().default(false).transform((v) => v),
        }),
        fields: {
          v2RejectDefault: { sinceVersion: 2, onOlderPeer: "reject" as const },
          v2RandomDefault: {
            sinceVersion: 2,
            onOlderPeer: "omit_if_default" as const,
          },
          v2PipedDefault: {
            sinceVersion: 2,
            onOlderPeer: "omit_if_default" as const,
          },
        },
      },
    };
    // Omitting all 3 v2 fields on input with `validateOutbound: true` strips materialized
    // Zod defaults cleanly on v1 without falsely tripping `reject` or double-calling factory!
    const okOmitted = prepareDuplexOutboundFrame(
      defaultCatalog,
      { type: "deploy" },
      { negotiatedVersion: 1, validateOutbound: true },
    );
    assertEquals(okOmitted.ok, true);
    if (okOmitted.ok) {
      assertEquals(JSON.parse(okOmitted.serialized), { type: "deploy" });
    }
    // Explicitly providing `v2PipedDefault: false` matches unwrapped default -> strips cleanly!
    const okPipedDefault = prepareDuplexOutboundFrame(
      defaultCatalog,
      { type: "deploy", v2PipedDefault: false },
      { negotiatedVersion: 1, validateOutbound: true },
    );
    assertEquals(okPipedDefault.ok, true);
    if (okPipedDefault.ok) {
      assertEquals(JSON.parse(okPipedDefault.serialized), { type: "deploy" });
    }
    // Explicitly providing `v2PipedDefault: true` fails closed!
    const badPiped = prepareDuplexOutboundFrame(
      defaultCatalog,
      { type: "deploy", v2PipedDefault: true },
      { negotiatedVersion: 1, validateOutbound: true },
    );
    assertEquals(badPiped.ok, false);
    if (!badPiped.ok) {
      assertInstanceOf(badPiped.error, DuplexVersionError);
    }
    // Explicitly providing `v2RejectDefault: false` fails closed under `"reject"`!
    const badReject = prepareDuplexOutboundFrame(
      defaultCatalog,
      { type: "deploy", v2RejectDefault: false },
      { negotiatedVersion: 1, validateOutbound: true },
    );
    assertEquals(badReject.ok, false);
    if (!badReject.ok) {
      assertInstanceOf(badReject.error, DuplexVersionError);
    }
  }
});

Deno.test("duplex runtime: prototype keys, replay monotonicity, post-terminal emits, and welcome replay fail closed", async () => {
  // 1. Object.prototype frame types never crash parseDuplexInboundFrame or prepareDuplexOutboundFrame.
  for (const protoKey of ["toString", "constructor", "valueOf", "__proto__"]) {
    const parsed = parseDuplexInboundFrame(
      TestDuplexProtocol.clientToServer,
      JSON.stringify({ type: protoKey }),
    );
    assertEquals(parsed.ok, false);
    if (!parsed.ok) {
      assertEquals(parsed.reason, "unknown_type");
    }
    const prepared = prepareDuplexOutboundFrame(
      TestDuplexProtocol.clientToServer,
      { type: protoKey } as never,
    );
    assertEquals(prepared.ok, false);
  }

  // 2. PriorityReplayBuffer enforces positive safe-int seq, strict monotonicity even after ack drain, and safe ackedSeq.
  const buf = new PriorityReplayBuffer<{ readonly n: number }>({
    maxFrames: 4,
  });
  let threw = false;
  try {
    buf.push(0, { n: 0 });
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
  buf.push(5, { n: 5 });
  threw = false;
  try {
    buf.ack(Number.NaN);
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
  assertEquals(buf.size, 1);
  assertEquals(buf.ack(5), 0);
  threw = false;
  try {
    buf.push(3, { n: 3 });
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
  buf.push(6, { n: 6 });
  assertEquals(buf.size, 1);

  // 3. Stream ID "toString" in ackedStreamSeqs does NOT wipe buffered frames via Object.prototype lookup,
  //    and post-terminal emits throw DuplexProtocolError.
  const replayedSeqs: number[] = [];
  let peerMessages = 0;
  const peer = createDuplexClientPeer({
    protocol: TestDuplexProtocol,
    enableWatchdogTimer: false,
    onMessage: () => {
      peerMessages += 1;
    },
  });
  const turn = peer.openStream("turns", {
    id: "toString",
    epoch: 1,
    metadata: undefined,
  });
  turn.emitEvent((seq) => ({
    type: "turn_event",
    turnId: "toString",
    epoch: 1,
    seq,
    event: { type: "init", model: "m" },
  }));
  turn.emitComplete((seq) => ({
    type: "turn_complete",
    turnId: "toString",
    epoch: 1,
    seq,
    output: "done",
  }));
  let postTermThrew = false;
  try {
    turn.emitEvent((seq) => ({
      type: "turn_event",
      turnId: "toString",
      epoch: 1,
      seq,
      event: { type: "init", model: "m2" },
    }));
  } catch {
    postTermThrew = true;
  }
  assertEquals(postTermThrew, true);

  const pair1 = createInMemoryDuplexSocketPair({
    filterClientToServer: (raw) => {
      const parsed = JSON.parse(raw) as { type?: string; seq?: number };
      if (parsed.type === "turn_event" || parsed.type === "turn_complete") {
        replayedSeqs.push(parsed.seq ?? -1);
      }
      return true;
    },
  });
  peer.attachSocket(pair1.client, () => ({
    type: "hello",
    protocolVersion: 2,
    peerId: "p-proto",
    activeTurns: [],
  }));
  pair1.server.send(
    JSON.stringify({
      type: "welcome",
      protocolVersion: 2,
      peerId: "p-proto",
      ackedTurnSeqs: {},
      staleTurnIds: [],
      staleBuildIds: [],
    }),
  );
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(peer.isWelcomed(), true);
  assertEquals(replayedSeqs, [1, 2]);
  peer.close();

  // 4. Failing sendRaw during welcome replay synchronously detaches activeSocket so queued frames
  //    arriving before an async WebSocket "close" event are ignored.
  let throwOnReplay = false;
  let asyncClosedCode: number | undefined;
  const messageListeners: Array<(ev: { data: unknown }) => void> = [];
  const asyncStubSocket = {
    readyState: 1,
    send(_data: string) {
      if (throwOnReplay) throw new Error("boom during replay");
    },
    close(code?: number, reason?: string) {
      asyncClosedCode = code;
      // Intentionally do NOT fire "close" synchronously (mirrors real WebSocket CLOSING state).
      void reason;
    },
    addEventListener(
      type: "message" | "close" | "error",
      cb:
        | ((ev: { data: unknown }) => void)
        | ((ev: { code?: number; reason?: string }) => void)
        | ((ev: unknown) => void),
    ) {
      if (type === "message") {
        messageListeners.push(cb as (ev: { data: unknown }) => void);
      }
    },
  };
  const emitStubMessage = (frame: unknown): void => {
    const raw = JSON.stringify(frame);
    for (const cb of messageListeners) {
      cb({ data: raw });
    }
  };
  const peerFail = createDuplexClientPeer({
    protocol: TestDuplexProtocol,
    enableWatchdogTimer: false,
    onMessage: () => {
      peerMessages += 1;
    },
  });
  const sFail = peerFail.openStream("turns", {
    id: "t-fail",
    epoch: 1,
    metadata: undefined,
  });
  sFail.emitEvent((seq) => ({
    type: "turn_event",
    turnId: "t-fail",
    epoch: 1,
    seq,
    event: { type: "init", model: "m" },
  }));
  peerFail.attachSocket(asyncStubSocket, () => ({
    type: "hello",
    protocolVersion: 2,
    peerId: "p-fail",
    activeTurns: [],
  }));
  await Promise.resolve();
  throwOnReplay = true;
  const messagesBefore = peerMessages;
  emitStubMessage({
    type: "welcome",
    protocolVersion: 2,
    peerId: "p-fail",
    ackedTurnSeqs: {},
    staleTurnIds: [],
    staleBuildIds: [],
  });
  // Queued frame arrives before the async "close" event fires: MUST be ignored!
  emitStubMessage({ type: "ping", ts: 123 });
  assertEquals(peerFail.isWelcomed(), false);
  assertEquals(peerMessages, messagesBefore);
  assertEquals(asyncClosedCode, DUPLEX_CLOSE_CODES.INVALID_FRAME);
  peerFail.close();

  // 5. Hub rejects untrusted {"type":"toString"}, non-safe-int, and MAX_SAFE_INTEGER
  //    hello reattach watermarks with INVALID_FRAME, cleans up idle/failed sessions,
  //    and defineDuplexProtocol rejects unknown catalog references at definition time.
  let badDefThrew = false;
  try {
    defineDuplexProtocol({
      name: "BadCatalogRefProto",
      minVersion: 1,
      maxVersion: 1,
      clientToServer: {
        hello: {
          schema: z.strictObject({
            type: z.literal("hello"),
            protocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
          }),
        },
      },
      serverToClient: {
        welcome: {
          schema: z.strictObject({
            type: z.literal("welcome"),
            protocolVersion: z.number().int().positive(),
            peerId: z.string().min(1),
          }),
        },
      },
      handshake: {
        helloType: "hello",
        welcomeType: "welcome",
        extractHello: (h) => ({
          protocolVersion: h.protocolVersion,
          peerId: h.peerId,
        }),
        extractWelcome: (w) => ({
          protocolVersion: w.protocolVersion,
          peerId: w.peerId,
        }),
      },
      operations: {
        broken: ephemeralRpc({
          requestType: "does_not_exist" as never,
          responseType: "hello",
          getRequestId: () => "1",
          getResponseId: () => "1",
        }),
      },
    });
  } catch {
    badDefThrew = true;
  }
  assertEquals(badDefThrew, true);

  const LooseHelloProto = defineDuplexProtocol({
    name: "LooseHelloProto",
    minVersion: 1,
    maxVersion: 1,
    clientToServer: {
      hello: {
        schema: z.strictObject({
          type: z.literal("hello"),
          protocolVersion: z.number().int().positive(),
          peerId: z.string().min(1),
          lastSeq: z.number(),
        }),
      },
      work_event: {
        schema: z.strictObject({
          type: z.literal("work_event"),
          id: z.string().min(1),
          seq: z.number().int().positive(),
        }),
      },
      work_complete: {
        schema: z.strictObject({
          type: z.literal("work_complete"),
          id: z.string().min(1),
          seq: z.number().int().positive(),
        }),
      },
      work_error: {
        schema: z.strictObject({
          type: z.literal("work_error"),
          id: z.string().min(1),
          seq: z.number().int().positive(),
          message: z.string(),
        }),
      },
    },
    serverToClient: {
      welcome: {
        schema: z.strictObject({
          type: z.literal("welcome"),
          protocolVersion: z.number().int().positive(),
          peerId: z.string().min(1),
        }),
      },
      work_dispatch: {
        schema: z.strictObject({
          type: z.literal("work_dispatch"),
          id: z.string().min(1),
        }),
      },
      work_ack: {
        schema: z.strictObject({
          type: z.literal("work_ack"),
          id: z.string().min(1),
          seq: z.number().int().nonnegative(),
        }),
      },
    },
    handshake: {
      helloType: "hello",
      welcomeType: "welcome",
      extractHello: (h) => ({
        protocolVersion: h.protocolVersion,
        peerId: h.peerId,
        activeStreams: {
          work: [{ id: "s1", lastSeq: h.lastSeq }],
        },
      }),
      extractWelcome: (w) => ({
        protocolVersion: w.protocolVersion,
        peerId: w.peerId,
      }),
    },
    operations: {
      work: resumableStream({
        requestType: "work_dispatch",
        eventType: "work_event",
        completeType: "work_complete",
        errorType: "work_error",
        ackType: "work_ack",
        getRequestMeta: () => ({ id: "s1" }),
        getEventMeta: () => ({ id: "s1", seq: 1 }),
        getCompleteMeta: () => ({ id: "s1", seq: 1 }),
        getErrorMeta: () => ({ id: "s1", seq: 1, message: "e" }),
        getAckMeta: () => ({ id: "s1", seq: 1 }),
        makeAck: (id, seq) => ({
          type: "work_ack" as const,
          id,
          seq,
        }),
      }),
    },
  });
  let connectedCount = 0;
  const hub = createDuplexServerHub({
    protocol: LooseHelloProto,
    buildWelcome: ({ peerId, negotiatedVersion }) => ({
      type: "welcome" as const,
      protocolVersion: negotiatedVersion,
      peerId,
    }),
    onPeerConnected: () => {
      connectedCount += 1;
    },
  });
  let protoCloseCode: number | undefined;
  const pProto = createInMemoryDuplexSocketPair();
  pProto.client.addEventListener("close", (ev) => {
    protoCloseCode = ev.code;
  });
  hub.attachSocket({ peerId: "bad-proto", meta: undefined }, pProto.server);
  pProto.client.send(JSON.stringify({ type: "toString" }));
  await Promise.resolve();
  assertEquals(protoCloseCode, DUPLEX_CLOSE_CODES.INVALID_FRAME);
  assertEquals(hub.getPeerSession("bad-proto"), null);

  for (
    const [peerId, lastSeq] of [
      ["bad-seq-float", 1.5],
      ["bad-seq-max", Number.MAX_SAFE_INTEGER],
    ] as const
  ) {
    let badSeqCloseCode: number | undefined;
    const pBadSeq = createInMemoryDuplexSocketPair();
    pBadSeq.client.addEventListener("close", (ev) => {
      badSeqCloseCode = ev.code;
    });
    hub.attachSocket({ peerId, meta: undefined }, pBadSeq.server);
    pBadSeq.client.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        peerId,
        lastSeq,
      }),
    );
    await Promise.resolve();
    assertEquals(badSeqCloseCode, DUPLEX_CLOSE_CODES.INVALID_FRAME);
    assertEquals(hub.getPeerSession(peerId), null);
  }
  assertEquals(connectedCount, 0);
  hub.close();
});
