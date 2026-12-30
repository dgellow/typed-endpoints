/**
 * End-to-end verification of live `generateDuplexContract()` outputs against
 * the Lean-compiled `te-oracle` reference verifier (`formal/TypedEndpoints/OracleCLI.lean`).
 *
 * Run by `./scripts/test-formal`, which builds `te-oracle` and passes its path
 * in `TE_ORACLE`.
 */

import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import {
  type Contract,
  type DuplexContract,
  generateContract,
  generateDuplexContract,
} from "../../src/contract/index.ts";
import {
  defineDuplexProtocol,
  durableOutbox,
  ephemeralRpc,
  resumableStream,
} from "../../src/protocol/duplex.ts";

const oraclePath = Deno.env.get("TE_ORACLE");
if (!oraclePath) {
  throw new Error("TE_ORACLE is not set; run ./scripts/test-formal");
}

interface OracleFinding {
  readonly severity: "error" | "warn";
  readonly category: string;
  readonly location: string;
  readonly message: string;
}

interface OracleReport {
  readonly ok: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly findings: readonly OracleFinding[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function runOracleSubcommandRaw(
  subcommand: "audit-duplex" | "audit-contract",
  rawJson: string,
): Promise<{ readonly code: number; readonly report: OracleReport }> {
  const child = new Deno.Command(oraclePath!, {
    args: [subcommand, "--json", "-"],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  const writer = child.stdin.getWriter();
  await writer.write(encoder.encode(rawJson));
  await writer.close();

  const { code, stdout, stderr } = await child.output();
  const outText = decoder.decode(stdout).trim();
  const errText = decoder.decode(stderr).trim();
  if (!outText) {
    throw new Error(
      `te-oracle ${subcommand} exited ${code} without JSON output (stderr: ${errText})`,
    );
  }
  return { code, report: JSON.parse(outText) as OracleReport };
}

function runOracleRaw(
  rawJson: string,
): Promise<{ readonly code: number; readonly report: OracleReport }> {
  return runOracleSubcommandRaw("audit-duplex", rawJson);
}

function runOracle(
  doc: unknown,
): Promise<{ readonly code: number; readonly report: OracleReport }> {
  return runOracleRaw(JSON.stringify(doc));
}

function runContractOracleRaw(
  rawJson: string,
): Promise<{ readonly code: number; readonly report: OracleReport }> {
  return runOracleSubcommandRaw("audit-contract", rawJson);
}

function runContractOracle(
  doc: unknown,
): Promise<{ readonly code: number; readonly report: OracleReport }> {
  return runContractOracleRaw(JSON.stringify(doc));
}

function cloneContract(contract: DuplexContract): Record<string, unknown> {
  return structuredClone(contract) as unknown as Record<string, unknown>;
}

const MAX_SAFE_INT53 = 9_007_199_254_740_991;

const CleanDuplexProtocol = defineDuplexProtocol({
  name: "OracleCleanReference",
  minVersion: 1,
  maxVersion: 2,
  clientToServer: {
    hello: {
      schema: z.strictObject({
        type: z.literal("hello"),
        protocolVersion: z.number().int().positive().lt(1000),
        peerId: z.string().min(1),
        dryRun: z.boolean().default(false),
        weight: z.number().default(1.5),
        note: z.string().nullable(),
        reserved: z.null(),
        mode: z.enum(["fast", "strict"]).default("fast"),
        ackedCounts: z.record(
          z.string(),
          z.number().int().nonnegative().max(MAX_SAFE_INT53),
        ).default({}),
      }),
      fields: {
        dryRun: { sinceVersion: 2, onOlderPeer: "omit_if_default" },
      },
    },
    pong: {
      schema: z.strictObject({
        type: z.literal("pong"),
      }),
    },
    deploy_result: {
      schema: z.strictObject({
        type: z.literal("deploy_result"),
        deploymentId: z.string().min(1),
        ok: z.boolean(),
      }),
    },
    ping_rpc_result: {
      schema: z.strictObject({
        type: z.literal("ping_rpc_result"),
        requestId: z.string().min(1),
        ok: z.boolean(),
      }),
    },
    turn_event: {
      schema: z.strictObject({
        type: z.literal("turn_event"),
        turnId: z.string().min(1),
        seq: z.number().int().positive().max(MAX_SAFE_INT53),
        kind: z.enum(["step", "stderr"]),
      }),
    },
    turn_complete: {
      schema: z.strictObject({
        type: z.literal("turn_complete"),
        turnId: z.string().min(1),
        seq: z.number().int().positive().max(MAX_SAFE_INT53),
      }),
    },
    turn_replay_sync: {
      schema: z.strictObject({
        type: z.literal("turn_replay_sync"),
        turnId: z.string().min(1),
        syncedSeq: z.number().int().nonnegative().max(MAX_SAFE_INT53),
      }),
    },
  },
  serverToClient: {
    welcome: {
      schema: z.strictObject({
        type: z.literal("welcome"),
        serverProtocolVersion: z.number().int().positive().lt(1000),
        peerId: z.string().min(1),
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
        deploymentId: z.string().min(1),
      }),
    },
    deploy_result_ack: {
      schema: z.strictObject({
        type: z.literal("deploy_result_ack"),
        deploymentId: z.string().min(1),
      }),
    },
    ping_rpc: {
      schema: z.strictObject({
        type: z.literal("ping_rpc"),
        requestId: z.string().min(1),
      }),
    },
    start_turn: {
      schema: z.strictObject({
        type: z.literal("start_turn"),
        turnId: z.string().min(1),
      }),
    },
    turn_ack: {
      schema: z.strictObject({
        type: z.literal("turn_ack"),
        turnId: z.string().min(1),
        seq: z.number().int().nonnegative().max(MAX_SAFE_INT53),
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
  heartbeat: {
    pingType: "ping",
    pongType: "pong",
    makePing: () => ({ type: "ping" as const }),
    makePong: () => ({ type: "pong" as const }),
  },
  operations: {
    deployments: durableOutbox({
      dispatchType: "deploy_release",
      resultType: "deploy_result",
      ackType: "deploy_result_ack",
      getDispatchId: (m: { deploymentId: string }) => m.deploymentId,
      getResultId: (m: { deploymentId: string }) => m.deploymentId,
      getAckId: (m: { deploymentId: string }) => m.deploymentId,
      makeAck: (id) => ({ type: "deploy_result_ack", deploymentId: id }),
    }),
    probes: ephemeralRpc({
      requestType: "ping_rpc",
      responseType: "ping_rpc_result",
      getRequestId: (m: { requestId: string }) => m.requestId,
      getResponseId: (m: { requestId: string }) => m.requestId,
    }),
    turns: resumableStream({
      requestType: "start_turn",
      eventType: "turn_event",
      completeType: "turn_complete",
      ackType: "turn_ack",
      replaySyncType: "turn_replay_sync",
      getRequestMeta: (m: { turnId: string }) => ({ id: m.turnId }),
      getEventMeta: (m: { turnId: string; seq: number }) => ({
        id: m.turnId,
        seq: m.seq,
      }),
      getCompleteMeta: (m: { turnId: string; seq: number }) => ({
        id: m.turnId,
        seq: m.seq,
      }),
      getAckMeta: (m: { turnId: string; seq: number }) => ({
        id: m.turnId,
        seq: m.seq,
      }),
      makeAck: (id, seq) => ({ type: "turn_ack", turnId: id, seq }),
      getReplaySyncMeta: (m: { turnId: string; syncedSeq: number }) => ({
        id: m.turnId,
        syncedSeq: m.syncedSeq,
      }),
      makeReplaySync: (id, syncedSeq) => ({
        type: "turn_replay_sync",
        turnId: id,
        syncedSeq,
      }),
    }),
  },
});

Deno.test("te-oracle: clean duplex contract passes with zero findings and two-sided golden parity", async () => {
  const contract = await generateDuplexContract(CleanDuplexProtocol);
  const { code, report } = await runOracle(contract);

  assertEquals(code, 0);
  assertEquals(report, {
    ok: true,
    errorCount: 0,
    warningCount: 0,
    findings: [],
  });
});

Deno.test("te-oracle: verifies Zod v4 Int53 clamping and detects cross-host Int53 / Rust u64 hazards in contract JSON", async () => {
  const baseContract = await generateDuplexContract(CleanDuplexProtocol);

  // Zod v4 `z.number().int().positive()` emits `maximum: 9007199254740991`
  // automatically, so CleanDuplexProtocol stays inside IEEE-754 Int53.
  const helloDef = baseContract.definitions.find(
    (d) => d.kind === "object" && d.name === "ClientHelloFrame",
  );
  assert(helloDef?.kind === "object");
  const ackedCountsField = helloDef.fields.find((f) =>
    f.name === "ackedCounts"
  );
  assert(ackedCountsField?.type.kind === "map");
  assertEquals(ackedCountsField.type.values.kind, "integer");

  // Inject raw JSON integer bounds that violate IEEE-754 Int53 (including exact
  // 2^53 + 1 and -(2^53 + 1) serialized without JS float rounding) across nested
  // object, array, tuple, and map definitions.
  const hazardous = cloneContract(baseContract);
  (hazardous.definitions as unknown[]).push({
    kind: "object",
    name: "HazardousIntegers",
    closed: true,
    fields: [
      {
        name: "unboundedU64",
        required: true,
        type: { kind: "integer", minimum: 0 },
      },
      {
        name: "unboundedI64",
        required: true,
        type: { kind: "integer" },
      },
      {
        name: "nestedHigh",
        required: true,
        type: {
          kind: "array",
          items: { kind: "integer", minimum: 0, maximum: "__EXACT_HIGH__" },
        },
      },
      {
        name: "nestedLow",
        required: true,
        type: {
          kind: "map",
          values: { kind: "integer", minimum: "__EXACT_LOW__", maximum: 0 },
        },
      },
    ],
  });
  const rawJson = JSON.stringify(hazardous)
    .replace('"__EXACT_HIGH__"', "9007199254740993")
    .replace('"__EXACT_LOW__"', "-9007199254740993");

  const { code, report } = await runOracleRaw(rawJson);

  assertEquals(code, 0);
  assertEquals(report.ok, true);
  assertEquals(report.errorCount, 0);
  assertEquals(report.warningCount, 4);
  assertEquals(
    report.findings.map((f) => ({
      severity: f.severity,
      category: f.category,
      location: f.location,
    })),
    [
      {
        severity: "warn",
        category: "int53_unbounded_u64",
        location: "definitions.HazardousIntegers.unboundedU64",
      },
      {
        severity: "warn",
        category: "int53_unbounded_i64",
        location: "definitions.HazardousIntegers.unboundedI64",
      },
      {
        severity: "warn",
        category: "int53_exceeds_max",
        location: "definitions.HazardousIntegers.nestedHigh[]",
      },
      {
        severity: "warn",
        category: "int53_below_min",
        location: "definitions.HazardousIntegers.nestedLow.*",
      },
    ],
  );
});

Deno.test("te-oracle: flags raw onOlderPeer=omit silent drift and misconfigured omit_if_default", async () => {
  const omitProto = defineDuplexProtocol({
    name: "UnsafeOmitProtocol",
    minVersion: 1,
    maxVersion: 2,
    clientToServer: {
      hello: {
        schema: z.strictObject({
          type: z.literal("hello"),
          protocolVersion: z.number().int().positive().lt(1000),
          peerId: z.string().min(1),
          dryRun: z.boolean().default(false),
        }),
        fields: {
          dryRun: { sinceVersion: 2, onOlderPeer: "omit" },
        },
      },
    },
    serverToClient: {
      welcome: {
        schema: z.strictObject({
          type: z.literal("welcome"),
          serverProtocolVersion: z.number().int().positive().lt(1000),
          peerId: z.string().min(1),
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
    operations: {},
  });

  const omitContract = await generateDuplexContract(omitProto);
  const omitRes = await runOracle(omitContract);
  assertEquals(omitRes.code, 0);
  assertEquals(
    omitRes.report.findings.map((f) => ({
      severity: f.severity,
      category: f.category,
      location: f.location,
    })),
    [{
      severity: "warn",
      category: "unsafe_omit_silent_drift",
      location: "clientToServer.hello.dryRun",
    }],
  );

  // Mutate a clean contract to test all three hard rolling-upgrade errors.
  const baseContract = await generateDuplexContract(CleanDuplexProtocol);

  const missingDefault = cloneContract(baseContract);
  const helloFields1 =
    ((missingDefault.clientToServer as Record<string, Record<string, unknown>>)
      .hello!.fields) as Record<string, unknown>[];
  const dryRun1 = helloFields1.find((f) => f.name === "dryRun")!;
  dryRun1.hasDefault = false;
  const missingDefRes = await runOracle(missingDefault);
  assertEquals(missingDefRes.code, 1);
  assertEquals(missingDefRes.report.ok, false);
  assert(
    missingDefRes.report.findings.some((f) =>
      f.severity === "error" &&
      f.category === "omit_if_default_missing_default" &&
      f.location === "clientToServer.hello.dryRun"
    ),
  );

  const omitIfDefaultRequired = cloneContract(baseContract);
  const helloFields2 = ((omitIfDefaultRequired.clientToServer as Record<
    string,
    Record<string, unknown>
  >).hello!.fields) as Record<string, unknown>[];
  const dryRun2 = helloFields2.find((f) => f.name === "dryRun")!;
  dryRun2.requiredOnWire = true;
  const reqOidRes = await runOracle(omitIfDefaultRequired);
  assertEquals(reqOidRes.code, 1);
  assert(
    reqOidRes.report.findings.some((f) =>
      f.severity === "error" &&
      f.category === "unsafe_omit_if_default_required" &&
      f.location === "clientToServer.hello.dryRun"
    ),
  );

  const omitRequired = cloneContract(omitContract);
  const helloFields3 =
    ((omitRequired.clientToServer as Record<string, Record<string, unknown>>)
      .hello!.fields) as Record<string, unknown>[];
  const dryRun3 = helloFields3.find((f) => f.name === "dryRun")!;
  dryRun3.requiredOnWire = true;
  const reqOmitRes = await runOracle(omitRequired);
  assertEquals(reqOmitRes.code, 1);
  assert(
    reqOmitRes.report.findings.some((f) =>
      f.severity === "error" &&
      f.category === "unsafe_omit_required" &&
      f.location === "clientToServer.hello.dryRun"
    ),
  );
});

Deno.test("te-oracle: rejects uninhabited struct/tuple cycles, warns boxed indirection on inhabited cycles, and accepts heap-indirected recursion", async () => {
  const baseContract = await generateDuplexContract(CleanDuplexProtocol);

  const structCycle = cloneContract(baseContract);
  (structCycle.definitions as unknown[]).push({
    kind: "object",
    name: "BadNode",
    closed: true,
    fields: [{
      name: "next",
      required: true,
      type: { kind: "ref", name: "BadNode" },
    }],
  });
  const structRes = await runOracle(structCycle);
  assertEquals(structRes.code, 1);
  assert(
    structRes.report.findings.some((f) =>
      f.severity === "error" && f.category === "uninhabited_cycle"
    ),
  );

  const tupleCycle = cloneContract(baseContract);
  (tupleCycle.definitions as unknown[]).push({
    kind: "object",
    name: "TupleCycleNode",
    closed: true,
    fields: [{
      name: "pair",
      required: true,
      type: {
        kind: "tuple",
        items: [
          { kind: "ref", name: "TupleCycleNode" },
          { kind: "integer", minimum: 0, maximum: MAX_SAFE_INT53 },
        ],
      },
    }],
  });
  const tupleRes = await runOracle(tupleCycle);
  assertEquals(tupleRes.code, 1);
  assert(
    tupleRes.report.findings.some((f) =>
      f.severity === "error" && f.category === "uninhabited_cycle"
    ),
  );

  // Finite inhabited optional cycle passes (`ok: true`) with advisory `boxed_indirection_required`.
  const inhabitedCycle = cloneContract(baseContract);
  (inhabitedCycle.definitions as unknown[]).push({
    kind: "object",
    name: "LinkedNode",
    closed: true,
    fields: [{
      name: "next",
      required: false,
      type: { kind: "ref", name: "LinkedNode" },
    }],
  });
  const inhabitedRes = await runOracle(inhabitedCycle);
  assertEquals(inhabitedRes.code, 0);
  assertEquals(inhabitedRes.report.errorCount, 0);
  assert(
    inhabitedRes.report.findings.some((f) =>
      f.severity === "warn" && f.category === "boxed_indirection_required"
    ),
  );

  const heapIndirected = cloneContract(baseContract);
  (heapIndirected.definitions as unknown[]).push({
    kind: "object",
    name: "TreeNode",
    closed: true,
    fields: [{
      name: "children",
      required: true,
      type: { kind: "array", items: { kind: "ref", name: "TreeNode" } },
    }],
  });
  const heapRes = await runOracle(heapIndirected);
  assertEquals(heapRes.code, 0);
  assertEquals(heapRes.report.errorCount, 0);
});

Deno.test("te-oracle: enforces two-sided compiledEval on goldenValid (including decimal-vs-string) and goldenInvalid", async () => {
  const baseContract = await generateDuplexContract(CleanDuplexProtocol);

  // Injecting a JSON decimal (1.5) into a string field must be rejected, proving
  // non-integer JSON numbers are never coerced into WireVal.str.
  const decimalAsString = cloneContract(baseContract);
  const hello1 =
    (decimalAsString.clientToServer as Record<string, Record<string, unknown>>)
      .hello!;
  const valid0 = (hello1.goldenValid as Record<string, unknown>[])[0]!;
  valid0.peerId = 1.5;
  const badValidRes = await runOracle(decimalAsString);
  assertEquals(badValidRes.code, 1);
  assert(
    badValidRes.report.findings.some((f) =>
      f.severity === "error" &&
      f.category === "golden_valid_rejected" &&
      f.location === "clientToServer.hello.goldenValid[0]"
    ),
  );

  // Replacing a WireCore-enforced goldenInvalid frame with a valid frame must fail.
  const badInvalid = cloneContract(baseContract);
  const hello2 =
    (badInvalid.clientToServer as Record<string, Record<string, unknown>>)
      .hello!;
  const validFrame = structuredClone(
    (hello2.goldenValid as Record<string, unknown>[])[0]!,
  );
  const missingPeerId = (hello2.goldenInvalid as Record<string, unknown>[])
    .find((entry) => entry.name === "missing_peerId")!;
  missingPeerId.frame = validFrame;
  const badInvalidRes = await runOracle(badInvalid);
  assertEquals(badInvalidRes.code, 1);
  assert(
    badInvalidRes.report.findings.some((f) =>
      f.severity === "error" &&
      f.category === "golden_invalid_accepted" &&
      f.location === "clientToServer.hello.goldenInvalid.missing_peerId"
    ),
  );
});

Deno.test("te-oracle: fails loudly on invalid contract envelopes and malformed JSON", async () => {
  const emptyRes = await runOracle({});
  assertEquals(emptyRes.code, 1);
  assertEquals(emptyRes.report.ok, false);
  assertEquals(emptyRes.report.findings.length, 1);
  assertEquals(
    emptyRes.report.findings[0]?.category,
    "invalid_contract_envelope",
  );

  const parseRes = await runOracleRaw("{not json");
  assertEquals(parseRes.code, 2);
  assertEquals(parseRes.report.ok, false);
  assertEquals(parseRes.report.findings[0]?.category, "json_parse_error");
});

Deno.test("te-oracle: emitted KernelIR compiler-regression TypeScript matches Lean eval-kernel compiler-regression", async () => {
  const regressionPath = Deno.env.get("TE_REGRESSION_TS");
  if (!regressionPath) {
    throw new Error("TE_REGRESSION_TS is not set; run ./scripts/test-formal");
  }
  const mod = await import(`file://${regressionPath}`) as {
    readonly run_regression: (
      inp: Record<string, unknown>,
    ) => Record<string, unknown>;
    readonly fold_edges: (inp: Record<string, unknown>) => number;
    readonly fold_guard_edges: (inp: Record<string, unknown>) => number;
  };

  const cases: readonly Record<string, unknown>[] = [
    {
      a: 3,
      b: 3,
      flag: true,
      opt_int: null,
      opt_bool: true,
      opt_str: null,
      opt_items: [{ tag: "low", val: 1 }, { tag: "hi", val: 9 }],
      items: [{ tag: "drop", val: 2 }, { tag: "keep", val: 8 }, {
        tag: "drop",
        val: 9,
      }],
      tags: ["a", "b"],
      first: { tag: "f", val: 42 },
      second: { tag: "s", val: 7 },
    },
    {
      a: -9_007_199_254_740_991,
      b: 2,
      flag: false,
      opt_int: 17,
      opt_bool: null,
      opt_str: "b",
      opt_items: null,
      items: [],
      tags: ["x", "b"],
      first: { tag: "f", val: 1 },
      second: { tag: "s", val: 99 },
    },
  ];

  const edgeCases: readonly Record<string, unknown>[] = [
    { xs: [-2, 0, 3, 6, 12], opt: null, flag: false },
    { xs: [-2, 0, 3, 6, 12], opt: 5, flag: true },
    { xs: [], opt: null, flag: true },
  ];

  const payload = [
    ...cases.map((input) => JSON.stringify({ fn: "run_regression", input })),
    ...edgeCases.map((input) => JSON.stringify({ fn: "fold_edges", input })),
    ...edgeCases.map((input) =>
      JSON.stringify({ fn: "fold_guard_edges", input })
    ),
  ].join("\n") + "\n";

  const child = new Deno.Command(oraclePath!, {
    args: ["eval-kernel", "compiler-regression"],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(encoder.encode(payload));
  await writer.close();

  const { code, stdout, stderr } = await child.output();
  assertEquals(
    code,
    0,
    `eval-kernel compiler-regression failed: ${decoder.decode(stderr)}`,
  );
  const lines = decoder.decode(stdout).trim().split("\n");
  assertEquals(lines.length, cases.length + edgeCases.length * 2);

  for (let i = 0; i < cases.length; i++) {
    const oracleResp = JSON.parse(lines[i]!) as {
      readonly ok: boolean;
      readonly output?: Record<string, unknown>;
      readonly error?: string;
    };
    assert(oracleResp.ok, `oracle error on case ${i}: ${oracleResp.error}`);
    assertEquals(mod.run_regression(cases[i]!), oracleResp.output);
  }
  for (let i = 0; i < edgeCases.length; i++) {
    const oracleResp = JSON.parse(lines[cases.length + i]!) as {
      readonly ok: boolean;
      readonly output?: number;
      readonly error?: string;
    };
    assert(oracleResp.ok, `oracle error on edge ${i}: ${oracleResp.error}`);
    assertEquals(mod.fold_edges(edgeCases[i]!), oracleResp.output);
  }
  for (let i = 0; i < edgeCases.length; i++) {
    const oracleResp = JSON.parse(
      lines[cases.length + edgeCases.length + i]!,
    ) as {
      readonly ok: boolean;
      readonly output?: number;
      readonly error?: string;
    };
    assert(
      oracleResp.ok,
      `oracle error on guard edge ${i}: ${oracleResp.error}`,
    );
    assertEquals(mod.fold_guard_edges(edgeCases[i]!), oracleResp.output);
  }
});

Deno.test("te-oracle audit-contract: live generateContract() passes nested + conformance fixtures (advising Box<T> on Link/Expr)", async () => {
  const nested: Contract = await generateContract({
    routesDirs: ["e2e_tests/fixtures/nested/routes/api"],
  });
  const nestedRes = await runContractOracle(nested);
  assertEquals(nestedRes.code, 0);
  assertEquals(nestedRes.report, {
    ok: true,
    errorCount: 0,
    warningCount: 0,
    findings: [],
  });

  // On the conformance fixture, `treesCreate` uses heap-indirected `children: Tree[]`
  // (0 findings), while `oddCreate` uses inhabited direct-containment recursive
  // `Link` (`next?: Link`) and `Expr` (`lit | add`), which PASS (`ok: true`) with
  // advisory `boxed_indirection_required` warnings for Rust/Zig targets.
  const conformance: Contract = await generateContract({
    routesDirs: ["e2e_tests/fixtures/conformance/routes/api"],
  });
  assert(
    conformance.operations.some((o) => o.operationId === "treesCreate"),
    "expected recursive treesCreate operation in conformance contract",
  );
  const confRes = await runContractOracle(conformance);
  assertEquals(confRes.code, 0);
  assertEquals(confRes.report.ok, true);
  assertEquals(confRes.report.errorCount, 0);
  assertEquals(confRes.report.warningCount, 2);
  assertEquals(
    confRes.report.findings.map((f) => ({
      severity: f.severity,
      category: f.category,
      location: f.location,
    })),
    [
      {
        severity: "warn",
        category: "boxed_indirection_required",
        location: "oddCreate.body",
      },
      {
        severity: "warn",
        category: "boxed_indirection_required",
        location: "oddCreate.response",
      },
    ],
  );
});

Deno.test("te-oracle audit-contract: catches uninhabited cycles, unresolved $ref, Int53 u64/i64 hazards, duplicates, and invalid envelopes", async () => {
  const base = await generateContract({
    routesDirs: ["e2e_tests/fixtures/nested/routes/api"],
  });

  // 1. Uninhabited direct root cycle (`next: { "$ref": "#" }`, required)
  const directCycle = structuredClone(base) as unknown as {
    version: number;
    operations: Record<string, unknown>[];
  };
  directCycle.operations.push({
    operationId: "directCycleOp",
    method: "POST",
    path: "/api/direct-cycle",
    pathParams: [],
    body: {
      type: "object",
      properties: {
        next: { $ref: "#" },
      },
      required: ["next"],
    },
  });
  const directRes = await runContractOracle(directCycle);
  assertEquals(directRes.code, 1);
  assert(
    directRes.report.findings.some((f) =>
      f.severity === "error" &&
      f.category === "uninhabited_cycle" &&
      f.location === "directCycleOp.body"
    ),
  );

  // 2. Uninhabited tuple + mutual $defs cycle + unresolved $ref
  const tupleAndMutualCycle = structuredClone(base) as unknown as {
    version: number;
    operations: Record<string, unknown>[];
  };
  tupleAndMutualCycle.operations.push({
    operationId: "tupleCycleOp",
    method: "POST",
    path: "/api/tuple-cycle",
    pathParams: [],
    response: {
      type: "object",
      properties: {
        pair: {
          prefixItems: [
            { $ref: "#/$defs/NodeA" },
            { type: "integer", minimum: 0, maximum: MAX_SAFE_INT53 },
          ],
        },
        dangling: { $ref: "#/$defs/MissingDef" },
      },
      required: ["pair"],
      $defs: {
        NodeA: {
          type: "object",
          properties: { b: { $ref: "#/$defs/NodeB" } },
          required: ["b"],
        },
        NodeB: {
          type: "object",
          properties: { a: { $ref: "#/$defs/NodeA" } },
          required: ["a"],
        },
      },
    },
  });
  const tupleRes = await runContractOracle(tupleAndMutualCycle);
  assertEquals(tupleRes.code, 1);
  assert(
    tupleRes.report.findings.some((f) =>
      f.severity === "error" &&
      f.category === "uninhabited_cycle" &&
      f.location === "tupleCycleOp.response"
    ),
  );
  assert(
    tupleRes.report.findings.some((f) =>
      f.severity === "error" &&
      f.category === "unresolved_schema_ref" &&
      f.location === "tupleCycleOp.response.dangling"
    ),
  );

  // 3. Int53 / Rust u64 & i64 hazards across nested properties, prefixItems, and $defs (exact 2^53+1)
  const intHazards = structuredClone(base) as unknown as {
    version: number;
    operations: Record<string, unknown>[];
  };
  intHazards.operations.push({
    operationId: "intHazardOp",
    method: "POST",
    path: "/api/int-hazards",
    pathParams: [],
    body: {
      type: "object",
      properties: {
        u64Field: { type: "integer", minimum: 0 },
        unboundedSigned: { type: "integer" },
        halfSignedMin: { type: "integer", minimum: -10 },
        halfSignedMax: { type: "integer", maximum: 100 },
        pair: {
          prefixItems: [
            { type: "integer", minimum: 0, maximum: "__EXACT_HIGH__" },
            {
              type: ["integer", "null"],
              minimum: "__EXACT_LOW__",
              maximum: 0,
            },
          ],
        },
      },
      $defs: {
        NestedDef: {
          type: "object",
          properties: {
            unbounded: { type: "integer", exclusiveMinimum: 0 },
          },
        },
      },
    },
  });
  const rawIntJson = JSON.stringify(intHazards)
    .replace('"__EXACT_HIGH__"', "9007199254740993")
    .replace('"__EXACT_LOW__"', "-9007199254740993");
  const intRes = await runContractOracleRaw(rawIntJson);
  assertEquals(intRes.code, 0);
  assertEquals(intRes.report.ok, true);
  assertEquals(intRes.report.errorCount, 0);
  assertEquals(intRes.report.warningCount, 7);
  assertEquals(
    intRes.report.findings.map((f) => ({
      severity: f.severity,
      category: f.category,
      location: f.location,
    })),
    [
      {
        severity: "warn",
        category: "int53_unbounded_i64",
        location: "intHazardOp.body.halfSignedMax",
      },
      {
        severity: "warn",
        category: "int53_unbounded_i64",
        location: "intHazardOp.body.halfSignedMin",
      },
      {
        severity: "warn",
        category: "int53_exceeds_max",
        location: "intHazardOp.body.pair[0]",
      },
      {
        severity: "warn",
        category: "int53_below_min",
        location: "intHazardOp.body.pair[1]",
      },
      {
        severity: "warn",
        category: "int53_unbounded_u64",
        location: "intHazardOp.body.u64Field",
      },
      {
        severity: "warn",
        category: "int53_unbounded_i64",
        location: "intHazardOp.body.unboundedSigned",
      },
      {
        severity: "warn",
        category: "int53_unbounded_u64",
        location: "intHazardOp.body.$defs.NestedDef.unbounded",
      },
    ],
  );

  // 4. Duplicate operationId & duplicate route
  const dupOps = structuredClone(base) as unknown as {
    version: number;
    operations: Record<string, unknown>[];
  };
  dupOps.operations.push(structuredClone(dupOps.operations[0]!));
  const dupRes = await runContractOracle(dupOps);
  assertEquals(dupRes.code, 1);
  assert(
    dupRes.report.findings.some((f) => f.category === "duplicate_operation_id"),
  );
  assert(
    dupRes.report.findings.some((f) => f.category === "duplicate_route"),
  );

  // 5. Rejects invalid envelopes and misrouted DuplexContracts
  const duplexContract = await generateDuplexContract(CleanDuplexProtocol);
  const misroutedRes = await runContractOracle(duplexContract);
  assertEquals(misroutedRes.code, 1);
  assertEquals(
    misroutedRes.report.findings[0]?.category,
    "invalid_contract_envelope",
  );
  const emptyRes = await runContractOracle({});
  assertEquals(emptyRes.code, 1);
  assertEquals(
    emptyRes.report.findings[0]?.category,
    "invalid_contract_envelope",
  );

  // 6. Adversarial JSON Schema 2020-12 edge cases:
  //    - combined `properties` + `oneOf` cycle,
  //    - `$ref` with sibling `properties` cycle,
  //    - `$defs["#"]` collision with root `#`,
  //    - non-local / deep-pointer `$ref`,
  //    - co-occurring `minimum: -10, exclusiveMinimum: 0`, fractional `exclusiveMinimum: -0.5`,
  //      `0.0`, and typeless `const`,
  //    - non-object `errors` map, invalid HTTP method, colliding routes, and `pathParams` mismatch.
  const adversarial = structuredClone(base) as unknown as {
    version: number;
    operations: Record<string, unknown>[];
  };
  adversarial.operations.push(
    {
      operationId: "combinedCycleOp",
      method: "POST",
      path: "/api/combined-cycle",
      pathParams: [],
      body: {
        type: "object",
        properties: { self: { $ref: "#" } },
        required: ["self"],
        oneOf: [{ required: ["self"] }],
      },
      response: {
        $ref: "#/$defs/Base",
        properties: { loop: { $ref: "#" } },
        $defs: {
          Base: { type: "object", properties: { ok: { type: "boolean" } } },
        },
      },
    },
    {
      operationId: "defsHashCollisionOp",
      method: "POST",
      path: "/api/defs-hash",
      pathParams: [],
      body: {
        type: "object",
        properties: { x: { type: "string" } },
        $defs: {
          "#": {
            type: "object",
            properties: { self: { $ref: "#/$defs/#" } },
            required: ["self"],
          },
        },
      },
    },
    {
      operationId: "collidingRouteA",
      method: "GET",
      path: "/api/users/{id}",
      pathParams: [{ name: "id", catchAll: false }],
    },
    {
      operationId: "collidingRouteB",
      method: "GET",
      path: "/api/users/{userId}",
      pathParams: [{ name: "userId", catchAll: false }],
    },
    {
      operationId: "badRefsAndBoundsOp",
      method: "get",
      path: "/api/items/{id}",
      pathParams: [],
      errors: "not-an-object",
      body: {
        type: "object",
        properties: {
          external: { $ref: "https://example.com/user.json" },
          deepPtr: { $ref: "#/$defs/User/properties/id" },
          combinedMin: { type: "integer", minimum: -10, exclusiveMinimum: 0 },
          fracMin: { type: "integer", exclusiveMinimum: -0.5 },
          zeroFloat: { type: "integer", minimum: "__ZERO_FLOAT__" },
          bigConst: { const: "__EXACT_HIGH__" },
        },
      },
    },
  );
  const rawAdvJson = JSON.stringify(adversarial)
    .replace('"__ZERO_FLOAT__"', "0.0")
    .replace('"__EXACT_HIGH__"', "9007199254740993");
  const advRes = await runContractOracleRaw(rawAdvJson);
  assertEquals(advRes.code, 1);
  const advCats = new Set(
    advRes.report.findings.map((f) => `${f.category}@${f.location}`),
  );
  for (
    const expected of [
      "uninhabited_cycle@combinedCycleOp.body",
      "boxed_indirection_required@combinedCycleOp.response",
      "uninhabited_cycle@defsHashCollisionOp.body",
      "unsupported_or_invalid_schema_ref@badRefsAndBoundsOp.body.external",
      "unsupported_or_invalid_schema_ref@badRefsAndBoundsOp.body.deepPtr",
      "int53_unbounded_u64@badRefsAndBoundsOp.body.combinedMin",
      "int53_unbounded_u64@badRefsAndBoundsOp.body.fracMin",
      "int53_unbounded_u64@badRefsAndBoundsOp.body.zeroFloat",
      "int53_exceeds_max@badRefsAndBoundsOp.body.bigConst.const",
      "invalid_http_method@badRefsAndBoundsOp",
      "path_params_mismatch@badRefsAndBoundsOp",
      "invalid_schema_map@badRefsAndBoundsOp.errors",
      "duplicate_route@collidingRouteB",
    ]
  ) {
    assert(
      advCats.has(expected),
      `expected finding ${expected} in ${JSON.stringify([...advCats])}`,
    );
  }
});
