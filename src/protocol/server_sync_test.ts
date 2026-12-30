import { assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  createSyncServerProtocolEngine,
  defineFact,
  ProtocolConflictError,
  type ProtocolRecord,
  serverProtocol,
  StepNotAvailableError,
  StepRefusedError,
  type SyncServerProtocolStore,
} from "./server.ts";

type ExecPhase = "queued" | "running" | "waiting_approval" | "completed";
interface ExecBasis {
  readonly sessionEpoch: number;
  readonly runEpoch: number;
}

const MiniExecProtocol = serverProtocol<ExecPhase, ExecBasis>()({
  name: "MiniExecProtocol",
  basisId: (b: ExecBasis) => `${b.sessionEpoch}:${b.runEpoch}`,
  facts: {
    workerBound: defineFact(z.object({ workerId: z.string() }), {
      boundToBasis: true,
    }),
  },
}).transitions((t) => ({
  enqueue: t.create({
    name: "enqueue",
    request: z.object({ sessionId: z.string() }),
    response: z.object({ epoch: z.number() }),
    create({ input, mintProof }) {
      const basis: ExecBasis = { sessionEpoch: 1, runEpoch: 1 };
      const proof = mintProof(basis);
      assertEquals(proof.step, "enqueue");
      assertEquals(input.sessionId.length > 0, true);
      return {
        phase: "queued",
        basis,
        response: { epoch: 1 },
      };
    },
  }),
  bindWorker: t.step({
    name: "bindWorker",
    allowedPhases: ["queued"],
    request: z.object({
      workerId: z.string(),
      simulateCrashAfterSql: z.boolean().default(false),
    }),
    response: z.object({ bound: z.boolean() }),
    apply({ input, proof, live }) {
      onBindProofHook?.(proof, input.workerId, input.simulateCrashAfterSql);
      return {
        nextPhase: "running",
        nextBasis: live.basis,
        setFacts: { workerBound: { workerId: input.workerId } },
        response: { bound: true },
      };
    },
  }),
  complete: t.step({
    name: "complete",
    allowedPhases: ["running"],
    requires: ["workerBound"] as const,
    request: z.object({ failGuard: z.boolean().default(false) }),
    response: z.object({ workerId: z.string(), nextEpoch: z.number() }),
    when({ input }) {
      return input.failGuard ? "guard_blocked" : null;
    },
    apply({ live, proof }) {
      assertEquals(proof.verifiedFactSet.workerBound, true);
      return {
        nextPhase: "completed",
        nextBasis: {
          sessionEpoch: live.basis.sessionEpoch + 1,
          runEpoch: live.basis.runEpoch + 1,
        },
        response: {
          workerId: live.activeFacts.workerBound.workerId,
          nextEpoch: live.basis.sessionEpoch + 1,
        },
      };
    },
  }),
}));

let onBindProofHook:
  | ((proof: unknown, workerId: string, crash: boolean) => void)
  | null = null;

Deno.test("executeSync: runs synchronously in a single SQLite BEGIN IMMEDIATE transaction and rolls back atomically on error", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE protocol_state (
      key TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      worker_id TEXT
    );
  `);
  db.prepare(
    `INSERT INTO sessions (id, status, worker_id) VALUES ('s_1', 'idle', NULL)`,
  ).run();

  const store: SyncServerProtocolStore<
    string,
    ExecPhase,
    ExecBasis,
    { workerBound: { workerId: string } }
  > = {
    transactSync(key, fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare(`SELECT json FROM protocol_state WHERE key = ?`)
          .get(key) as
            | { json: string }
            | undefined;
        const current = row
          ? (JSON.parse(row.json) as ProtocolRecord<
            ExecPhase,
            ExecBasis,
            { workerBound: { workerId: string } }
          >)
          : null;
        const { record, result } = fn(current);
        if (record === null) {
          db.prepare(`DELETE FROM protocol_state WHERE key = ?`).run(key);
        } else {
          db.prepare(
            `INSERT INTO protocol_state (key, json) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET json = excluded.json`,
          ).run(key, JSON.stringify(record));
        }
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };

  const engine = createSyncServerProtocolEngine(MiniExecProtocol, store);

  onBindProofHook = (proof, workerId, crash) => {
    engine.verifyProof("bindWorker", proof as never);
    db.prepare(
      `UPDATE sessions SET status = 'running', worker_id = ? WHERE id = 's_1'`,
    ).run(
      workerId,
    );
    if (crash) {
      throw new Error("Simulated mid-transaction failure after sessions write");
    }
  };

  try {
    // 1. Synchronous create
    const enq = engine.executeSync("enqueue", "s_1", { sessionId: "s_1" });
    assertEquals(enq, { epoch: 1 });

    // 2. Duplicate create conflicts synchronously
    assertThrows(
      () => engine.executeSync("enqueue", "s_1", { sessionId: "s_1" }),
      ProtocolConflictError,
    );

    // 3. Mid-apply crash rolls back BOTH `sessions` AND `protocol_state`!
    assertThrows(
      () =>
        engine.executeSync("bindWorker", "s_1", {
          workerId: "w_bad",
          simulateCrashAfterSql: true,
        }),
      Error,
      "Simulated mid-transaction failure",
    );
    const afterCrashSession = db.prepare(
      `SELECT status, worker_id FROM sessions WHERE id = 's_1'`,
    )
      .get() as { status: string; worker_id: string | null };
    assertEquals(afterCrashSession.status, "idle");
    assertEquals(afterCrashSession.worker_id, null);

    // 4. Successful bindWorker commits both tables atomically
    const bound = engine.executeSync("bindWorker", "s_1", { workerId: "w_1" });
    assertEquals(bound, { bound: true });
    const afterBindSession = db.prepare(
      `SELECT status, worker_id FROM sessions WHERE id = 's_1'`,
    )
      .get() as { status: string; worker_id: string | null };
    assertEquals(afterBindSession.status, "running");
    assertEquals(afterBindSession.worker_id, "w_1");

    // 5. Guard refusal throws StepRefusedError without mutating state
    assertThrows(
      () => engine.executeSync("complete", "s_1", { failGuard: true }),
      StepRefusedError,
    );

    // 6. Complete verifies required fact and advances basis
    const done = engine.executeSync("complete", "s_1", {});
    assertEquals(done, { workerId: "w_1", nextEpoch: 2 });
  } finally {
    onBindProofHook = null;
    db.close();
  }
});

Deno.test("executeSync (BasisEngineFixed parity): ABA A->B->A, SQLite basisEpoch persistence, revokeFacts on absent fact, and InvalidResponseError atomicity", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE protocol_state (
      key TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
  `);

  type SyncPhase = "open" | "closed";
  interface SyncBasis {
    readonly rev: string;
  }
  interface SyncFacts {
    readonly checks: { readonly passed: true };
    readonly approved: { readonly by: string };
  }

  const proto = serverProtocol<SyncPhase, SyncBasis>()({
    name: "SyncBasisFixed",
    basisId: (b) => b.rev,
    facts: {
      checks: defineFact(z.object({ passed: z.literal(true) })),
      approved: defineFact(z.object({ by: z.string() })),
    },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({
        rev: z.string(),
        withChecks: z.boolean().default(true),
      }),
      response: z.object({ ok: z.literal(true) }),
      create: ({ input }) => ({
        phase: "open",
        basis: { rev: input.rev },
        facts: input.withChecks
          ? { checks: { passed: true }, approved: { by: "alice" } }
          : { approved: { by: "alice" } },
        response: { ok: true },
      }),
    }),
    move: t.step({
      name: "move",
      allowedPhases: ["open"],
      request: z.object({ rev: z.string() }),
      response: z.object({ ok: z.literal(true) }),
      apply: ({ input }) => ({
        nextBasis: { rev: input.rev },
        response: { ok: true },
      }),
    }),
    revokeChecks: t.step({
      name: "revokeChecks",
      allowedPhases: ["open"],
      request: z.object({}),
      response: z.object({ ok: z.literal(true) }),
      apply: () => ({
        revokeFacts: ["checks"],
        response: { ok: true },
      }),
    }),
    commit: t.step({
      name: "commit",
      allowedPhases: ["open"],
      requires: ["checks"],
      request: z.object({}),
      response: z.object({ ok: z.literal(true) }),
      apply: () => ({
        nextPhase: "closed",
        response: { ok: true },
      }),
    }),
    badResponse: t.step({
      name: "badResponse",
      allowedPhases: ["open"],
      request: z.object({}),
      response: z.object({ ok: z.literal(true) }),
      apply: () => ({
        nextPhase: "closed",
        response: { ok: false } as unknown as { readonly ok: true },
      }),
    }),
  }));

  const store: SyncServerProtocolStore<
    string,
    SyncPhase,
    SyncBasis,
    SyncFacts
  > = {
    transactSync(key, fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare(
          "SELECT record_json FROM protocol_state WHERE key = ?",
        ).get(key) as { record_json: string } | undefined;
        const cur = row
          ? (JSON.parse(row.record_json) as ProtocolRecord<
            SyncPhase,
            SyncBasis,
            SyncFacts
          >)
          : null;
        const { record, result } = fn(cur);
        if (record === null) {
          db.prepare("DELETE FROM protocol_state WHERE key = ?").run(key);
        } else {
          db.prepare(
            "INSERT INTO protocol_state(key, record_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET record_json = excluded.record_json",
          ).run(key, JSON.stringify(record));
        }
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };

  const readRecord = (key: string) => {
    const row = db.prepare(
      "SELECT record_json FROM protocol_state WHERE key = ?",
    ).get(key) as { record_json: string };
    return JSON.parse(row.record_json) as ProtocolRecord<
      SyncPhase,
      SyncBasis,
      SyncFacts
    >;
  };

  const engine = createSyncServerProtocolEngine(proto, store);
  try {
    // 1. ABA A -> B -> A must NOT resurrect `checks` persisted in SQLite,
    //    while preserving the stale stamp in storedFacts with structured staleness!
    engine.executeSync("open", "k1", { rev: "sha-A" });
    assertEquals(readRecord("k1").basisEpoch, 1);
    engine.executeSync("move", "k1", { rev: "sha-B" });
    assertEquals(readRecord("k1").basisEpoch, 2);
    assertEquals(readRecord("k1").facts.checks?.basisId, "sha-A");
    assertEquals(readRecord("k1").facts.checks?.basisEpoch, 1);
    assertEquals(engine.activeFactsOf(readRecord("k1")).checks, undefined);
    engine.executeSync("move", "k1", { rev: "sha-A" });
    assertEquals(readRecord("k1").basisEpoch, 3);
    assertEquals(engine.activeFactsOf(readRecord("k1")).checks, undefined);
    const abaErr = assertThrows(
      () => engine.executeSync("commit", "k1", {}),
      StepNotAvailableError,
    );
    assertEquals(abaErr.reason, "stale");
    assertEquals(abaErr.staleBasisId, "sha-A");

    // 2. Revoking an ABSENT bound fact (`checks`) still bumps `basisEpoch` (1 -> 2)
    //    and migrates surviving active bound facts (`approved`) to epoch 2!
    engine.executeSync("open", "k2", { rev: "sha-X", withChecks: false });
    assertEquals(readRecord("k2").basisEpoch, 1);
    engine.executeSync("revokeChecks", "k2", {});
    const afterRevoke = readRecord("k2");
    assertEquals(afterRevoke.basisEpoch, 2);
    assertEquals(afterRevoke.facts.approved?.basisEpoch, 2);
    assertEquals(engine.activeFactsOf(afterRevoke).approved, { by: "alice" });

    // 3. Invalid response rolls back SQLite transaction atomically!
    assertThrows(() => engine.executeSync("badResponse", "k2", {}));
    assertEquals(readRecord("k2").phase, "open");
  } finally {
    db.close();
  }
});

Deno.test("executeSync & abandonSync (ContractCore.Protocol): SQLite idempotency replay, conflict, obligations, and abandon", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE protocol_state (
      key TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
  `);

  type SyncPhase = "open" | "closed" | "abandoned";
  interface SyncBasis {
    readonly rev: string;
  }
  interface SyncFacts {
    readonly ready: { readonly ok: true };
  }

  let createCalls = 0;
  let closeCalls = 0;

  const proto = serverProtocol<SyncPhase, SyncBasis>()({
    name: "SyncIdemAbandon",
    basisId: (b) => b.rev,
    facts: { ready: defineFact(z.object({ ok: z.literal(true) })) },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({ rev: z.string() }),
      response: z.object({ rev: z.string(), call: z.number() }),
      create: ({ input }) => ({
        phase: "open",
        basis: { rev: input.rev },
        initialOpenObls: ["lock-a", "lock-b"],
        response: { rev: input.rev, call: ++createCalls },
      }),
    }),
    close: t.step({
      name: "close",
      allowedPhases: ["open"],
      request: z.object({}),
      response: z.object({ closed: z.literal(true), call: z.number() }),
      apply: () => ({
        nextPhase: "closed",
        consumeObls: ["lock-a"],
        response: { closed: true, call: ++closeCalls },
      }),
    }),
  }));

  const store: SyncServerProtocolStore<
    string,
    SyncPhase,
    SyncBasis,
    SyncFacts
  > = {
    transactSync(key, fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare(
          "SELECT record_json FROM protocol_state WHERE key = ?",
        ).get(key) as { record_json: string } | undefined;
        const current = row
          ? (JSON.parse(row.record_json) as ProtocolRecord<
            SyncPhase,
            SyncBasis,
            SyncFacts
          >)
          : null;
        const { record, result } = fn(current);
        if (record === null) {
          db.prepare("DELETE FROM protocol_state WHERE key = ?").run(key);
        } else {
          db.prepare(
            `INSERT INTO protocol_state (key, record_json) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET record_json = excluded.record_json`,
          ).run(key, JSON.stringify(record));
        }
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };

  const readRecord = (key: string) => {
    const row = db.prepare(
      "SELECT record_json FROM protocol_state WHERE key = ?",
    ).get(key) as { record_json: string };
    return JSON.parse(row.record_json) as ProtocolRecord<
      SyncPhase,
      SyncBasis,
      SyncFacts
    >;
  };

  const engine = createSyncServerProtocolEngine(proto, store, {
    maxLedgerEntries: 4,
  });

  try {
    // 1. Synchronous create idempotent replay
    const r1 = engine.executeSync("open", "s1", { rev: "v1" }, {
      idempotencyKey: "k-sync-open",
    });
    assertEquals(r1, { rev: "v1", call: 1 });
    const r2 = engine.executeSync("open", "s1", { rev: "v2" }, {
      idempotencyKey: "k-sync-open",
    });
    assertEquals(r2, { rev: "v1", call: 1 });
    assertEquals(createCalls, 1);

    // 2. Cross-operation mismatch throws idempotency_conflict
    const conflict = assertThrows(
      () =>
        engine.executeSync("close", "s1", {}, {
          idempotencyKey: "k-sync-open",
        }),
      ProtocolConflictError,
    );
    assertEquals(conflict.reason, "idempotency_conflict");

    // 3. Synchronous step replay even after moving out of allowedPhases
    const c1 = engine.executeSync("close", "s1", {}, {
      idempotencyKey: "k-sync-close",
    });
    assertEquals(c1, { closed: true, call: 1 });
    assertEquals(readRecord("s1").openObls, ["lock-b"]);
    const c2 = engine.executeSync("close", "s1", {}, {
      idempotencyKey: "k-sync-close",
    });
    assertEquals(c2, { closed: true, call: 1 });
    assertEquals(closeCalls, 1);

    // 4. abandonSync drains remaining obligations in SQLite
    const ab = engine.abandonSync("s1", "abandoned");
    assertEquals(ab, { abandoned: true, dischargedObls: ["lock-b"] });
    assertEquals(readRecord("s1").phase, "abandoned");
    assertEquals(readRecord("s1").openObls, []);
    assertEquals(engine.abandonSync("missing", "abandoned"), {
      abandoned: false,
      dischargedObls: [],
    });
  } finally {
    db.close();
  }
});

Deno.test("executeSync hardening (I1 & I3): missing obligation rolls back SQLite and replay skips observeLiveBasisSync", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE protocol_state (
      key TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
  `);

  type SyncPhase = "open" | "closed" | "abandoned";
  interface SyncBasis {
    readonly rev: string;
  }
  interface SyncFacts {
    readonly ready: { readonly ok: true };
  }

  let observerCalls = 0;
  let observerThrows = false;
  let closeCalls = 0;

  const proto = serverProtocol<SyncPhase, SyncBasis>()({
    name: "SyncHardening",
    basisId: (b) => b.rev,
    facts: { ready: defineFact(z.object({ ok: z.literal(true) })) },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({ rev: z.string() }),
      response: z.object({ ok: z.literal(true) }),
      create: ({ input }) => ({
        phase: "open",
        basis: { rev: input.rev },
        initialOpenObls: ["tok-1"],
        response: { ok: true },
      }),
    }),
    spend: t.step({
      name: "spend",
      allowedPhases: ["open", "abandoned"],
      request: z.object({ tok: z.string() }),
      response: z.object({ spent: z.string() }),
      apply: ({ input }) => ({
        nextPhase: "closed",
        consumeObls: [input.tok],
        response: { spent: input.tok },
      }),
    }),
    close: t.step({
      name: "close",
      allowedPhases: ["open"],
      request: z.object({}),
      response: z.object({ call: z.number() }),
      apply: () => ({
        nextPhase: "closed",
        response: { call: ++closeCalls },
      }),
    }),
  }));

  const store: SyncServerProtocolStore<
    string,
    SyncPhase,
    SyncBasis,
    SyncFacts
  > = {
    observeLiveBasisSync(_key, current) {
      observerCalls++;
      if (observerThrows) throw new Error("deleted external resource");
      return current.basis;
    },
    transactSync(key, fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare(
          "SELECT record_json FROM protocol_state WHERE key = ?",
        ).get(key) as { record_json: string } | undefined;
        const current = row
          ? (JSON.parse(row.record_json) as ProtocolRecord<
            SyncPhase,
            SyncBasis,
            SyncFacts
          >)
          : null;
        const { record, result } = fn(current);
        if (record === null) {
          db.prepare("DELETE FROM protocol_state WHERE key = ?").run(key);
        } else {
          db.prepare(
            `INSERT INTO protocol_state (key, record_json) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET record_json = excluded.record_json`,
          ).run(key, JSON.stringify(record));
        }
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };

  const readRecord = (key: string) => {
    const row = db.prepare(
      "SELECT record_json FROM protocol_state WHERE key = ?",
    ).get(key) as { record_json: string };
    return JSON.parse(row.record_json) as ProtocolRecord<
      SyncPhase,
      SyncBasis,
      SyncFacts
    >;
  };

  const engine = createSyncServerProtocolEngine(proto, store);
  try {
    // I1: Missing obligation fails closed with missing_obligation and rolls back SQLite
    engine.executeSync("open", "h1", { rev: "r1" });
    const revBefore = readRecord("h1").revision;
    const missErr = assertThrows(
      () => engine.executeSync("spend", "h1", { tok: "absent" }),
      ProtocolConflictError,
    );
    assertEquals(missErr.reason, "missing_obligation");
    assertEquals(readRecord("h1").phase, "open");
    assertEquals(readRecord("h1").revision, revBefore);
    assertEquals(readRecord("h1").openObls, ["tok-1"]);

    // Post-abandonSync spend also fails closed with missing_obligation
    engine.abandonSync("h1", "abandoned");
    const abErr = assertThrows(
      () => engine.executeSync("spend", "h1", { tok: "tok-1" }),
      ProtocolConflictError,
    );
    assertEquals(abErr.reason, "missing_obligation");
    assertEquals(readRecord("h1").phase, "abandoned");

    // I3: Idempotent replay skips observeLiveBasisSync even after external deletion
    engine.executeSync("open", "h2", { rev: "r2" });
    const first = engine.executeSync("close", "h2", {}, {
      idempotencyKey: "k-h2-close",
    });
    assertEquals(first, { call: 1 });
    const callsBefore = observerCalls;
    observerThrows = true;
    const replay = engine.executeSync("close", "h2", {}, {
      idempotencyKey: "k-h2-close",
    });
    assertEquals(replay, { call: 1 });
    assertEquals(observerCalls, callsBefore);
    assertEquals(closeCalls, 1);
  } finally {
    db.close();
  }
});
