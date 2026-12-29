import { assert, assertEquals, assertRejects } from "@std/assert";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { generateDuplexContract } from "./index.ts";
import {
  defineDuplexProtocol,
  DUPLEX_CLOSE_CODES,
  durableOutbox,
  ephemeralRpc,
} from "../protocol/duplex.ts";

const SampleActivatorProtocol = defineDuplexProtocol({
  name: "SampleActivatorControl",
  minVersion: 1,
  maxVersion: 2,
  clientToServer: {
    hello: {
      schema: z.strictObject({
        type: z.literal("hello"),
        protocolVersion: z.number().int().positive(),
        minProtocolVersion: z.number().int().positive().optional(),
        activatorId: z.string().min(1),
        services: z.array(z.string()).default([]),
        ownerSignedServices: z.array(z.string()).optional(),
      }),
    },
    pong: {
      schema: z.strictObject({
        type: z.literal("pong"),
      }),
    },
    deploy_result: {
      schema: z.strictObject({
        type: z.literal("deploy_result"),
        result: z.strictObject({
          deploymentId: z.string().min(1),
          service: z.string().min(1),
          status: z.enum(["succeeded", "rolled_back", "failed"]),
          error: z.string().optional(),
          finishedAt: z.string().optional(),
        }),
      }),
    },
    rollback_result: {
      schema: z.strictObject({
        type: z.literal("rollback_result"),
        requestId: z.string().min(1),
        service: z.string().min(1),
        ok: z.boolean(),
        error: z.string().optional(),
      }),
    },
  },
  serverToClient: {
    welcome: {
      schema: z.strictObject({
        type: z.literal("welcome"),
        serverProtocolVersion: z.number().int().positive(),
        activatorId: z.string().min(1),
      }),
    },
    ping: {
      schema: z.strictObject({
        type: z.literal("ping"),
      }),
    },
    deploy_release: {
      schema: z.strictObject({
        type: z.literal("deploy_release"),
        deploy: z.strictObject({
          deploymentId: z.string().min(1),
          service: z.string().min(1),
          archiveUrl: z.string().min(1),
        }),
      }),
    },
    deploy_result_ack: {
      schema: z.strictObject({
        type: z.literal("deploy_result_ack"),
        deploymentId: z.string().min(1),
      }),
    },
    rollback_service: {
      schema: z.strictObject({
        type: z.literal("rollback_service"),
        requestId: z.string().min(1),
        service: z.string().min(1),
      }),
    },
  },
  handshake: {
    helloType: "hello",
    welcomeType: "welcome",
    extractHello: (m) => ({
      peerId: m.activatorId,
      protocolVersion: m.protocolVersion,
      minProtocolVersion: m.minProtocolVersion,
    }),
    extractWelcome: (m) => ({
      peerId: m.activatorId,
      protocolVersion: m.serverProtocolVersion,
    }),
  },
  heartbeat: {
    pingType: "ping",
    pongType: "pong",
    makePing: (_nowMs) => ({ type: "ping" as const }),
    makePong: (_ping) => ({ type: "pong" as const }),
  },
  operations: {
    deployments: durableOutbox({
      dispatchType: "deploy_release",
      resultType: "deploy_result",
      ackType: "deploy_result_ack",
      getDispatchId: (m: { deploy: { deploymentId: string } }) =>
        m.deploy.deploymentId,
      getResultId: (m: { result: { deploymentId: string } }) =>
        m.result.deploymentId,
      getAckId: (m: { deploymentId: string }) => m.deploymentId,
      makeAck: (deploymentId: string) => ({
        type: "deploy_result_ack" as const,
        deploymentId,
      }),
    }),
    rollbacks: ephemeralRpc({
      requestType: "rollback_service",
      responseType: "rollback_result",
      getRequestId: (r: { requestId: string }) => r.requestId,
      getResponseId: (r: { requestId: string }) => r.requestId,
    }),
  },
});

Deno.test("generateDuplexContract: emits AST, non-nullability flags, and verified positive/negative golden wire frames", async () => {
  const dir = await Deno.makeTempDir({ prefix: "duplex-contract-" });
  const outPath = join(dir, "contract.json");
  try {
    const contract = await generateDuplexContract(SampleActivatorProtocol, {
      output: outPath,
    });

    assertEquals(contract.version, 1);
    assertEquals(contract.kind, "duplex_websocket");
    assertEquals(contract.protocol.minVersion, 1);
    assertEquals(contract.protocol.maxVersion, 2);
    assertEquals(contract.protocol.closeCodes, DUPLEX_CLOSE_CODES);
    assertEquals(contract.operations.deployments?.kind, "durable_outbox");
    assertEquals(contract.operations.rollbacks?.kind, "ephemeral_rpc");

    const hello = contract.clientToServer.hello!;
    assertEquals(hello.closed, true);
    const minProtoField = hello.fields.find((f) =>
      f.name === "minProtocolVersion"
    )!;
    assertEquals(minProtoField.requiredOnWire, false);
    assertEquals(minProtoField.nullable, false);

    const servicesField = hello.fields.find((f) => f.name === "services")!;
    assertEquals(servicesField.requiredOnWire, false);
    assertEquals(servicesField.hasDefault, true);
    assertEquals(servicesField.nullable, false);

    // Must synthesize negative goldens catching Go `MinProtocol: 0`, `Services: null`, and extra fields!
    const invalidNames = new Set(hello.goldenInvalid.map((g) => g.name));
    assert(invalidNames.has("unknown_extra_field"));
    assert(invalidNames.has("below_min_minProtocolVersion"));
    assert(invalidNames.has("below_min_protocolVersion"));
    assert(invalidNames.has("null_services"));
    assert(invalidNames.has("null_ownerSignedServices"));

    const rollbackReq = contract.serverToClient.rollback_service!;
    const rollbackInvalidNames = new Set(
      rollbackReq.goldenInvalid.map((g) => g.name),
    );
    assert(rollbackInvalidNames.has("unknown_extra_field"));
    assert(rollbackInvalidNames.has("missing_requestId"));
    assert(rollbackInvalidNames.has("empty_requestId"));

    const diskText = await readFile(outPath, "utf8");
    assertEquals(diskText, JSON.stringify(contract, null, 2) + "\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

Deno.test("generateDuplexContract: refuses unportable .refine() checks by default unless unportableChecks is ignore", async () => {
  const UnportableProto = defineDuplexProtocol({
    name: "Unportable",
    minVersion: 1,
    maxVersion: 1,
    clientToServer: {
      hello: {
        schema: z.object({
          type: z.literal("hello"),
          peerId: z.string(),
          a: z.number(),
          b: z.number(),
        }).refine((m) => m.a <= m.b, { message: "a <= b" }),
      },
    },
    serverToClient: {
      welcome: {
        schema: z.object({
          type: z.literal("welcome"),
          peerId: z.string(),
        }),
      },
    },
    handshake: {
      helloType: "hello",
      welcomeType: "welcome",
      extractHello: (m) => ({ peerId: m.peerId, protocolVersion: 1 }),
      extractWelcome: (m) => ({ peerId: m.peerId, protocolVersion: 1 }),
    },
  });

  await assertRejects(() => generateDuplexContract(UnportableProto));
  const ignored = await generateDuplexContract(UnportableProto, {
    unportableChecks: "ignore",
  });
  assertEquals(ignored.protocol.name, "Unportable");
});

Deno.test("generateDuplexContract: exports replaySyncType and versioned onOlderPeer policy metadata", async () => {
  const { resumableStream } = await import("../protocol/duplex.ts");
  const StreamProto = defineDuplexProtocol({
    name: "ResumableMetaContract",
    minVersion: 1,
    maxVersion: 2,
    clientToServer: {
      hello: {
        schema: z.strictObject({
          type: z.literal("hello"),
          peerId: z.string().min(1),
          protocolVersion: z.number().int().positive(),
        }),
      },
      ev: {
        schema: z.strictObject({
          type: z.literal("ev"),
          streamId: z.string().min(1),
          seq: z.number().int().positive(),
          dryRun: z.boolean().default(false),
        }),
        fields: {
          dryRun: { sinceVersion: 2, onOlderPeer: "omit_if_default" },
        },
      },
      done: {
        schema: z.strictObject({
          type: z.literal("done"),
          streamId: z.string().min(1),
          seq: z.number().int().positive(),
        }),
      },
      replay_sync: {
        schema: z.strictObject({
          type: z.literal("replay_sync"),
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
          serverProtocolVersion: z.number().int().positive(),
        }),
      },
      start: {
        schema: z.strictObject({
          type: z.literal("start"),
          streamId: z.string().min(1),
        }),
      },
      ack: {
        schema: z.strictObject({
          type: z.literal("ack"),
          streamId: z.string().min(1),
          ackedSeq: z.number().int().nonnegative(),
        }),
      },
    },
    handshake: {
      helloType: "hello",
      welcomeType: "welcome",
      extractHello: (m) => ({
        peerId: m.peerId,
        protocolVersion: m.protocolVersion,
      }),
      extractWelcome: (m) => ({
        peerId: m.peerId,
        protocolVersion: m.serverProtocolVersion,
      }),
    },
    operations: {
      turns: resumableStream({
        requestType: "start",
        eventType: "ev",
        completeType: "done",
        ackType: "ack",
        replaySyncType: "replay_sync",
        getRequestMeta: (m: { streamId: string }) => ({ id: m.streamId }),
        getEventMeta: (m: { streamId: string; seq: number }) => ({
          id: m.streamId,
          seq: m.seq,
        }),
        getCompleteMeta: (m: { streamId: string; seq: number }) => ({
          id: m.streamId,
          seq: m.seq,
        }),
        getAckMeta: (m: { streamId: string; ackedSeq: number }) => ({
          id: m.streamId,
          seq: m.ackedSeq,
        }),
        makeAck: (id: string, ackedSeq: number) => ({
          type: "ack" as const,
          streamId: id,
          ackedSeq,
        }),
        getReplaySyncMeta: (m: { streamId: string; syncedSeq: number }) => ({
          id: m.streamId,
          syncedSeq: m.syncedSeq,
        }),
        makeReplaySync: (id: string, syncedSeq: number) => ({
          type: "replay_sync" as const,
          streamId: id,
          syncedSeq,
        }),
      }),
    },
  });

  const contract = await generateDuplexContract(StreamProto);
  assertEquals(contract.operations.turns?.kind, "resumable_stream");
  if (contract.operations.turns?.kind === "resumable_stream") {
    assertEquals(contract.operations.turns.replaySyncType, "replay_sync");
  }
  const dryRunField = contract.clientToServer.ev!.fields.find((f) =>
    f.name === "dryRun"
  )!;
  assertEquals(dryRunField.sinceVersion, 2);
  assertEquals(dryRunField.onOlderPeer, "omit_if_default");
});
