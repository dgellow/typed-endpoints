/**
 * 1,000-seed Differential Randomized Testing (Lean `te-oracle eval-kernel basis`
 * ↔ TypeScript `src/protocol/server/kernel_generated.ts`) and 1,000-seed
 * Deterministic Simulation Testing (DST) of the real `createServerProtocolEngine`
 * and `createSyncServerProtocolEngine` runtime shells.
 *
 * Run by `./scripts/test-formal`, which builds `te-oracle` and passes its path
 * in `TE_ORACLE`.
 */

import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  createServerProtocolEngine,
  createSyncServerProtocolEngine,
  defineFact,
  ProtocolConflictError,
  type ProtocolRecord,
  serverProtocol,
  type ServerProtocolStore,
  StepNotAvailableError,
  type SyncServerProtocolStore,
} from "../../src/protocol/server.ts";
import { generateBasisDrtVectors } from "./basis_drt_vectors.ts";

const oraclePath = Deno.env.get("TE_ORACLE");
if (!oraclePath) {
  throw new Error("TE_ORACLE is not set; run ./scripts/test-formal");
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// =============================================================================
// 1. 1,000-Seed Lean `KernelIR.Eval` ↔ TypeScript Differential Test
// =============================================================================

Deno.test("BasisKernel DRT: 1,000 seeded adversarial vectors match Lean te-oracle eval-kernel bit-for-bit", async () => {
  const vectors = generateBasisDrtVectors(1000);
  assertEquals(vectors.length, 1000);

  const child = new Deno.Command(oraclePath!, {
    args: ["eval-kernel", "basis"],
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
    `te-oracle eval-kernel exited with code ${code}: ${errText}`,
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
      `DRT mismatch on seed=${vec.seed} fn=${vec.fn}`,
    );
  }
});

// =============================================================================
// 2. 1,000-Seed Interleaved Concurrent & SQLite Sync DST on `server.ts`
// =============================================================================

type DstPhase = "draft" | "publishing" | "published" | "abandoned";
interface DstBasis {
  readonly rev: string;
  readonly patchId: string;
}
interface DstFacts {
  readonly checks: { readonly tag: string };
  readonly approval: { readonly by: string };
  readonly unboundNote: { readonly note: string };
}

function makeDstRng(seed: number) {
  let s = (seed ^ 0x9e3779b9) >>> 0;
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

const DST_REVS = ["sha-A", "sha-B", "sha-C"] as const;
const DST_PATCHES = ["p-same", "p-diff-1", "p-diff-2"] as const;

Deno.test("BasisKernel DST: 1,000 seeded interleaved concurrent + SQLite sync scenarios preserve all BasisEngineFixed and ContractCore invariants", async () => {
  for (let seed = 1; seed <= 1000; seed++) {
    const rng = makeDstRng(seed);
    const maxLedgerEntries = 1 + rng.int(4);
    const useSync = seed % 4 === 0;

    if (useSync) {
      runSyncDstScenario(seed, rng, maxLedgerEntries);
    } else {
      await runAsyncDstScenario(seed, rng, maxLedgerEntries);
    }
  }
});

async function runAsyncDstScenario(
  seed: number,
  rng: ReturnType<typeof makeDstRng>,
  maxLedgerEntries: number,
): Promise<void> {
  const rows = new Map<string, ProtocolRecord<DstPhase, DstBasis, DstFacts>>();
  const locks = new Map<string, Promise<void>>();
  let externalBasis: DstBasis = { rev: "sha-A", patchId: "p-same" };

  // Ground-truth ghost ledger of genuinely valid (basisId, basisEpoch) pairs
  // for `checks` and `approval`, plus an independent revocation generation counter
  // (decoupled from kernel epoch bumps!) and side-effect accounting (`no_leaked_effect`).
  const validChecks = new Set<string>();
  const validApprovals = new Set<string>();
  let ghostRevocationGen = 0;
  let effectsStarted = 0;
  let effectsCommitted = 0;
  let effectsCompensated = 0;
  let effectsFailedBeforeCommit = 0;
  const committedResponses = new Map<
    string,
    { readonly step: string; readonly response: unknown }
  >();

  let lastRevision = 0;
  let lastEpoch = 0;
  let lastUnbound: { readonly note: string } | undefined;

  // Deterministic cooperative yield queue so interleaved workers overlap Stage 2
  const pendingGates: (() => void)[] = [];
  let draining = false;
  const pauseEffect = (): Promise<void> =>
    draining ? Promise.resolve() : new Promise<void>((resolve) => {
      pendingGates.push(resolve);
    });
  const drainOneGate = async (): Promise<void> => {
    const next = pendingGates.shift();
    if (next) {
      next();
      await Promise.resolve();
      await Promise.resolve();
    }
  };

  const store: ServerProtocolStore<string, DstPhase, DstBasis, DstFacts> = {
    observeLiveBasis: () => externalBasis,
    async transact(key, fn) {
      const prev = locks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      locks.set(key, prev.then(() => gate));
      await prev;
      try {
        const cur = rows.get(key) ?? null;
        const { record, result } = await fn(cur);
        if (record === null) rows.delete(key);
        else rows.set(key, record);
        return result;
      } finally {
        release();
      }
    },
  };

  const proto = serverProtocol<DstPhase, DstBasis>()({
    name: `DstAsync_${seed}`,
    basisId: (b) => b.rev,
    facts: {
      checks: defineFact(z.object({ tag: z.string() }), {
        boundToBasis: true,
        renewOnBasisChange: (prev, nextBasis) => {
          assert(
            validChecks.has(`${prev.basisId}@${prev.basisEpoch}`),
            `seed=${seed}: renewOnBasisChange called with stale checks ${prev.basisId}@${prev.basisEpoch}`,
          );
          return prev.basis.patchId === nextBasis.patchId
            ? prev.value
            : undefined;
        },
      }),
      approval: defineFact(z.object({ by: z.string() }), {
        boundToBasis: true,
      }),
      unboundNote: defineFact(z.object({ note: z.string() }), {
        boundToBasis: false,
      }),
    },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({ rev: z.string(), patchId: z.string() }),
      response: z.object({ created: z.string() }),
      create: ({ input }) => {
        const basis = { rev: input.rev, patchId: input.patchId };
        externalBasis = basis;
        lastUnbound = { note: "init" };
        return {
          phase: "draft",
          basis,
          facts: { unboundNote: lastUnbound },
          initialOpenObls: ["obl-init"],
          response: { created: input.rev },
        };
      },
    }),
    stampChecks: t.step({
      name: "stampChecks",
      allowedPhases: ["draft"],
      request: z.object({
        pause: z.boolean(),
        tag: z.string(),
      }),
      response: z.object({ tagged: z.string() }),
      effect: async ({ input }) => {
        effectsStarted++;
        const capGen = ghostRevocationGen;
        if (input.pause) await pauseEffect();
        return { tag: input.tag, capGen };
      },
      compensate: () => {
        effectsCompensated++;
      },
      apply: ({ captured, live, effectResult }) => {
        effectsCommitted++;
        // Bound captured stamp is only valid when neither basis/epoch NOR independent revocationGen changed
        if (
          effectResult.capGen === ghostRevocationGen &&
          captured.basisId === live.basisId &&
          captured.basisEpoch === live.basisEpoch
        ) {
          validChecks.add(`${live.basisId}@${live.basisEpoch}`);
        }
        return {
          setFacts: { checks: { tag: effectResult.tag } },
          stampFactsWith: "captured",
          response: { tagged: effectResult.tag },
        };
      },
    }),
    approve: t.step({
      name: "approve",
      allowedPhases: ["draft"],
      request: z.object({ by: z.string() }),
      response: z.object({ by: z.string() }),
      apply: ({ live, input }) => {
        validApprovals.add(`${live.basisId}@${live.basisEpoch}`);
        return {
          setFacts: { approval: { by: input.by } },
          stampFactsWith: "next",
          acquireObls: ["obl-approve"],
          response: { by: input.by },
        };
      },
    }),
    moveBasis: t.step({
      name: "moveBasis",
      allowedPhases: ["draft"],
      request: z.object({
        rev: z.string(),
        patchId: z.string(),
        allowRenew: z.boolean(),
      }),
      response: z.object({ rev: z.string() }),
      apply: ({ captured, live, input }) => {
        const nextBasis: DstBasis = { rev: input.rev, patchId: input.patchId };
        externalBasis = nextBasis;
        const willChange = input.rev !== live.basisId;
        const nextEp = willChange ? live.basisEpoch + 1 : live.basisEpoch;
        if (input.allowRenew) {
          const liveCheckPatch = live.activeFacts.checks !== undefined
            ? live.storedFacts.checks?.basis.patchId
            : undefined;
          const capCheckPatch = captured.activeFacts.checks !== undefined
            ? captured.storedFacts.checks?.basis.patchId
            : undefined;
          if (
            willChange &&
            liveCheckPatch === nextBasis.patchId &&
            validChecks.has(`${live.basisId}@${live.basisEpoch}`)
          ) {
            validChecks.add(`${input.rev}@${nextEp}`);
          } else if (
            !willChange &&
            captured.basisId !== input.rev &&
            capCheckPatch === nextBasis.patchId &&
            validChecks.has(`${captured.basisId}@${captured.basisEpoch}`)
          ) {
            validChecks.add(`${input.rev}@${live.basisEpoch}`);
          }
        }
        return {
          nextBasis,
          allowFactRenewal: input.allowRenew ? ["checks"] : [],
          response: { rev: input.rev },
        };
      },
    }),
    revokeChecks: t.step({
      name: "revokeChecks",
      allowedPhases: ["draft"],
      request: z.object({}),
      response: z.object({ revoked: z.literal(true) }),
      apply: ({ live }) => {
        ghostRevocationGen++;
        // Bound revocation on unchanged basis bumps epoch; migrate approval ghost validity
        const nextEp = live.basisEpoch + 1;
        if (validApprovals.has(`${live.basisId}@${live.basisEpoch}`)) {
          validApprovals.add(`${live.basisId}@${nextEp}`);
        }
        return {
          revokeFacts: ["checks"],
          response: { revoked: true },
        };
      },
    }),
    rebasedRevoke: t.step({
      name: "rebasedRevoke",
      allowedPhases: ["draft"],
      request: z.object({
        pause: z.boolean(),
        speculativeRev: z.string(),
      }),
      response: z.object({ rev: z.string(), preCommitEpoch: z.number() }),
      effect: async ({ input }) => {
        effectsStarted++;
        if (input.pause) await pauseEffect();
        return input.speculativeRev;
      },
      compensate: () => {
        effectsCompensated++;
      },
      rebasedBasisFromEffect: ({ captured, effectResult }) => ({
        // Exercises BOTH same-basisId and changed-basisId speculative projections with revokeFacts.
        basis: { rev: effectResult, patchId: captured.basis.patchId },
        allowFactRenewal: ["checks"],
      }),
      apply: ({ live }) => {
        effectsCommitted++;
        ghostRevocationGen++;
        const preCommitEpoch = rows.get("e")!.basisEpoch ?? 0;
        // Bound revocation bumps epoch if basis hasn't already changed; migrate approval ghost validity
        const nextEp = live.basisEpoch + 1;
        if (validApprovals.has(`${live.basisId}@${live.basisEpoch}`)) {
          validApprovals.add(`${live.basisId}@${nextEp}`);
        }
        return {
          revokeFacts: ["checks"],
          response: { rev: live.basisId, preCommitEpoch },
        };
      },
    }),
    publish: t.step({
      name: "publish",
      allowedPhases: ["draft"],
      inFlightPhase: "publishing",
      abortOnExternalBasisDrift: true,
      requires: ["checks"] as const,
      request: z.object({
        pause: z.boolean(),
        failEffect: z.boolean(),
        speculativeRev: z.string().nullable(),
      }),
      response: z.object({ publishedRev: z.string() }),
      effect: async ({ input }) => {
        effectsStarted++;
        if (input.pause) await pauseEffect();
        if (input.failEffect) {
          effectsFailedBeforeCommit++;
          throw new Error("simulated_stage2_failure");
        }
        return input.speculativeRev;
      },
      compensate: () => {
        effectsCompensated++;
      },
      rebasedBasisFromEffect: ({ captured, effectResult }) =>
        effectResult !== null
          ? {
            basis: { rev: effectResult, patchId: captured.basis.patchId },
            allowFactRenewal: ["checks"],
          }
          : undefined,
      apply: ({ captured, live, effectResult, proof }) => {
        engine.verifyProof("publish", proof);
        // Proof soundness: proof basis/epoch must match live record AND validChecks!
        assertEquals(proof.basisId, live.basisId);
        assertEquals(proof.basisEpoch, live.basisEpoch);
        assert(
          proof.verifiedFactSet.checks,
          `seed=${seed}: publish proof missing checks witness`,
        );
        assert(
          live.activeFacts.checks !== undefined,
          `seed=${seed}: publish reached apply without active checks`,
        );
        // If `rebasedBasisFromEffect` renewed checks onto a projected basis,
        // `renewOnBasisChange` ALREADY asserted the pre-projection fact was in
        // `validChecks` with matching `patchId`, so the live basis is genuinely valid.
        if (effectResult !== null && live.basisId === effectResult) {
          assertEquals(
            live.storedFacts.checks?.basis.patchId,
            captured.basis.patchId,
          );
          validChecks.add(`${live.basisId}@${live.basisEpoch}`);
        }
        assert(
          validChecks.has(`${live.basisId}@${live.basisEpoch}`),
          `seed=${seed}: publish reached apply with invalid checks at ${live.basisId}@${live.basisEpoch}`,
        );
        effectsCommitted++;
        return {
          nextPhase: "published",
          consumeObls: ["obl-init"],
          response: { publishedRev: live.basisId },
        };
      },
    }),
  }));

  const engine = createServerProtocolEngine(proto, store, { maxLedgerEntries });

  const checkInvariants = () => {
    const rec = rows.get("e");
    if (!rec) return;
    const ep = rec.basisEpoch ?? 0;
    assert(
      rec.revision >= lastRevision,
      `seed=${seed}: revision regressed ${rec.revision} < ${lastRevision}`,
    );
    assert(
      ep >= lastEpoch,
      `seed=${seed}: basisEpoch regressed ${ep} < ${lastEpoch}`,
    );
    lastRevision = rec.revision;
    lastEpoch = ep;

    // Ledger cap invariant & keep ghost `committedResponses` aligned with retained ledger keys
    assert(
      (rec.ledger?.length ?? 0) <= maxLedgerEntries,
      `seed=${seed}: ledger length ${rec.ledger?.length} > ${maxLedgerEntries}`,
    );
    const retainedKeys = new Set((rec.ledger ?? []).map((e) => e.commitKey));
    for (const k of [...committedResponses.keys()]) {
      if (!retainedKeys.has(k)) {
        committedResponses.delete(k);
      }
    }

    // Unbound fact survival invariant (never revoked in this protocol)
    const active = engine.activeFactsOf(rec);
    assertEquals(
      active.unboundNote,
      lastUnbound,
      `seed=${seed}: unbound fact lost`,
    );

    // ABA non-resurrection: any active bound fact MUST match live (basisId, basisEpoch)
    if (active.checks !== undefined) {
      const slot = rec.facts.checks!;
      assertEquals(slot.basisId, rec.basisId);
      assertEquals(slot.basisEpoch, ep);
      assert(
        validChecks.has(`${rec.basisId}@${ep}`),
        `seed=${seed}: ABA stale checks resurrected at ${rec.basisId}@${ep}`,
      );
    }
    if (active.approval !== undefined) {
      const slot = rec.facts.approval!;
      assertEquals(slot.basisId, rec.basisId);
      assertEquals(slot.basisEpoch, ep);
      assert(
        validApprovals.has(`${rec.basisId}@${ep}`),
        `seed=${seed}: ABA stale approval resurrected at ${rec.basisId}@${ep}`,
      );
    }
  };

  // Open entity with an idempotency key
  const initRev = DST_REVS[rng.int(DST_REVS.length)]!;
  const initPatch = DST_PATCHES[rng.int(DST_PATCHES.length)]!;
  const openRes = await engine.execute(
    "open",
    "e",
    { rev: initRev, patchId: initPatch },
    { idempotencyKey: "k-open" },
  );
  committedResponses.set("k-open", { step: "open", response: openRes });
  checkInvariants();

  const inFlightPromises: Promise<void>[] = [];
  const stepCount = 10 + rng.int(10);

  for (let i = 0; i < stepCount; i++) {
    const op = rng.int(10);
    if (op === 0) {
      // Out-of-band external basis drift
      externalBasis = {
        rev: DST_REVS[rng.int(DST_REVS.length)]!,
        patchId: DST_PATCHES[rng.int(DST_PATCHES.length)]!,
      };
    } else if (op === 1) {
      // Concurrent slow or fast stampChecks (possibly with duplicate idempotencyKey)
      const idemKey = rng.bool(0.35) ? `k-chk-${rng.int(3)}` : undefined;
      const p = (async () => {
        let res: { readonly tagged: string };
        try {
          res = await engine.execute(
            "stampChecks",
            "e",
            { pause: rng.bool(0.6), tag: `t-${i}` },
            idemKey !== undefined ? { idempotencyKey: idemKey } : undefined,
          );
        } catch (err) {
          assert(
            err instanceof ProtocolConflictError ||
              err instanceof StepNotAvailableError,
          );
          checkInvariants();
          return;
        }
        if (idemKey !== undefined) {
          const prev = committedResponses.get(idemKey);
          if (prev && prev.step === "stampChecks") {
            assertEquals(res, prev.response);
          } else {
            committedResponses.set(idemKey, {
              step: "stampChecks",
              response: res,
            });
          }
        }
        checkInvariants();
      })();
      inFlightPromises.push(p);
      await Promise.resolve();
    } else if (op === 2) {
      // Approve
      try {
        await engine.execute("approve", "e", { by: `u-${i}` });
      } catch (err) {
        assert(err instanceof ProtocolConflictError);
      }
      checkInvariants();
    } else if (op === 3) {
      // Explicit basis advance (including ABA returns to sha-A!)
      const nextRev = DST_REVS[rng.int(DST_REVS.length)]!;
      const nextPatch = DST_PATCHES[rng.int(DST_PATCHES.length)]!;
      try {
        await engine.execute("moveBasis", "e", {
          rev: nextRev,
          patchId: nextPatch,
          allowRenew: rng.bool(),
        });
      } catch (err) {
        assert(err instanceof ProtocolConflictError);
      }
      checkInvariants();
    } else if (op === 4) {
      // Revoke checks (even if absent — must still bump epoch!)
      try {
        await engine.execute("revokeChecks", "e", {});
      } catch (err) {
        assert(err instanceof ProtocolConflictError);
      }
      checkInvariants();
    } else if (op === 5) {
      // Publish (with inFlightPhase, abortOnExternalBasisDrift, optional speculative rebase)
      const idemKey = rng.bool(0.4) ? "k-pub" : undefined;
      const specRev = rng.bool(0.3)
        ? DST_REVS[rng.int(DST_REVS.length)]!
        : null;
      const p = (async () => {
        let res: { readonly publishedRev: string };
        try {
          res = await engine.execute(
            "publish",
            "e",
            {
              pause: rng.bool(0.5),
              failEffect: rng.bool(0.25),
              speculativeRev: specRev,
            },
            idemKey !== undefined ? { idempotencyKey: idemKey } : undefined,
          );
        } catch (err) {
          assert(
            err instanceof ProtocolConflictError ||
              err instanceof StepNotAvailableError ||
              (err instanceof Error &&
                err.message === "simulated_stage2_failure"),
          );
          checkInvariants();
          return;
        }
        if (idemKey !== undefined) {
          const prev = committedResponses.get(idemKey);
          if (prev && prev.step === "publish") {
            assertEquals(res, prev.response);
          } else {
            committedResponses.set(idemKey, {
              step: "publish",
              response: res,
            });
          }
        }
        checkInvariants();
      })();
      inFlightPromises.push(p);
      await Promise.resolve();
    } else if (op === 6) {
      // Release one paused concurrent worker
      await drainOneGate();
      checkInvariants();
    } else if (op === 7) {
      // Cross-operation idempotency key probe
      const rec = rows.get("e");
      const entry = rec?.ledger?.[0];
      if (entry && entry.stepName !== "approve") {
        let threwIdemConflict = false;
        try {
          await engine.execute("approve", "e", { by: "mismatch" }, {
            idempotencyKey: entry.commitKey,
          });
        } catch (err) {
          assert(err instanceof ProtocolConflictError);
          if (err.reason === "idempotency_conflict") {
            threwIdemConflict = true;
          } else {
            // Only allowed if a concurrent commit evicted entry.commitKey before Stage 1
            assert(
              !(rows.get("e")?.ledger ?? []).some((e) =>
                e.commitKey === entry.commitKey && e.stepName !== "approve"
              ),
            );
          }
        }
        if (!threwIdemConflict) {
          assert(
            !(rows.get("e")?.ledger ?? []).some((e) =>
              e.commitKey === entry.commitKey && e.stepName !== "approve"
            ),
            `seed=${seed}: cross-op key ${entry.commitKey} still in ledger yet approve did not reject with idempotency_conflict`,
          );
        }
      }
    } else if (op === 8) {
      // Non-terminal speculative rebase + bound revocation (exercises C1 same-basis & changed-basis paths)
      const curRev = rows.get("e")?.basisId ?? DST_REVS[0]!;
      const specRev = rng.bool(0.5)
        ? curRev
        : DST_REVS[rng.int(DST_REVS.length)]!;
      const p = (async () => {
        let res: { readonly rev: string; readonly preCommitEpoch: number };
        try {
          res = await engine.execute("rebasedRevoke", "e", {
            pause: rng.bool(0.5),
            speculativeRev: specRev,
          });
        } catch (err) {
          assert(
            err instanceof ProtocolConflictError ||
              err instanceof StepNotAvailableError,
          );
          checkInvariants();
          return;
        }
        assert(
          (rows.get("e")!.basisEpoch ?? 0) > res.preCommitEpoch,
          `seed=${seed}: rebasedRevoke (specRev=${specRev}) did not bump basisEpoch past ${res.preCommitEpoch}`,
        );
        checkInvariants();
      })();
      inFlightPromises.push(p);
      await Promise.resolve();
    } else {
      // Deterministic abandon near end of trace
      if (i >= stepCount - 2 && rng.bool(0.35)) {
        const ab = await engine.abandon("e", "abandoned");
        assertEquals(ab.abandoned, true);
        assertEquals(rows.get("e")!.phase, "abandoned");
        assertEquals(rows.get("e")!.openObls, []);
        checkInvariants();
      }
    }
  }

  // Drain all remaining paused effects and await all concurrent workers
  draining = true;
  while (pendingGates.length > 0) {
    await drainOneGate();
  }
  await Promise.all(inFlightPromises);
  checkInvariants();

  // Quiescent cross-op probe: any retained ledger entry MUST reject a different step
  const finalRec = rows.get("e");
  const retained = finalRec?.ledger?.[0];
  if (retained && retained.stepName !== "approve") {
    let sawConflict = false;
    try {
      await engine.execute("approve", "e", { by: "quiescent-mismatch" }, {
        idempotencyKey: retained.commitKey,
      });
    } catch (err) {
      assert(err instanceof ProtocolConflictError);
      assertEquals(err.reason, "idempotency_conflict");
      sawConflict = true;
    }
    assert(sawConflict);
  }

  // Theorem 9 (`no_leaked_effect`): every Stage-2 effect that ran either failed
  // before Stage 3, committed cleanly, or ran its `compensate` hook!
  assertEquals(
    effectsStarted,
    effectsCommitted + effectsCompensated + effectsFailedBeforeCommit,
    `seed=${seed}: leaked Stage-2 effect (started=${effectsStarted}, committed=${effectsCommitted}, compensated=${effectsCompensated}, failed=${effectsFailedBeforeCommit})`,
  );
}

function runSyncDstScenario(
  seed: number,
  rng: ReturnType<typeof makeDstRng>,
  maxLedgerEntries: number,
): void {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE state (
      key TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );
  `);

  let externalBasis: DstBasis = { rev: "sha-A", patchId: "p-same" };
  const validChecks = new Set<string>();
  let lastRevision = 0;
  let lastEpoch = 0;

  const store: SyncServerProtocolStore<string, DstPhase, DstBasis, DstFacts> = {
    observeLiveBasisSync: () => externalBasis,
    transactSync(key, fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare("SELECT json FROM state WHERE key = ?").get(
          key,
        ) as { json: string } | undefined;
        const cur = row
          ? (JSON.parse(row.json) as ProtocolRecord<
            DstPhase,
            DstBasis,
            DstFacts
          >)
          : null;
        const { record, result } = fn(cur);
        if (record === null) {
          db.prepare("DELETE FROM state WHERE key = ?").run(key);
        } else {
          db.prepare(
            `INSERT INTO state (key, json) VALUES (?, ?)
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

  const readRec = (): ProtocolRecord<DstPhase, DstBasis, DstFacts> | null => {
    const row = db.prepare("SELECT json FROM state WHERE key = ?").get(
      "e",
    ) as { json: string } | undefined;
    return row
      ? (JSON.parse(row.json) as ProtocolRecord<DstPhase, DstBasis, DstFacts>)
      : null;
  };

  const proto = serverProtocol<DstPhase, DstBasis>()({
    name: `DstSync_${seed}`,
    basisId: (b) => b.rev,
    facts: {
      checks: defineFact(z.object({ tag: z.string() }), {
        boundToBasis: true,
        renewOnBasisChange: (prev, nextBasis) => {
          assert(
            validChecks.has(`${prev.basisId}@${prev.basisEpoch}`),
            `seed=${seed}: renewOnBasisChange called with stale checks ${prev.basisId}@${prev.basisEpoch}`,
          );
          return prev.basis.patchId === nextBasis.patchId
            ? prev.value
            : undefined;
        },
      }),
      approval: defineFact(z.object({ by: z.string() })),
      unboundNote: defineFact(z.object({ note: z.string() }), {
        boundToBasis: false,
      }),
    },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({ rev: z.string(), patchId: z.string() }),
      response: z.object({ rev: z.string() }),
      create: ({ input }) => {
        const basis = { rev: input.rev, patchId: input.patchId };
        externalBasis = basis;
        return {
          phase: "draft",
          basis,
          facts: { unboundNote: { note: "sync-init" } },
          initialOpenObls: ["sync-obl"],
          response: { rev: input.rev },
        };
      },
    }),
    stamp: t.step({
      name: "stamp",
      allowedPhases: ["draft"],
      request: z.object({ tag: z.string() }),
      response: z.object({ tag: z.string() }),
      apply: ({ live, input }) => {
        validChecks.add(`${live.basisId}@${live.basisEpoch}`);
        return {
          setFacts: { checks: { tag: input.tag } },
          stampFactsWith: "next",
          response: { tag: input.tag },
        };
      },
    }),
    move: t.step({
      name: "move",
      allowedPhases: ["draft"],
      request: z.object({
        rev: z.string(),
        patchId: z.string(),
        allowRenew: z.boolean(),
      }),
      response: z.object({ rev: z.string() }),
      apply: ({ live, input }) => {
        const nextBasis = { rev: input.rev, patchId: input.patchId };
        externalBasis = nextBasis;
        const willChange = input.rev !== live.basisId;
        const nextEp = willChange ? live.basisEpoch + 1 : live.basisEpoch;
        if (
          willChange &&
          input.allowRenew &&
          live.basis.patchId === nextBasis.patchId &&
          validChecks.has(`${live.basisId}@${live.basisEpoch}`)
        ) {
          validChecks.add(`${input.rev}@${nextEp}`);
        }
        return {
          nextBasis,
          allowFactRenewal: input.allowRenew ? ["checks"] : [],
          response: { rev: input.rev },
        };
      },
    }),
    revoke: t.step({
      name: "revoke",
      allowedPhases: ["draft"],
      request: z.object({}),
      response: z.object({ ok: z.literal(true) }),
      apply: () => ({
        revokeFacts: ["checks"],
        response: { ok: true },
      }),
    }),
    publish: t.step({
      name: "publish",
      allowedPhases: ["draft"],
      requires: ["checks"] as const,
      request: z.object({}),
      response: z.object({ published: z.string() }),
      apply: ({ live, proof }) => {
        engine.verifyProof("publish", proof);
        assert(validChecks.has(`${live.basisId}@${live.basisEpoch}`));
        return {
          nextPhase: "published",
          consumeObls: ["sync-obl"],
          response: { published: live.basisId },
        };
      },
    }),
  }));

  const engine = createSyncServerProtocolEngine(proto, store, {
    maxLedgerEntries,
  });

  const checkSync = () => {
    const rec = readRec();
    if (!rec) return;
    const ep = rec.basisEpoch ?? 0;
    assert(rec.revision >= lastRevision);
    assert(ep >= lastEpoch);
    lastRevision = rec.revision;
    lastEpoch = ep;
    assert((rec.ledger?.length ?? 0) <= maxLedgerEntries);
    const active = engine.activeFactsOf(rec);
    assertEquals(active.unboundNote, { note: "sync-init" });
    if (active.checks !== undefined) {
      assertEquals(rec.facts.checks!.basisId, rec.basisId);
      assertEquals(rec.facts.checks!.basisEpoch, ep);
      assert(validChecks.has(`${rec.basisId}@${ep}`));
    }
  };

  try {
    const initRev = DST_REVS[rng.int(DST_REVS.length)]!;
    const initPatch = DST_PATCHES[rng.int(DST_PATCHES.length)]!;
    const r0 = engine.executeSync(
      "open",
      "e",
      { rev: initRev, patchId: initPatch },
      { idempotencyKey: "k-sync-0" },
    );
    assertEquals(
      engine.executeSync(
        "open",
        "e",
        { rev: "ignored", patchId: "ignored" },
        { idempotencyKey: "k-sync-0" },
      ),
      r0,
    );
    checkSync();

    for (let i = 0; i < 12; i++) {
      const op = rng.int(6);
      if (op === 0) {
        externalBasis = {
          rev: DST_REVS[rng.int(DST_REVS.length)]!,
          patchId: DST_PATCHES[rng.int(DST_PATCHES.length)]!,
        };
      } else if (op === 1) {
        try {
          engine.executeSync("stamp", "e", { tag: `s-${i}` }, {
            idempotencyKey: `k-s-${rng.int(3)}`,
          });
        } catch (err) {
          assert(err instanceof ProtocolConflictError);
        }
      } else if (op === 2) {
        try {
          engine.executeSync("move", "e", {
            rev: DST_REVS[rng.int(DST_REVS.length)]!,
            patchId: DST_PATCHES[rng.int(DST_PATCHES.length)]!,
            allowRenew: rng.bool(),
          });
        } catch (err) {
          assert(err instanceof ProtocolConflictError);
        }
      } else if (op === 3) {
        try {
          engine.executeSync("revoke", "e", {});
        } catch (err) {
          assert(err instanceof ProtocolConflictError);
        }
      } else if (op === 4) {
        try {
          engine.executeSync("publish", "e", {}, { idempotencyKey: "k-pub" });
        } catch (err) {
          assert(
            err instanceof ProtocolConflictError ||
              err instanceof StepNotAvailableError,
          );
        }
      } else if (i >= 10) {
        const ab = engine.abandonSync("e", "abandoned");
        assertEquals(ab.abandoned, true);
        assertEquals(readRec()!.openObls, []);
      }
      checkSync();
    }
  } finally {
    db.close();
  }
}
