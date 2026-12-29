module

public import Veil

/-! # BasisEngineBuggy — Faithful Model of Current `src/protocol/server.ts`

Models the concurrent split-phase (`capture → async effect → atomic apply`)
server protocol engine with the exact design defects verified in
`src/protocol/server.ts`:
1. `StampedFact` tracks only `fact_basis : fact → basis` (no monotonic epoch),
   and `applyBasisAdvance` leaves unrenewed facts in storage (`server.ts:1047-1074`),
   causing silent stale-fact resurrection on `A → B → A` basis reverts.
2. `abortOnExternalBasisDrift` compares only `cur_basis = cap_basis w`
   (`server.ts:1563-1575`), missing concurrent `A → B → A` transitions.
3. Delayed `stampFactsWith: "captured"` (`server.ts:1724-1731`) compares only
   `basisId` strings, allowing epoch-1 effects to overwrite epoch-3 facts on `A`.
4. Default `requireLiveFence = false` (`server.ts:483, 1589-1635`) mints an
   unforgeable `TransitionProof` claiming `req_fact` holds on `cur_basis`
   without re-verifying live preconditions.

Lace `#model_check` (guarded by `#guard_msgs`) and the named `sat trace` queries
below mechanically demonstrate all four failure modes.
-/

veil module BasisEngineBuggy

type worker
type basis
type epoch
type fact

instantiate ord : TotalOrder epoch
open TotalOrder

enum WorkerPC = {
  Idle,
  InFlight
}

enum TransitionKind = {
  CommitDefault,
  CommitFenced,
  StampCaptured
}

immutable individual init_epoch : epoch
immutable individual init_basis : basis
immutable individual req_fact : fact
immutable relation renewable : fact → basis → basis → Bool

/- Ground-truth world validity: tracks which facts genuinely hold on each
   monotonic basis epoch (either freshly established on that epoch, or validly
   renewed across an authorized transition). Never resurrects on `A → B → A`. -/
relation genuinely_valid : epoch → fact → Bool

/- Stored entity state (mirroring `ProtocolRecord` in `server.ts:88-96`). -/
individual cur_epoch : epoch
individual cur_basis : basis

/- Stored facts (mirroring `StampedFact` in `server.ts:71-76`: NO epoch!). -/
relation fact_present : fact → Bool
function fact_basis : fact → basis

/- Per-worker split-phase capture state. -/
function w_pc : worker → WorkerPC
function w_kind : worker → TransitionKind
function w_cap_basis : worker → basis
function w_cap_epoch : worker → epoch

/- Minted unforgeable `TransitionProof` records (mirroring `server.ts:1626-1635`). -/
relation proof_minted : worker → Bool
function proof_epoch : worker → epoch
function proof_basis : worker → basis

#gen_state

assumption [init_min] ∀ E, le init_epoch E

/- Mirrors `activeFactsOf` (`server.ts:1025-1037`): checks `basisId` string ONLY! -/
ghost relation active_fact (f : fact) :=
  fact_present f ∧ fact_basis f = cur_basis

after_init {
  cur_epoch := init_epoch
  cur_basis := init_basis
  genuinely_valid E F := false
  fact_present F := false
  fact_basis F := init_basis
  w_pc WRK := Idle
  w_kind WRK := CommitFenced
  w_cap_basis WRK := init_basis
  w_cap_epoch WRK := init_epoch
  proof_minted WRK := false
  proof_epoch WRK := init_epoch
  proof_basis WRK := init_basis
}

/- Atomic fact establishment on the live basis (e.g. synchronous check pass). -/
action establishFact (f : fact) {
  fact_present f := true
  fact_basis f := cur_basis
  genuinely_valid cur_epoch f := true
}

/- Mirrors `applyBasisAdvanceToFacts` (`server.ts:1039-1074`):
   advances `cur_epoch` and `cur_basis`, renews allowed facts, and leaves
   unrenewed facts sitting in `fact_present`/`fact_basis` stamped on the old basis. -/
action advanceBasis (next_e : epoch) (next_b : basis) (allow_renew : Bool) {
  require le cur_epoch next_e ∧ cur_epoch ≠ next_e
  require cur_basis ≠ next_b
  let prev_e := cur_epoch
  let prev_b := cur_basis
  cur_epoch := next_e
  cur_basis := next_b
  -- Ground-truth validity only carries over if genuinely valid AND renewed.
  genuinely_valid next_e F :=
    allow_renew ∧ genuinely_valid prev_e F ∧ renewable F prev_b next_b
  -- Buggy storage: renews matching facts, but LEAVES unrenewed stale facts intact!
  fact_basis F :=
    if allow_renew ∧ fact_present F ∧ fact_basis F = prev_b ∧ renewable F prev_b next_b
    then next_b
    else fact_basis F
}

/- Out-of-band external world drift (`observeLiveBasis` at `server.ts:1082-1102`).
   Advances basis without renewing any facts, leaving old `fact_basis` intact. -/
action externalDrift (next_e : epoch) (next_b : basis) {
  require le cur_epoch next_e ∧ cur_epoch ≠ next_e
  require cur_basis ≠ next_b
  cur_epoch := next_e
  cur_basis := next_b
  genuinely_valid next_e F := false
}

/- Capture stage for a commit transition requiring `req_fact`. -/
action captureCommit (w : worker) (use_live_fence : Bool) {
  require w_pc w = Idle
  require active_fact req_fact
  w_pc w := InFlight
  w_kind w := if use_live_fence then CommitFenced else CommitDefault
  w_cap_basis w := cur_basis
  w_cap_epoch w := cur_epoch
}

/- Capture stage for an async fact-establishing transition (`stampFactsWith: "captured"`). -/
action captureStamp (w : worker) {
  require w_pc w = Idle
  w_pc w := InFlight
  w_kind w := StampCaptured
  w_cap_basis w := cur_basis
  w_cap_epoch w := cur_epoch
}

/- BUG #4 (`server.ts:483, 1589-1635`): default `requireLiveFence` is false,
   so `apply` skips live precondition verification yet STILL mints a live
   `TransitionProof` claiming `req_fact` holds on `cur_basis`! -/
action applyCommitDefault (w : worker) {
  require w_pc w = InFlight
  require w_kind w = CommitDefault
  w_pc w := Idle
  proof_minted w := true
  proof_epoch w := cur_epoch
  proof_basis w := cur_basis
}

/- BUG #1 & #2 (`server.ts:1032, 1563-1575`): even WITH `requireLiveFence` and
   `abortOnExternalBasisDrift`, checking only `cur_basis = w_cap_basis w` and
   `active_fact req_fact` misses `A → B → A` ABA resurrection! -/
action applyCommitFenced (w : worker) {
  require w_pc w = InFlight
  require w_kind w = CommitFenced
  require cur_basis = w_cap_basis w
  require active_fact req_fact
  w_pc w := Idle
  proof_minted w := true
  proof_epoch w := cur_epoch
  proof_basis w := cur_basis
}

/- BUG #3 (`server.ts:1724-1731`): delayed effect from epoch-1 `A` stamps onto
   epoch-3 `A` because `targetBasisId = cur_basis` passes the string-only guard. -/
action applyStampCaptured (w : worker) {
  require w_pc w = InFlight
  require w_kind w = StampCaptured
  w_pc w := Idle
  let target_b := w_cap_basis w
  if !(target_b ≠ cur_basis ∧ fact_present req_fact ∧ fact_basis req_fact = cur_basis) then
    fact_present req_fact := true
    fact_basis req_fact := target_b
    -- Ground truth only holds if this worker captured on the CURRENT epoch!
    if w_cap_epoch w = cur_epoch then
      genuinely_valid cur_epoch req_fact := true
}

/- Core Safety Property: every minted `TransitionProof` MUST correspond to a
   `req_fact` that genuinely holds on `proof_epoch` (not drifted, not ABA-resurrected). -/
safety [proof_sound]
  ∀ w, proof_minted w → genuinely_valid (proof_epoch w) req_fact

set_option veil.smt.trust false

#gen_spec

/- Non-vacuity check: initial assumptions are satisfiable. -/
sat trace [non_vacuous] { }

/- Bug 4 witness: default `requireLiveFence = false` mints unsound proof after drift. -/
sat trace [bug_default_no_live_fence] {
  establishFact
  captureCommit
  externalDrift
  applyCommitDefault
  assert (∃ w, proof_minted w ∧ ¬genuinely_valid (proof_epoch w) req_fact)
}

/- Bug 1 & 2 witness: `A → B → A` ABA resurrection defeats even `applyCommitFenced`! -/
sat trace [bug_aba_resurrection_fenced] {
  establishFact
  advanceBasis
  advanceBasis
  captureCommit
  applyCommitFenced
  assert (∃ w, proof_minted w ∧ ¬genuinely_valid (proof_epoch w) req_fact)
}

/- Bug 3 witness: delayed epoch-1 `captureStamp` on `A` clobbers epoch-3 `A` and fools fenced commit! -/
sat trace [bug_delayed_stamp_clobber] {
  captureStamp
  advanceBasis
  advanceBasis
  applyStampCaptured
  captureCommit
  applyCommitFenced
  assert (∃ w, proof_minted w ∧ ¬genuinely_valid (proof_epoch w) req_fact)
}

/- Explicit-state model checking (Lace): asserts a concrete violation is caught! -/
/-- error: ❌ Violation: safety_failure (violates: proof_sound) -/
#guard_msgs (substring := true) in
#model_check { worker := Fin 1, basis := Fin 2, epoch := Fin 3, fact := Fin 1 }
  { init_epoch := 0, init_basis := 0, req_fact := 0, renewable := fun _ _ _ => false }

end BasisEngineBuggy
