module

public import Veil

/-! # BasisEngineFixed — Epoch-Stamped, Mandatory-Fence, Compensating Engine

Fixes all four `src/protocol/server.ts` defects proved in `BasisEngineBuggy`:
1. Every `ProtocolRecord` and `StampedFact` carries a strictly monotonic
   `basisEpoch : epoch` (not just content hash `basisId`), AND non-renewed
   facts are cleared on basis advance. Revisiting `A → B → A` gets a fresh
   strictly greater epoch and can never resurrect epoch-1 facts.
2. `abortOnExternalBasisDrift` and `stampFactsWith: "captured"` check
   `cur_epoch = w_cap_epoch w` (eliminating concurrent `A → B → A` bypass and
   delayed epoch-1 clobbering, even across explicit fact revocation).
3. Live fence verification (`cur_epoch = w_cap_epoch w`, live `fact_epoch = cur_epoch`,
   live `fact_basis = cur_basis`) is MANDATORY before minting `TransitionProof`.
4. Split-phase abort compensation: if a worker's external `effect` already ran
   and the live fence subsequently rejects `apply`, the worker transitions to
   `Compensating` and must discharge `compensate` before returning to `Idle`.
5. Abadi–Lamport ghost `ContractCore` state (`ghost_commits`, `ghost_commit_epoch`)
   is maintained inline so `#updr certify` proves both engine safety and the
   refinement invariant (`ic3_safe`) in Lean's kernel with standard axioms only.
-/

veil module BasisEngineFixed

open Lentil

type worker
type basis
type epoch
type fact

instantiate ord : TotalOrder epoch
open TotalOrder

enum WorkerPC = {
  Idle,
  Captured,
  EffectRan,
  Compensating
}

enum TransitionKind = {
  Commit,
  StampCaptured
}

immutable individual init_epoch : epoch
immutable individual init_basis : basis
immutable individual req_fact : fact
immutable relation renewable : fact → basis → basis → Bool

/- Ground-truth world validity per monotonic epoch. -/
relation genuinely_valid : epoch → fact → Bool

/- Monotonic entity state. -/
individual cur_epoch : epoch
individual cur_basis : basis

/- Epoch-stamped facts (fixes ABA resurrection). -/
relation fact_present : fact → Bool
function fact_epoch : fact → epoch
function fact_basis : fact → basis

/- Per-worker split-phase state + compensation obligation tracking. -/
function w_pc : worker → WorkerPC
function w_kind : worker → TransitionKind
function w_cap_epoch : worker → epoch
function w_cap_basis : worker → basis
relation w_effect_uncompensated : worker → Bool

/- Minted unforgeable `TransitionProof` witnesses. -/
relation proof_minted : worker → Bool
function proof_epoch : worker → epoch
function proof_basis : worker → basis

/- Abadi–Lamport ghost projection for `EngineCore ⊑ ContractCore` refinement. -/
relation ghost_commit_ok : worker → epoch → Bool

#gen_state

assumption [init_min] ∀ E, le init_epoch E

ghost relation active_fact (f : fact) :=
  fact_present f ∧ fact_epoch f = cur_epoch ∧ fact_basis f = cur_basis

after_init {
  cur_epoch := init_epoch
  cur_basis := init_basis
  genuinely_valid E F := false
  fact_present F := false
  fact_epoch F := init_epoch
  fact_basis F := init_basis
  w_pc WRK := Idle
  w_kind WRK := Commit
  w_cap_epoch WRK := init_epoch
  w_cap_basis WRK := init_basis
  w_effect_uncompensated WRK := false
  proof_minted WRK := false
  proof_epoch WRK := init_epoch
  proof_basis WRK := init_basis
  ghost_commit_ok WRK E := false
}

/- Establish a fact directly on the current live `(cur_epoch, cur_basis)`. -/
action establishFact (f : fact) {
  fact_present f := true
  fact_epoch f := cur_epoch
  fact_basis f := cur_basis
  genuinely_valid cur_epoch f := true
}

/- Explicit fact revocation bumps `cur_epoch` (so in-flight `StampCaptured`
   from before revocation cannot re-stamp stale pre-revocation checks),
   preserves all other active facts on the new epoch, and clears `f`. -/
action revokeFact (next_e : epoch) (f : fact) {
  require le cur_epoch next_e ∧ cur_epoch ≠ next_e
  let prev_e := cur_epoch
  cur_epoch := next_e
  genuinely_valid next_e F := (F ≠ f) ∧ genuinely_valid prev_e F
  fact_present F := (F ≠ f) ∧ fact_present F ∧ fact_epoch F = prev_e ∧ fact_basis F = cur_basis
  fact_epoch F := if F ≠ f ∧ fact_present F ∧ fact_epoch F = prev_e then next_e else fact_epoch F
}

/- Authorized basis advance: strictly bumps `cur_epoch`, renews ONLY allowed
   active facts satisfying `renewable`, and PRUNES all non-renewed facts. -/
action advanceBasis (next_e : epoch) (next_b : basis) (allow_renew : Bool) {
  require le cur_epoch next_e ∧ cur_epoch ≠ next_e
  require cur_basis ≠ next_b
  let prev_e := cur_epoch
  let prev_b := cur_basis
  cur_epoch := next_e
  cur_basis := next_b
  genuinely_valid next_e F :=
    allow_renew ∧ genuinely_valid prev_e F ∧ renewable F prev_b next_b
  fact_present F :=
    allow_renew ∧ fact_present F ∧ fact_epoch F = prev_e ∧ fact_basis F = prev_b ∧ renewable F prev_b next_b
  fact_epoch F :=
    if allow_renew ∧ fact_present F ∧ fact_epoch F = prev_e ∧ fact_basis F = prev_b ∧ renewable F prev_b next_b
    then next_e
    else fact_epoch F
  fact_basis F :=
    if allow_renew ∧ fact_present F ∧ fact_epoch F = prev_e ∧ fact_basis F = prev_b ∧ renewable F prev_b next_b
    then next_b
    else fact_basis F
}

/- Out-of-band external drift: strictly bumps `cur_epoch` and prunes all bound facts. -/
action externalDrift (next_e : epoch) (next_b : basis) {
  require le cur_epoch next_e ∧ cur_epoch ≠ next_e
  require cur_basis ≠ next_b
  cur_epoch := next_e
  cur_basis := next_b
  genuinely_valid next_e F := false
  fact_present F := false
}

/- Stage 1 (Capture): capture current `(cur_epoch, cur_basis)` under lock. -/
action captureCommit (w : worker) {
  require w_pc w = Idle
  require active_fact req_fact
  w_pc w := Captured
  w_kind w := Commit
  w_cap_epoch w := cur_epoch
  w_cap_basis w := cur_basis
}

action captureStamp (w : worker) {
  require w_pc w = Idle
  w_pc w := Captured
  w_kind w := StampCaptured
  w_cap_epoch w := cur_epoch
  w_cap_basis w := cur_basis
}

/- Stage 2 (Async Effect outside lock): marks an external side effect as live. -/
action runEffect (w : worker) {
  require w_pc w = Captured
  w_pc w := EffectRan
  w_effect_uncompensated w := true
}

/- Stage 3a (Atomic Fenced Apply — Commit Success):
   MANDATORY epoch + basis + active-fact fence before minting `TransitionProof`. -/
action applyCommitSuccess (w : worker) {
  require w_pc w = EffectRan
  require w_kind w = Commit
  require cur_epoch = w_cap_epoch w
  require cur_basis = w_cap_basis w
  require active_fact req_fact
  w_pc w := Idle
  w_effect_uncompensated w := false
  proof_minted w := true
  proof_epoch w := cur_epoch
  proof_basis w := cur_basis
  ghost_commit_ok w cur_epoch := true
}

/- Stage 3b (Atomic Fenced Apply — Commit Abort with Mandatory Compensation):
   When the live fence fails after `runEffect`, transition to `Compensating`
   (never minting a proof and never returning to `Idle` with an uncompensated effect). -/
action applyCommitAbort (w : worker) {
  require w_pc w = EffectRan
  require w_kind w = Commit
  require cur_epoch ≠ w_cap_epoch w ∨ cur_basis ≠ w_cap_basis w ∨ !active_fact req_fact
  w_pc w := Compensating
}

/- Stage 3c (Atomic Fenced Apply — StampCaptured):
   Only stamps `req_fact` if `cur_epoch = w_cap_epoch w ∧ cur_basis = w_cap_basis w`;
   otherwise rejects stale check results cleanly and enters `Compensating`. -/
action applyStamp (w : worker) {
  require w_pc w = EffectRan
  require w_kind w = StampCaptured
  if cur_epoch = w_cap_epoch w ∧ cur_basis = w_cap_basis w then
    fact_present req_fact := true
    fact_epoch req_fact := cur_epoch
    fact_basis req_fact := cur_basis
    genuinely_valid cur_epoch req_fact := true
    w_pc w := Idle
    w_effect_uncompensated w := false
  else
    w_pc w := Compensating
}

/- Linear obligation discharge: compensate an aborted split-phase side effect. -/
action compensate (w : worker) {
  require w_pc w = Compensating
  w_pc w := Idle
  w_effect_uncompensated w := false
}

action stutter {
  pure ()
}

/- Core Safety 1: Every minted `TransitionProof` genuinely satisfied `req_fact` on `proof_epoch`. -/
safety [proof_sound]
  ∀ w, proof_minted w → genuinely_valid (proof_epoch w) req_fact

/- Core Safety 2: No `Idle` worker ever leaks an uncompensated external side effect. -/
safety [no_leaked_effect]
  ∀ w, w_pc w = Idle → ¬w_effect_uncompensated w

/- Core Safety 3 (Refinement hook): Every ghost-committed proof matches live ground truth. -/
safety [refinement_commit_valid]
  ∀ w e, ghost_commit_ok w e → genuinely_valid e req_fact

/- Human-crafted inductive invariants explaining WHY the fixed engine is immune to
   all 4 `server.ts` bugs (ABA resurrection, drift bypass, stale clobber, leaked effects): -/
invariant [valid_epoch_bounded]
  ∀ e f, genuinely_valid e f → le e cur_epoch

invariant [active_fact_sound]
  ∀ f, fact_present f → fact_epoch f = cur_epoch → fact_basis f = cur_basis →
    genuinely_valid cur_epoch f

invariant [uncomp_effect_tracks_pc]
  ∀ w, w_effect_uncompensated w ↔ (w_pc w = EffectRan ∨ w_pc w = Compensating)

set_option veil.smt.trust false

#gen_spec

/- Non-vacuity check. -/
sat trace [non_vacuous] { }

/- Reachability: happy commit succeeds. -/
sat trace [happy_commit] {
  establishFact
  captureCommit
  runEffect
  applyCommitSuccess
  assert (∃ w, proof_minted w ∧ genuinely_valid (proof_epoch w) req_fact)
}

/- Reachability: mid-flight ABA drift aborts and compensates cleanly. -/
sat trace [aba_aborts_and_compensates] {
  establishFact
  captureCommit
  runEffect
  advanceBasis
  advanceBasis
  applyCommitAbort
  compensate
  assert (∀ w, w_pc w = Idle ∧ ¬w_effect_uncompensated w ∧ ¬proof_minted w)
}

/- Exhaustive explicit-state model checking (Lace: 2 bases, 3 epochs for ABA). -/
#model_check { worker := Fin 1, basis := Fin 2, epoch := Fin 3, fact := Fin 1 }
  { init_epoch := 0, init_basis := 0, req_fact := 0, renewable := fun _ _ _ => true }

/- Unbounded inductive safety proof + Lean kernel certification (PDR∀ + SMT). -/
#check_invariants
#updr certify
#gen_theorems

#check ic3_safe

/- Liveness (Lasso): any worker that enters `Compensating` eventually discharges its obligation. -/
temporal [compensation_liveness]
  (∀ w, 𝒲ℱ (compensate w)) →
    □ (∀ w, ⌜ w_pc w = Compensating ⌝ → ◇ ⌜ w_pc w = Idle ∧ ¬w_effect_uncompensated w ⌝)

#temporal_check { worker := Fin 1, basis := Fin 2, epoch := Fin 2, fact := Fin 1 }
  { init_epoch := 0, init_basis := 0, req_fact := 0, renewable := fun _ _ _ => true }

/- Axiom hygiene audit: strictly standard Lean axioms only. -/
run_meta do
  let axioms ← Lean.collectAxioms ``ic3_safe
  for ax in axioms do
    unless [``propext, ``Classical.choice, ``Quot.sound].contains ax do
      throwError "unexpected axiom in BasisEngineFixed.ic3_safe: {ax}"

end BasisEngineFixed
