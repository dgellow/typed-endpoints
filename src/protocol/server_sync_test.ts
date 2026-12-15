import { assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  createSyncServerProtocolEngine,
  defineFact,
  ProtocolConflictError,
  type ProtocolRecord,
  serverProtocol,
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
