/**
 * Deterministic 1,000-seed adversarial vector generator for `BasisKernel`
 * 4-way Differential Randomized Testing (Lean `te-oracle` ↔ TypeScript ↔ Rust ↔ Python).
 *
 * Exports `generateBasisDrtVectors(count)` for in-process Lean ↔ TS DRT and can
 * also be run as a CLI (`deno run --allow-write e2e_tests/formal/basis_drt_vectors.ts --out <file>`)
 * to emit canonical NDJSON vectors consumed by the isolated Rust and Python CI jobs.
 */

import * as bk from "../../src/protocol/server/kernel_generated.ts";

export const BASIS_KERNEL_PUBLIC_FNS = [
  "active_fact_names",
  "lookup_ledger",
  "append_ledger",
  "advance_basis",
  "revoke_facts",
  "stamp_fact_slots",
  "plan_renewal_candidates",
  "evaluate_create",
  "evaluate_capture",
  "evaluate_restore_in_flight",
  "evaluate_fence_apply",
  "evaluate_commit_apply",
  "evaluate_abandon",
] as const;

export type BasisKernelFnName = (typeof BASIS_KERNEL_PUBLIC_FNS)[number];

export interface BasisDrtVector {
  readonly seed: number;
  readonly fn: BasisKernelFnName;
  readonly input: unknown;
  readonly expected: unknown;
}

const MAX_INT53 = 9_007_199_254_740_991;
const MIN_INT53 = -9_007_199_254_740_991;

const BASES = ["sha-A", "sha-B", "sha-C"] as const;
const PHASES = [
  "draft",
  "in_flight",
  "review",
  "published",
  "abandoned",
] as const;
const FACT_NAMES = ["checks", "review", "approval", "global_tag"] as const;
const STEPS = ["open", "runChecks", "push", "publish", "close"] as const;
const KEYS = ["k1", "k2", "k3", ""] as const;
const OBLS = ["lease-1", "lease-2", "branch-tmp"] as const;
const ORIGINS: readonly bk.FactOrigin[] = [
  "KeepExisting",
  "Renewed",
  "SetCaptured",
  "SetNext",
];
const STAMP_MODES: readonly bk.StampMode[] = ["Captured", "Next"];
const DRIFT_POLICIES: readonly bk.DriftPolicy[] = [
  "AllowDrift",
  "AbortOnDrift",
];

/** Mulberry32 deterministic PRNG — identical bit-for-bit across runs. */
function makeRng(seed: number) {
  let state = seed >>> 0;
  const nextU32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0);
  };
  const int = (maxExclusive: number): number =>
    maxExclusive <= 0 ? 0 : nextU32() % maxExclusive;
  const bool = (pTrue = 0.5): boolean => (nextU32() / 0x1_0000_0000) < pTrue;
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const opt = <T>(gen: () => T, pSome = 0.55): T | null =>
    bool(pSome) ? gen() : null;
  const subset = <T>(items: readonly T[], maxLen = items.length): T[] => {
    const out: T[] = [];
    const n = int(Math.min(maxLen, items.length) + 1);
    for (let i = 0; i < n; i++) {
      out.push(pick(items));
    }
    return out;
  };
  const uniqueSubset = <T>(items: readonly T[]): T[] => {
    const out: T[] = [];
    for (const item of items) {
      if (bool(0.45)) out.push(item);
    }
    return out;
  };
  const epochOrBoundary = (): number => {
    const r = int(12);
    if (r === 0) return MAX_INT53;
    if (r === 1) return MAX_INT53 - 1;
    if (r === 2) return MIN_INT53;
    if (r === 3) return 0;
    return 1 + int(5);
  };
  const maxEntriesOpt = (): number | null => {
    const r = int(6);
    if (r === 0) return null;
    if (r === 1) return 0;
    if (r === 2) return 1;
    if (r === 3) return 2;
    if (r === 4) return 4;
    return MAX_INT53;
  };
  return {
    int,
    bool,
    pick,
    opt,
    subset,
    uniqueSubset,
    epochOrBoundary,
    maxEntriesOpt,
  };
}

type Rng = ReturnType<typeof makeRng>;

function genFactSlot(
  rng: Rng,
  preferredBasis?: string,
  preferredEpoch?: number,
): bk.FactSlot {
  const name = rng.pick(FACT_NAMES);
  const boundToBasis = name === "global_tag" ? rng.bool(0.25) : rng.bool(0.8);
  const basisId = preferredBasis && rng.bool(0.65)
    ? preferredBasis
    : rng.pick(BASES);
  const basisEpoch = rng.bool(0.2)
    ? null
    : preferredEpoch !== undefined && rng.bool(0.65)
    ? preferredEpoch
    : rng.epochOrBoundary();
  return {
    name,
    bound_to_basis: boundToBasis,
    basis_id: basisId,
    basis_epoch: basisEpoch,
    origin: rng.pick(ORIGINS),
  };
}

function genFactSlots(
  rng: Rng,
  basisId?: string,
  epoch?: number,
): bk.FactSlot[] {
  const names = rng.uniqueSubset(FACT_NAMES);
  return names.map((name) => {
    const slot = genFactSlot(rng, basisId, epoch);
    return { ...slot, name };
  });
}

function genFactSpecs(rng: Rng): bk.FactSpecInput[] {
  return rng.uniqueSubset(FACT_NAMES).map((name) => ({
    name,
    bound_to_basis: name === "global_tag" ? rng.bool(0.25) : rng.bool(0.8),
  }));
}

function genLedger(rng: Rng): bk.LedgerEntry[] {
  const n = rng.int(4);
  const used = new Set<string>();
  const out: bk.LedgerEntry[] = [];
  for (let i = 0; i < n; i++) {
    const key = rng.pick(KEYS);
    if (used.has(key)) continue;
    used.add(key);
    out.push({ commit_key: key, step_name: rng.pick(STEPS) });
  }
  return out;
}

function genBasisState(rng: Rng): bk.BasisState {
  const basisId = rng.pick(BASES);
  const basisEpoch = rng.epochOrBoundary();
  return {
    revision: rng.epochOrBoundary(),
    phase: rng.pick(PHASES),
    basis_id: basisId,
    basis_epoch: basisEpoch,
    facts: genFactSlots(rng, basisId, basisEpoch),
    ledger: genLedger(rng),
    open_obls: rng.subset(OBLS, 4),
  };
}

export function evalBasisKernelTs(
  fn: BasisKernelFnName,
  input: unknown,
): unknown {
  switch (fn) {
    case "active_fact_names":
      return bk.active_fact_names(input as bk.ActiveFactsInput);
    case "lookup_ledger":
      return bk.lookup_ledger(input as bk.LookupLedgerInput);
    case "append_ledger":
      return bk.append_ledger(input as bk.AppendLedgerInput);
    case "advance_basis":
      return bk.advance_basis(input as bk.AdvanceBasisInput);
    case "revoke_facts":
      return bk.revoke_facts(input as bk.RevokeFactsInput);
    case "stamp_fact_slots":
      return bk.stamp_fact_slots(input as bk.StampFactsInput);
    case "plan_renewal_candidates":
      return bk.plan_renewal_candidates(input as bk.PlanRenewalInput);
    case "evaluate_create":
      return bk.evaluate_create(input as bk.CreateEvalInput);
    case "evaluate_capture":
      return bk.evaluate_capture(input as bk.CaptureEvalInput);
    case "evaluate_restore_in_flight":
      return bk.evaluate_restore_in_flight(input as bk.RestoreInFlightInput);
    case "evaluate_fence_apply":
      return bk.evaluate_fence_apply(input as bk.FenceApplyInput);
    case "evaluate_commit_apply":
      return bk.evaluate_commit_apply(input as bk.CommitApplyInput);
    case "evaluate_abandon":
      return bk.evaluate_abandon(input as bk.AbandonEvalInput);
  }
}

function genInputForFn(rng: Rng, fn: BasisKernelFnName): unknown {
  switch (fn) {
    case "active_fact_names": {
      const basisId = rng.pick(BASES);
      const basisEpoch = rng.epochOrBoundary();
      const inp: bk.ActiveFactsInput = {
        basis_id: basisId,
        basis_epoch: basisEpoch,
        facts: genFactSlots(rng, basisId, basisEpoch),
      };
      return inp;
    }
    case "lookup_ledger": {
      const inp: bk.LookupLedgerInput = {
        ledger: genLedger(rng),
        commit_key: rng.opt(() => rng.pick(KEYS), 0.75),
        step_name: rng.pick(STEPS),
      };
      return inp;
    }
    case "append_ledger": {
      const inp: bk.AppendLedgerInput = {
        ledger: genLedger(rng),
        commit_key: rng.opt(() => rng.pick(KEYS), 0.75),
        step_name: rng.pick(STEPS),
        max_entries: rng.maxEntriesOpt(),
      };
      return inp;
    }
    case "advance_basis": {
      const basisId = rng.pick(BASES);
      const basisEpoch = rng.epochOrBoundary();
      const inp: bk.AdvanceBasisInput = {
        basis_id: basisId,
        basis_epoch: basisEpoch,
        facts: genFactSlots(rng, basisId, basisEpoch),
        next_basis_id: rng.pick(BASES),
        renewed_facts: rng.uniqueSubset(FACT_NAMES),
      };
      return inp;
    }
    case "revoke_facts": {
      const basisId = rng.pick(BASES);
      const basisEpoch = rng.epochOrBoundary();
      const inp: bk.RevokeFactsInput = {
        basis_id: basisId,
        basis_epoch: basisEpoch,
        facts: genFactSlots(rng, basisId, basisEpoch),
        basis_already_advanced: rng.bool(),
        revoke_specs: genFactSpecs(rng),
      };
      return inp;
    }
    case "stamp_fact_slots": {
      const liveBid = rng.pick(BASES);
      const liveEpoch = rng.epochOrBoundary();
      const inp: bk.StampFactsInput = {
        facts: genFactSlots(rng, liveBid, liveEpoch),
        set_facts: genFactSpecs(rng),
        stamp_mode: rng.pick(STAMP_MODES),
        target_basis_id: rng.bool(0.5) ? liveBid : rng.pick(BASES),
        target_basis_epoch: rng.bool(0.5) ? liveEpoch : rng.epochOrBoundary(),
        live_basis_id: liveBid,
        live_basis_epoch: liveEpoch,
      };
      return inp;
    }
    case "plan_renewal_candidates": {
      const preBid = rng.pick(BASES);
      const preEp = rng.epochOrBoundary();
      const workBid = rng.bool(0.5) ? preBid : rng.pick(BASES);
      const workEp = rng.bool(0.5) ? preEp : rng.epochOrBoundary();
      const inp: bk.PlanRenewalInput = {
        pre_sync_basis_id: preBid,
        pre_sync_basis_epoch: preEp,
        pre_sync_facts: genFactSlots(rng, preBid, preEp),
        working_basis_id: workBid,
        working_basis_epoch: workEp,
        working_facts: genFactSlots(rng, workBid, workEp),
        captured_basis_id: rng.bool(0.6) ? preBid : rng.pick(BASES),
        captured_basis_epoch: rng.bool(0.6) ? preEp : rng.epochOrBoundary(),
        has_next_basis: rng.bool(),
        next_basis_id: rng.pick(BASES),
        allow_fact_renewal: rng.uniqueSubset(FACT_NAMES),
      };
      return inp;
    }
    case "evaluate_create": {
      const createdBid = rng.pick(BASES);
      const inp: bk.CreateEvalInput = {
        existing: rng.opt(() => genBasisState(rng), 0.45),
        step_name: rng.pick(STEPS),
        commit_key: rng.opt(() => rng.pick(KEYS), 0.65),
        max_ledger_entries: rng.maxEntriesOpt(),
        when_refusal: rng.opt(() => "refused_by_guard", 0.25),
        created_phase: rng.pick(PHASES),
        created_basis_id: createdBid,
        minted_basis_id: rng.opt(
          () => (rng.bool(0.6) ? createdBid : rng.pick(BASES)),
          0.6,
        ),
        initial_facts: genFactSpecs(rng),
        initial_open_obls: rng.subset(OBLS, 3),
      };
      return inp;
    }
    case "evaluate_capture": {
      const inp: bk.CaptureEvalInput = {
        existing: rng.opt(() => genBasisState(rng), 0.85),
        step_name: rng.pick(STEPS),
        commit_key: rng.opt(() => rng.pick(KEYS), 0.6),
        observed_basis_id: rng.opt(() => rng.pick(BASES), 0.55),
        drift_policy: rng.pick(DRIFT_POLICIES),
        allowed_phases: rng.uniqueSubset(PHASES),
        required_facts: rng.uniqueSubset(FACT_NAMES),
        in_flight_phase: rng.opt(() => rng.pick(PHASES), 0.5),
      };
      return inp;
    }
    case "evaluate_restore_in_flight": {
      const cur = rng.opt(() => genBasisState(rng), 0.85);
      const inp: bk.RestoreInFlightInput = {
        current: cur,
        in_flight_phase: rng.opt(
          () => (cur && rng.bool(0.65) ? cur.phase : rng.pick(PHASES)),
          0.8,
        ),
        pre_in_flight_phase: rng.opt(() => rng.pick(PHASES), 0.8),
        in_flight_revision: rng.opt(
          () => (cur && rng.bool(0.65) ? cur.revision : rng.epochOrBoundary()),
          0.8,
        ),
        observed_basis_id: rng.opt(() => rng.pick(BASES), 0.5),
      };
      return inp;
    }
    case "evaluate_fence_apply": {
      const existing = rng.opt(() => genBasisState(rng), 0.9);
      const inp: bk.FenceApplyInput = {
        existing,
        step_name: rng.pick(STEPS),
        commit_key: rng.opt(() => rng.pick(KEYS), 0.55),
        captured_basis_id: existing && rng.bool(0.6)
          ? existing.basis_id
          : rng.pick(BASES),
        captured_basis_epoch: existing && rng.bool(0.6)
          ? existing.basis_epoch
          : rng.epochOrBoundary(),
        in_flight_phase: rng.opt(
          () => (existing && rng.bool(0.6) ? existing.phase : rng.pick(PHASES)),
          0.55,
        ),
        pre_in_flight_phase: rng.opt(() => rng.pick(PHASES), 0.65),
        in_flight_revision: rng.opt(
          () =>
            existing && rng.bool(0.6)
              ? existing.revision
              : rng.epochOrBoundary(),
          0.65,
        ),
        drift_policy: rng.pick(DRIFT_POLICIES),
        allowed_phases: rng.uniqueSubset(PHASES),
        required_facts: rng.uniqueSubset(FACT_NAMES),
        projected_basis_id: rng.opt(() => rng.pick(BASES), 0.45),
        projected_renewed_facts: rng.uniqueSubset(FACT_NAMES),
        projected_set_facts: genFactSpecs(rng),
        observed_basis_id: rng.opt(() => rng.pick(BASES), 0.55),
      };
      return inp;
    }
    case "evaluate_commit_apply": {
      const preSync = genBasisState(rng);
      const working = rng.bool(0.5) ? preSync : genBasisState(rng);
      const inp: bk.CommitApplyInput = {
        pre_sync_state: preSync,
        working_state: working,
        captured_basis_id: rng.bool(0.6) ? preSync.basis_id : rng.pick(BASES),
        captured_basis_epoch: rng.bool(0.6)
          ? preSync.basis_epoch
          : rng.epochOrBoundary(),
        projected_basis_changed: rng.bool(),
        drifted: rng.bool(),
        step_name: rng.pick(STEPS),
        commit_key: rng.opt(() => rng.pick(KEYS), 0.65),
        max_ledger_entries: rng.maxEntriesOpt(),
        next_phase: rng.opt(() => rng.pick(PHASES), 0.6),
        next_basis_id: rng.opt(() => rng.pick(BASES), 0.6),
        renewed_facts: rng.uniqueSubset(FACT_NAMES),
        revoke_specs: genFactSpecs(rng),
        set_facts: genFactSpecs(rng),
        stamp_mode: rng.pick(STAMP_MODES),
        consume_obls: rng.subset(OBLS, 3),
        acquire_obls: rng.subset(OBLS, 3),
      };
      return inp;
    }
    case "evaluate_abandon": {
      const inp: bk.AbandonEvalInput = {
        current: rng.opt(() => genBasisState(rng), 0.8),
        terminal_phase: rng.pick(PHASES),
      };
      return inp;
    }
  }
}

/** Generate `count` deterministic seeded adversarial vectors covering all 13 public functions. */
export function generateBasisDrtVectors(count = 1000): BasisDrtVector[] {
  const vectors: BasisDrtVector[] = [];
  for (let seed = 1; seed <= count; seed++) {
    const rng = makeRng(seed * 2654435761);
    const fn =
      BASIS_KERNEL_PUBLIC_FNS[(seed - 1) % BASIS_KERNEL_PUBLIC_FNS.length]!;
    const input = genInputForFn(rng, fn);
    const expected = evalBasisKernelTs(fn, input);
    vectors.push({ seed, fn, input, expected });
  }
  return vectors;
}

if (import.meta.main) {
  let count = 1000;
  let outPath: string | null = null;
  for (let i = 0; i < Deno.args.length; i++) {
    const arg = Deno.args[i]!;
    if (arg === "--count" && i + 1 < Deno.args.length) {
      count = Number.parseInt(Deno.args[++i]!, 10);
    } else if (arg === "--out" && i + 1 < Deno.args.length) {
      outPath = Deno.args[++i]!;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const lines = generateBasisDrtVectors(count).map((v) => JSON.stringify(v));
  const payload = lines.join("\n") + "\n";
  if (outPath !== null) {
    await Deno.writeTextFile(outPath, payload);
  } else {
    await Deno.stdout.write(new TextEncoder().encode(payload));
  }
}
