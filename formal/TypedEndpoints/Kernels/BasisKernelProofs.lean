import TypedEndpoints.KernelIR.Eval
import TypedEndpoints.KernelIR.EvalLemmas
import TypedEndpoints.Kernels.BasisKernelSpec
import TypedEndpoints.Kernels.BasisKernelIR
import TypedEndpoints.ContractCore.Protocol
import TypedEndpoints.EngineCore.BasisEngineFixed
import TypedEndpoints.EngineCore.Refinement

/-! # Kernels.BasisKernelProofs — Universal IR Equivalence & Refinement Proofs

Machine-checked Lean 4 kernel proofs (standard axioms `propext`, `Classical.choice`,
`Quot.sound` only; zero `sorry`) closing the end-to-end trust chain for `BasisKernel`:

1. **Universal IR Equivalence (all 13 exported functions):**
   `∀ inp, evalModuleFn basisModule fn (enc inp) = .ok (enc (BasisKernelSpec.fn inp))`
   proved universally over all symbolic strings, integers, and lists via
   `KernelIR.EvalLemmas`'s compositional `evalExprWith_*` lemmas.
2. **`BasisEngineFixed` Refinement (`epoch := Nat`, `init_epoch := 0` — non-vacuous!):**
   - Strictly monotonic `basis_epoch` (`0 ≤ basis_epoch`) & ABA non-resurrection
   - Bound revocation epoch bump (even on absent facts) & delayed `Captured` stamp immunity
   - Mandatory live fence soundness before proof minting
   - Explicit `Nat` instantiation of `BasisEngineFixed.Theory` (`init_min` proved!)
3. **`ContractCore.Protocol` Refinement:**
   - `(CommitKey × Op)` exact idempotent replay & cross-op mismatch rejection
   - Deterministic `evaluateAbandon` obligation drain (`ContractCore.isCleanlyClosed`)
4. **Standalone Hardening Theorems:**
   - `inFlightRevision` rollback non-clobber (including against `evaluateAbandon`)
   - `rebasedBasisFromEffect` abort isolation (zero speculative leakage, real live drift preserved)
   - `bound_to_basis = false` preservation across arbitrary basis advances
-/

namespace TypedEndpoints.Kernels.BasisKernelProofs

open TypedEndpoints.KernelIR
open TypedEndpoints.Kernels.BasisKernelSpec
open TypedEndpoints.Kernels.BasisKernelIR

/-! ## 1. Canonical `toKVal` Encoders -/

def encOptInt : Option Int → KVal
  | none => .none
  | some n => .some (.int n)

def encOptStr : Option String → KVal
  | none => .none
  | some s => .some (.str s)

def encStrList (xs : List String) : KVal :=
  .listVal (xs.map KVal.str)

def encStampMode : StampMode → KVal
  | .Captured => .enumVal "StampMode" "Captured"
  | .Next => .enumVal "StampMode" "Next"

def encFactOrigin : FactOrigin → KVal
  | .KeepExisting => .enumVal "FactOrigin" "KeepExisting"
  | .Renewed => .enumVal "FactOrigin" "Renewed"
  | .SetCaptured => .enumVal "FactOrigin" "SetCaptured"
  | .SetNext => .enumVal "FactOrigin" "SetNext"

def encDriftPolicy : DriftPolicy → KVal
  | .AllowDrift => .enumVal "DriftPolicy" "AllowDrift"
  | .AbortOnDrift => .enumVal "DriftPolicy" "AbortOnDrift"

def encRenewalOrigin : RenewalOrigin → KVal
  | .PreSync => .enumVal "RenewalOrigin" "PreSync"
  | .Working => .enumVal "RenewalOrigin" "Working"

def encLedgerLookupStatus : LedgerLookupStatus → KVal
  | .Absent => .enumVal "LedgerLookupStatus" "Absent"
  | .Replay => .enumVal "LedgerLookupStatus" "Replay"
  | .OpMismatch => .enumVal "LedgerLookupStatus" "OpMismatch"

def encCreateDecisionKind : CreateDecisionKind → KVal
  | .CommitCreate => .enumVal "CreateDecisionKind" "CommitCreate"
  | .ReplayLedger => .enumVal "CreateDecisionKind" "ReplayLedger"
  | .ConflictExists => .enumVal "CreateDecisionKind" "ConflictExists"
  | .ConflictIdempotencyMismatch => .enumVal "CreateDecisionKind" "ConflictIdempotencyMismatch"
  | .ConflictMintedBasisMismatch => .enumVal "CreateDecisionKind" "ConflictMintedBasisMismatch"
  | .Refused => .enumVal "CreateDecisionKind" "Refused"

def encCaptureDecisionKind : CaptureDecisionKind → KVal
  | .Proceed => .enumVal "CaptureDecisionKind" "Proceed"
  | .ReplayLedger => .enumVal "CaptureDecisionKind" "ReplayLedger"
  | .MissingEntity => .enumVal "CaptureDecisionKind" "MissingEntity"
  | .ConflictIdempotencyMismatch => .enumVal "CaptureDecisionKind" "ConflictIdempotencyMismatch"
  | .ConflictBasisChanged => .enumVal "CaptureDecisionKind" "ConflictBasisChanged"
  | .ConflictInvalidPhase => .enumVal "CaptureDecisionKind" "ConflictInvalidPhase"
  | .MissingFact => .enumVal "CaptureDecisionKind" "MissingFact"

def encFenceDecisionKind : FenceDecisionKind → KVal
  | .ReadyToApply => .enumVal "FenceDecisionKind" "ReadyToApply"
  | .ReplayAndCompensate => .enumVal "FenceDecisionKind" "ReplayAndCompensate"
  | .MissingEntity => .enumVal "FenceDecisionKind" "MissingEntity"
  | .ConflictIdempotencyMismatch => .enumVal "FenceDecisionKind" "ConflictIdempotencyMismatch"
  | .ConflictBasisChanged => .enumVal "FenceDecisionKind" "ConflictBasisChanged"
  | .ConflictInvalidPhase => .enumVal "FenceDecisionKind" "ConflictInvalidPhase"
  | .MissingFact => .enumVal "FenceDecisionKind" "MissingFact"

def encCommitDecisionKind : CommitDecisionKind → KVal
  | .Committed => .enumVal "CommitDecisionKind" "Committed"
  | .ReplayAndCompensate => .enumVal "CommitDecisionKind" "ReplayAndCompensate"
  | .ConflictIdempotencyMismatch => .enumVal "CommitDecisionKind" "ConflictIdempotencyMismatch"
  | .MissingObligation => .enumVal "CommitDecisionKind" "MissingObligation"

def encFactSlot (s : FactSlot) : KVal :=
  .structVal "FactSlot" [
    ("name", .str s.name),
    ("bound_to_basis", .bool s.bound_to_basis),
    ("basis_id", .str s.basis_id),
    ("basis_epoch", encOptInt s.basis_epoch),
    ("origin", encFactOrigin s.origin)
  ]

def encFactSpecInput (s : FactSpecInput) : KVal :=
  .structVal "FactSpecInput" [
    ("name", .str s.name),
    ("bound_to_basis", .bool s.bound_to_basis)
  ]

def encLedgerEntry (e : LedgerEntry) : KVal :=
  .structVal "LedgerEntry" [
    ("commit_key", .str e.commit_key),
    ("step_name", .str e.step_name)
  ]

def encBasisState (st : BasisState) : KVal :=
  .structVal "BasisState" [
    ("revision", .int st.revision),
    ("phase", .str st.phase),
    ("basis_id", .str st.basis_id),
    ("basis_epoch", .int st.basis_epoch),
    ("facts", .listVal (st.facts.map encFactSlot)),
    ("ledger", .listVal (st.ledger.map encLedgerEntry)),
    ("open_obls", encStrList st.open_obls)
  ]

def encOptBasisState : Option BasisState → KVal
  | none => .none
  | some st => .some (encBasisState st)

def encActiveFactsInput (i : ActiveFactsInput) : KVal :=
  .structVal "ActiveFactsInput" [
    ("basis_id", .str i.basis_id),
    ("basis_epoch", .int i.basis_epoch),
    ("facts", .listVal (i.facts.map encFactSlot))
  ]

def encLookupLedgerInput (i : LookupLedgerInput) : KVal :=
  .structVal "LookupLedgerInput" [
    ("ledger", .listVal (i.ledger.map encLedgerEntry)),
    ("commit_key", encOptStr i.commit_key),
    ("step_name", .str i.step_name)
  ]

def encLookupLedgerOutput (o : LookupLedgerOutput) : KVal :=
  .structVal "LookupLedgerOutput" [
    ("status", encLedgerLookupStatus o.status),
    ("matched_step", encOptStr o.matched_step)
  ]

def encAppendLedgerInput (i : AppendLedgerInput) : KVal :=
  .structVal "AppendLedgerInput" [
    ("ledger", .listVal (i.ledger.map encLedgerEntry)),
    ("commit_key", encOptStr i.commit_key),
    ("step_name", .str i.step_name),
    ("max_entries", encOptInt i.max_entries)
  ]

def encAdvanceBasisInput (i : AdvanceBasisInput) : KVal :=
  .structVal "AdvanceBasisInput" [
    ("basis_id", .str i.basis_id),
    ("basis_epoch", .int i.basis_epoch),
    ("facts", .listVal (i.facts.map encFactSlot)),
    ("next_basis_id", .str i.next_basis_id),
    ("renewed_facts", encStrList i.renewed_facts)
  ]

def encAdvanceBasisOutput (o : AdvanceBasisOutput) : KVal :=
  .structVal "AdvanceBasisOutput" [
    ("basis_id", .str o.basis_id),
    ("basis_epoch", .int o.basis_epoch),
    ("facts", .listVal (o.facts.map encFactSlot)),
    ("changed", .bool o.changed)
  ]

def encRevokeFactsInput (i : RevokeFactsInput) : KVal :=
  .structVal "RevokeFactsInput" [
    ("basis_id", .str i.basis_id),
    ("basis_epoch", .int i.basis_epoch),
    ("facts", .listVal (i.facts.map encFactSlot)),
    ("basis_already_advanced", .bool i.basis_already_advanced),
    ("revoke_specs", .listVal (i.revoke_specs.map encFactSpecInput))
  ]

def encRevokeFactsOutput (o : RevokeFactsOutput) : KVal :=
  .structVal "RevokeFactsOutput" [
    ("basis_epoch", .int o.basis_epoch),
    ("facts", .listVal (o.facts.map encFactSlot)),
    ("bumped_epoch", .bool o.bumped_epoch)
  ]

def encStampFactsInput (i : StampFactsInput) : KVal :=
  .structVal "StampFactsInput" [
    ("facts", .listVal (i.facts.map encFactSlot)),
    ("set_facts", .listVal (i.set_facts.map encFactSpecInput)),
    ("stamp_mode", encStampMode i.stamp_mode),
    ("target_basis_id", .str i.target_basis_id),
    ("target_basis_epoch", .int i.target_basis_epoch),
    ("live_basis_id", .str i.live_basis_id),
    ("live_basis_epoch", .int i.live_basis_epoch)
  ]

def encPlanRenewalInput (i : PlanRenewalInput) : KVal :=
  .structVal "PlanRenewalInput" [
    ("pre_sync_basis_id", .str i.pre_sync_basis_id),
    ("pre_sync_basis_epoch", .int i.pre_sync_basis_epoch),
    ("pre_sync_facts", .listVal (i.pre_sync_facts.map encFactSlot)),
    ("working_basis_id", .str i.working_basis_id),
    ("working_basis_epoch", .int i.working_basis_epoch),
    ("working_facts", .listVal (i.working_facts.map encFactSlot)),
    ("captured_basis_id", .str i.captured_basis_id),
    ("captured_basis_epoch", .int i.captured_basis_epoch),
    ("has_next_basis", .bool i.has_next_basis),
    ("next_basis_id", .str i.next_basis_id),
    ("allow_fact_renewal", encStrList i.allow_fact_renewal)
  ]

def encPlanRenewalOutput (o : PlanRenewalOutput) : KVal :=
  .structVal "PlanRenewalOutput" [
    ("origin", encRenewalOrigin o.origin),
    ("eligible_facts", encStrList o.eligible_facts)
  ]

def encCreateEvalInput (i : CreateEvalInput) : KVal :=
  .structVal "CreateEvalInput" [
    ("existing", encOptBasisState i.existing),
    ("step_name", .str i.step_name),
    ("commit_key", encOptStr i.commit_key),
    ("max_ledger_entries", encOptInt i.max_ledger_entries),
    ("when_refusal", encOptStr i.when_refusal),
    ("created_phase", .str i.created_phase),
    ("created_basis_id", .str i.created_basis_id),
    ("minted_basis_id", encOptStr i.minted_basis_id),
    ("initial_facts", .listVal (i.initial_facts.map encFactSpecInput)),
    ("initial_open_obls", encStrList i.initial_open_obls)
  ]

def encCreateEvalOutput (o : CreateEvalOutput) : KVal :=
  .structVal "CreateEvalOutput" [
    ("kind", encCreateDecisionKind o.kind),
    ("next_state", encOptBasisState o.next_state),
    ("matched_step", encOptStr o.matched_step)
  ]

def encCaptureEvalInput (i : CaptureEvalInput) : KVal :=
  .structVal "CaptureEvalInput" [
    ("existing", encOptBasisState i.existing),
    ("step_name", .str i.step_name),
    ("commit_key", encOptStr i.commit_key),
    ("observed_basis_id", encOptStr i.observed_basis_id),
    ("drift_policy", encDriftPolicy i.drift_policy),
    ("allowed_phases", encStrList i.allowed_phases),
    ("required_facts", encStrList i.required_facts),
    ("in_flight_phase", encOptStr i.in_flight_phase)
  ]

def encCaptureEvalOutput (o : CaptureEvalOutput) : KVal :=
  .structVal "CaptureEvalOutput" [
    ("kind", encCaptureDecisionKind o.kind),
    ("persisted_state", encOptBasisState o.persisted_state),
    ("captured_state", encOptBasisState o.captured_state),
    ("entered_in_flight", .bool o.entered_in_flight),
    ("pre_in_flight_phase", encOptStr o.pre_in_flight_phase),
    ("in_flight_revision", encOptInt o.in_flight_revision),
    ("missing_fact", encOptStr o.missing_fact),
    ("missing_fact_stale_basis", encOptStr o.missing_fact_stale_basis),
    ("matched_step", encOptStr o.matched_step),
    ("drifted", .bool o.drifted)
  ]

def encRestoreInFlightInput (i : RestoreInFlightInput) : KVal :=
  .structVal "RestoreInFlightInput" [
    ("current", encOptBasisState i.current),
    ("in_flight_phase", encOptStr i.in_flight_phase),
    ("pre_in_flight_phase", encOptStr i.pre_in_flight_phase),
    ("in_flight_revision", encOptInt i.in_flight_revision),
    ("observed_basis_id", encOptStr i.observed_basis_id)
  ]

def encRestoreInFlightOutput (o : RestoreInFlightOutput) : KVal :=
  .structVal "RestoreInFlightOutput" [
    ("next_state", encOptBasisState o.next_state),
    ("restored", .bool o.restored),
    ("drifted", .bool o.drifted)
  ]

def encFenceApplyInput (i : FenceApplyInput) : KVal :=
  .structVal "FenceApplyInput" [
    ("existing", encOptBasisState i.existing),
    ("step_name", .str i.step_name),
    ("commit_key", encOptStr i.commit_key),
    ("captured_basis_id", .str i.captured_basis_id),
    ("captured_basis_epoch", .int i.captured_basis_epoch),
    ("in_flight_phase", encOptStr i.in_flight_phase),
    ("pre_in_flight_phase", encOptStr i.pre_in_flight_phase),
    ("in_flight_revision", encOptInt i.in_flight_revision),
    ("drift_policy", encDriftPolicy i.drift_policy),
    ("allowed_phases", encStrList i.allowed_phases),
    ("required_facts", encStrList i.required_facts),
    ("projected_basis_id", encOptStr i.projected_basis_id),
    ("projected_renewed_facts", encStrList i.projected_renewed_facts),
    ("projected_set_facts", .listVal (i.projected_set_facts.map encFactSpecInput)),
    ("observed_basis_id", encOptStr i.observed_basis_id)
  ]

def encFenceApplyOutput (o : FenceApplyOutput) : KVal :=
  .structVal "FenceApplyOutput" [
    ("kind", encFenceDecisionKind o.kind),
    ("working_state", encOptBasisState o.working_state),
    ("pre_sync_state", encOptBasisState o.pre_sync_state),
    ("abort_state", encOptBasisState o.abort_state),
    ("drifted", .bool o.drifted),
    ("did_speculative_projection", .bool o.did_speculative_projection),
    ("projected_basis_changed", .bool o.projected_basis_changed),
    ("missing_fact", encOptStr o.missing_fact),
    ("missing_fact_stale_basis", encOptStr o.missing_fact_stale_basis),
    ("matched_step", encOptStr o.matched_step)
  ]

def encCommitApplyInput (i : CommitApplyInput) : KVal :=
  .structVal "CommitApplyInput" [
    ("pre_sync_state", encBasisState i.pre_sync_state),
    ("working_state", encBasisState i.working_state),
    ("captured_basis_id", .str i.captured_basis_id),
    ("captured_basis_epoch", .int i.captured_basis_epoch),
    ("projected_basis_changed", .bool i.projected_basis_changed),
    ("drifted", .bool i.drifted),
    ("step_name", .str i.step_name),
    ("commit_key", encOptStr i.commit_key),
    ("max_ledger_entries", encOptInt i.max_ledger_entries),
    ("next_phase", encOptStr i.next_phase),
    ("next_basis_id", encOptStr i.next_basis_id),
    ("renewed_facts", encStrList i.renewed_facts),
    ("revoke_specs", .listVal (i.revoke_specs.map encFactSpecInput)),
    ("set_facts", .listVal (i.set_facts.map encFactSpecInput)),
    ("stamp_mode", encStampMode i.stamp_mode),
    ("consume_obls", encStrList i.consume_obls),
    ("acquire_obls", encStrList i.acquire_obls)
  ]

def encCommitApplyOutput (o : CommitApplyOutput) : KVal :=
  .structVal "CommitApplyOutput" [
    ("kind", encCommitDecisionKind o.kind),
    ("committed_state", encBasisState o.committed_state),
    ("renewal_origin", encRenewalOrigin o.renewal_origin),
    ("matched_step", encOptStr o.matched_step),
    ("missing_obl", encOptStr o.missing_obl)
  ]

def encConsumeOblsInput (i : ConsumeOblsInput) : KVal :=
  .structVal "ConsumeOblsInput" [
    ("open_obls", encStrList i.open_obls),
    ("consume_obls", encStrList i.consume_obls)
  ]

def encConsumeOblsOutput (o : ConsumeOblsOutput) : KVal :=
  .structVal "ConsumeOblsOutput" [
    ("remaining_obls", encStrList o.remaining_obls),
    ("missing_obl", encOptStr o.missing_obl)
  ]

def encAbandonEvalInput (i : AbandonEvalInput) : KVal :=
  .structVal "AbandonEvalInput" [
    ("current", encOptBasisState i.current),
    ("terminal_phase", .str i.terminal_phase)
  ]

def encAbandonEvalOutput (o : AbandonEvalOutput) : KVal :=
  .structVal "AbandonEvalOutput" [
    ("next_state", encOptBasisState o.next_state),
    ("discharged_obls", encStrList o.discharged_obls),
    ("abandoned", .bool o.abandoned)
  ]

/-! ## 2. Universal IR Equivalence Proofs (All 13 Functions via Compositional `EvalLemmas`) -/

private def basisConstEnv : KEnv := [
  ("INITIAL_REVISION", .int 1),
  ("INITIAL_EPOCH", .int 1),
  ("ZERO", .int 0),
  ("ONE", .int 1)
]

private theorem evalModuleConsts_basis : evalModuleConsts basisModule = basisConstEnv := rfl

private theorem findFn_active_fact_names :
    basisModule.fns.find? (fun f => f.name == "active_fact_names") = some fnActiveFactNames := rfl
private theorem findFn_lookup_ledger :
    basisModule.fns.find? (fun f => f.name == "lookup_ledger") = some fnLookupLedger := rfl
private theorem findFn_append_ledger :
    basisModule.fns.find? (fun f => f.name == "append_ledger") = some fnAppendLedger := rfl
private theorem findFn_advance_basis :
    basisModule.fns.find? (fun f => f.name == "advance_basis") = some fnAdvanceBasis := rfl
private theorem findFn_revoke_facts :
    basisModule.fns.find? (fun f => f.name == "revoke_facts") = some fnRevokeFacts := rfl
private theorem findFn_stamp_fact_slots :
    basisModule.fns.find? (fun f => f.name == "stamp_fact_slots") = some fnStampFactSlots := rfl
private theorem findFn_plan_renewal_candidates :
    basisModule.fns.find? (fun f => f.name == "plan_renewal_candidates") = some fnPlanRenewalCandidates := rfl
private theorem findFn_evaluate_create :
    basisModule.fns.find? (fun f => f.name == "evaluate_create") = some fnEvaluateCreate := rfl
private theorem findFn_evaluate_capture_facts :
    basisModule.fns.find? (fun f => f.name == "evaluate_capture_facts") = some fnEvaluateCaptureFacts := rfl
private theorem findFn_evaluate_capture_absent :
    basisModule.fns.find? (fun f => f.name == "evaluate_capture_absent") = some fnEvaluateCaptureAbsent := rfl
private theorem findFn_evaluate_capture :
    basisModule.fns.find? (fun f => f.name == "evaluate_capture") = some fnEvaluateCapture := rfl
private theorem findFn_evaluate_restore_in_flight :
    basisModule.fns.find? (fun f => f.name == "evaluate_restore_in_flight") = some fnEvaluateRestoreInFlight := rfl
private theorem findFn_fence_rollback_base :
    basisModule.fns.find? (fun f => f.name == "fence_rollback_base") = some fnFenceRollbackBase := rfl
private theorem findFn_fence_pre_sync :
    basisModule.fns.find? (fun f => f.name == "fence_pre_sync") = some fnFencePreSync := rfl
private theorem findFn_fence_abort_state :
    basisModule.fns.find? (fun f => f.name == "fence_abort_state") = some fnFenceAbortState := rfl
private theorem findFn_fence_post_sync :
    basisModule.fns.find? (fun f => f.name == "fence_post_sync") = some fnFencePostSync := rfl
private theorem findFn_fence_absent :
    basisModule.fns.find? (fun f => f.name == "fence_absent") = some fnFenceAbsent := rfl
private theorem findFn_evaluate_fence_apply :
    basisModule.fns.find? (fun f => f.name == "evaluate_fence_apply") = some fnEvaluateFenceApply := rfl
private theorem findFn_commit_build_facts :
    basisModule.fns.find? (fun f => f.name == "commit_build_facts") = some fnCommitBuildFacts := rfl
private theorem findFn_consume_obls :
    basisModule.fns.find? (fun f => f.name == "consume_obls") = some fnConsumeObls := rfl
private theorem findFn_commit_apply_absent :
    basisModule.fns.find? (fun f => f.name == "commit_apply_absent") = some fnCommitApplyAbsent := rfl
private theorem findFn_evaluate_commit_apply :
    basisModule.fns.find? (fun f => f.name == "evaluate_commit_apply") = some fnEvaluateCommitApply := rfl
private theorem findFn_evaluate_abandon :
    basisModule.fns.find? (fun f => f.name == "evaluate_abandon") = some fnEvaluateAbandon := rfl

private theorem kValEq_driftPolicy_Abort (p : DriftPolicy) :
    kValEq (encDriftPolicy p) (.enumVal "DriftPolicy" "AbortOnDrift") = (p == .AbortOnDrift) := by
  cases p <;> rfl

/-- Helper: evaluate `matchOption optEpoch true "fe" (fe == targetEpoch)`. -/
private theorem eval_epoch_match {ce : String → KVal → Except String KVal} {env : KEnv}
    {optExpr tgtExpr : KExpr} {oe : Option Int} {te : Int} :
    evalExprWith basisConstEnv ce env optExpr = .ok (encOptInt oe) →
    (∀ v, evalExprWith basisConstEnv ce (("fe", v) :: env) tgtExpr = .ok (.int te)) →
    evalExprWith basisConstEnv ce env (.matchOption optExpr (.litBool true) "fe" (.bin .eq (.var "fe") tgtExpr)) =
      .ok (.bool (match oe with | none => true | some fe => fe == te)) := by
  intro ho ht
  cases oe with
  | none => exact evalExprWith_matchOption_none ho rfl
  | some fe =>
    apply evalExprWith_matchOption_some ho
    exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal]) (ht (.int fe))

private theorem evalCall_active_fact_names (fuel : Nat) (inp : ActiveFactsInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "active_fact_names" (encActiveFactsInput inp) =
      .ok (encStrList (activeFactNames inp)) := by
  unfold evalCall; rw [findFn_active_fact_names]
  dsimp only [fnActiveFactNames, activeFactNames, encStrList]
  apply evalExprWith_listMap encFactSlot KVal.str (·.name)
  · apply evalExprWith_listFilter encFactSlot (isSlotActive inp.basis_id inp.basis_epoch)
    · simp [evalExprWith, lookupVal, encActiveFactsInput]
    · intro slot
      simp only [isSlotActive]
      apply evalExprWith_or
      · exact evalExprWith_not (by simp [evalExprWith, lookupVal, encFactSlot])
      · apply evalExprWith_and
        · exact evalExprWith_eq_str
            (by simp [evalExprWith, lookupVal, encFactSlot])
            (by simp [evalExprWith, lookupVal, encActiveFactsInput])
        · apply eval_epoch_match
          · simp [evalExprWith, lookupVal, encFactSlot]
          · intro _; simp [evalExprWith, lookupVal, encActiveFactsInput]
  · intro slot; simp [evalExprWith, lookupVal, encFactSlot]

theorem eval_active_fact_names (inp : ActiveFactsInput) :
    evalModuleFn basisModule "active_fact_names" (encActiveFactsInput inp) =
      .ok (encStrList (activeFactNames inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_active_fact_names basisModule.fns.length inp

private theorem evalCall_lookup_ledger (fuel : Nat) (inp : LookupLedgerInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "lookup_ledger" (encLookupLedgerInput inp) =
      .ok (encLookupLedgerOutput (lookupLedger inp)) := by
  unfold evalCall; rw [findFn_lookup_ledger]
  dsimp only [fnLookupLedger, lookupLedger]
  cases hck : inp.commit_key with
  | none =>
    apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encLookupLedgerInput, hck, encOptStr])
    simp [evalExprWith, evalFieldExprs, encLookupLedgerOutput, encLedgerLookupStatus, encOptStr]
  | some key =>
    apply evalExprWith_matchOption_some (v := .str key)
      (by simp [evalExprWith, lookupVal, encLookupLedgerInput, hck, encOptStr])
    have hFind := evalExprWith_listFind (c := basisConstEnv)
      (ce := evalCall basisConstEnv basisModule.fns fuel)
      (env := [("key", .str key), ("inp", encLookupLedgerInput inp)])
      (xs := .field (.var "inp") "ledger") (binder := "entry")
      (pred := .bin .eq (.field (.var "entry") "commit_key") (.var "key"))
      encLedgerEntry (fun e => e.commit_key == key) (ls := inp.ledger)
      (by simp [evalExprWith, lookupVal, encLookupLedgerInput])
      (fun e => evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encLedgerEntry]) (by simp [evalExprWith, lookupVal]))
    cases hres : inp.ledger.find? (fun e => e.commit_key == key) with
    | none =>
      rw [hres] at hFind
      apply evalExprWith_matchOption_none hFind
      simp [hres, evalExprWith, evalFieldExprs, encLookupLedgerOutput, encLedgerLookupStatus, encOptStr]
    | some entry =>
      rw [hres] at hFind
      apply evalExprWith_matchOption_some hFind
      apply evalExprWith_ifThenElse (b := (entry.step_name == inp.step_name))
      · exact evalExprWith_eq_str
          (by simp [evalExprWith, lookupVal, encLedgerEntry])
          (by simp [evalExprWith, lookupVal, encLookupLedgerInput])
      · by_cases hst : entry.step_name = inp.step_name
        · simp [hres, hst, evalExprWith, evalFieldExprs, lookupVal, encLedgerEntry,
            encLookupLedgerOutput, encLedgerLookupStatus, encOptStr]
        · simp [hres, hst, evalExprWith, evalFieldExprs, lookupVal, encLedgerEntry,
            encLookupLedgerOutput, encLedgerLookupStatus, encOptStr]

theorem eval_lookup_ledger (inp : LookupLedgerInput) :
    evalModuleFn basisModule "lookup_ledger" (encLookupLedgerInput inp) =
      .ok (encLookupLedgerOutput (lookupLedger inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_lookup_ledger basisModule.fns.length inp

private theorem evalCall_append_ledger (fuel : Nat) (inp : AppendLedgerInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "append_ledger" (encAppendLedgerInput inp) =
      .ok (.listVal ((appendLedger inp).map encLedgerEntry)) := by
  unfold evalCall; rw [findFn_append_ledger]
  dsimp only [fnAppendLedger, appendLedger]
  cases hck : inp.commit_key with
  | none =>
    apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encAppendLedgerInput, hck, encOptStr])
    simp [evalExprWith, lookupVal, encAppendLedgerInput]
  | some key =>
    apply evalExprWith_matchOption_some (v := .str key)
      (by simp [evalExprWith, lookupVal, encAppendLedgerInput, hck, encOptStr])
    set ne : LedgerEntry := { commit_key := key, step_name := inp.step_name }
    apply evalExprWith_letIn (rv := encLedgerEntry ne)
    · simp [ne, encLedgerEntry, evalExprWith, evalFieldExprs, lookupVal, encAppendLedgerInput]
    · apply evalExprWith_letIn (rv := .listVal ((ne :: inp.ledger).map encLedgerEntry))
      · simp [evalExprWith, lookupVal, encAppendLedgerInput]
      · cases hmax : inp.max_entries with
        | none =>
          apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encAppendLedgerInput, hmax, encOptInt])
          simp [ne, evalExprWith, lookupVal]
        | some limit =>
          apply evalExprWith_matchOption_some (v := .int limit)
            (by simp [evalExprWith, lookupVal, encAppendLedgerInput, hmax, encOptInt])
          apply evalExprWith_ifThenElse (b := decide (limit ≤ zeroInt))
          · exact evalExprWith_le_int (by simp [evalExprWith, lookupVal])
              (by simp [evalExprWith, lookupVal, basisConstEnv, zeroInt])
          · by_cases hle : limit ≤ zeroInt
            · simp [hle, evalExprWith]
            · simp only [hle, decide_false, ↓reduceIte]
              apply evalExprWith_listFold encLedgerEntry (fun xs : List LedgerEntry => KVal.listVal (xs.map encLedgerEntry))
                (fun acc item => if clampInt53 (Int.ofNat acc.length) < limit then acc ++ [item] else acc)
              · simp [ne, evalExprWith, lookupVal]
              · simp [evalExprWith]
              · intro acc item
                apply evalExprWith_ifThenElse (b := decide (clampInt53 (Int.ofNat acc.length) < limit))
                · exact evalExprWith_lt_int (by simp [evalExprWith, lookupVal, List.length_map])
                    (by simp [evalExprWith, lookupVal])
                · by_cases hlt : clampInt53 (Int.ofNat acc.length) < limit
                  · simp only [hlt, decide_true, ↓reduceIte]
                    simp [evalExprWith, lookupVal, List.map_append]
                  · simp only [hlt, decide_false, Bool.false_eq_true, ↓reduceIte]
                    simp [evalExprWith, lookupVal]

theorem eval_append_ledger (inp : AppendLedgerInput) :
    evalModuleFn basisModule "append_ledger" (encAppendLedgerInput inp) =
      .ok (.listVal ((appendLedger inp).map encLedgerEntry)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_append_ledger basisModule.fns.length inp

private theorem evalCall_advance_basis (fuel : Nat) (inp : AdvanceBasisInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "advance_basis" (encAdvanceBasisInput inp) =
      .ok (encAdvanceBasisOutput (advanceBasis inp)) := by
  unfold evalCall; rw [findFn_advance_basis]
  dsimp only [fnAdvanceBasis, advanceBasis]
  apply evalExprWith_ifThenElse (b := (inp.next_basis_id == inp.basis_id))
  · exact evalExprWith_eq_str
      (by simp [evalExprWith, lookupVal, encAdvanceBasisInput])
      (by simp [evalExprWith, lookupVal, encAdvanceBasisInput])
  · cases hsame : (inp.next_basis_id == inp.basis_id) with
    | true =>
      simp only [↓reduceIte]
      apply evalExprWith_letIn (rv := .listVal ((inp.facts.map fun slot => { slot with origin := .KeepExisting }).map encFactSlot))
      · apply evalExprWith_listMap encFactSlot encFactSlot (fun slot => { slot with origin := .KeepExisting })
        · simp [evalExprWith, lookupVal, encAdvanceBasisInput]
        · intro slot; simp [encFactSlot, encFactOrigin, evalExprWith, evalFieldExprs, lookupVal, updateFieldList]
      · simp [evalExprWith, evalFieldExprs, lookupVal, encAdvanceBasisInput, encAdvanceBasisOutput]
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte]
      set nextEpoch := satAdd inp.basis_epoch oneInt
      apply evalExprWith_letIn (rv := .int nextEpoch)
      · exact evalExprWith_add (by simp [evalExprWith, lookupVal, encAdvanceBasisInput])
          (by simp [evalExprWith, lookupVal, basisConstEnv, oneInt])
      · apply evalExprWith_letIn (rv := .listVal ((inp.facts.map fun slot =>
          if !slot.bound_to_basis then { slot with origin := .KeepExisting }
          else if slot.basis_id == inp.basis_id &&
              (match slot.basis_epoch with | none => true | some fe => fe == inp.basis_epoch) &&
              inp.renewed_facts.contains slot.name then
            { name := slot.name, bound_to_basis := true, basis_id := inp.next_basis_id,
              basis_epoch := some nextEpoch, origin := .Renewed }
          else
            { name := slot.name, bound_to_basis := true, basis_id := slot.basis_id,
              basis_epoch := some (match slot.basis_epoch with | none => inp.basis_epoch | some fe => if fe ≤ inp.basis_epoch then fe else inp.basis_epoch),
              origin := .KeepExisting }).map encFactSlot))
        · apply evalExprWith_listMap encFactSlot encFactSlot
          · simp [evalExprWith, lookupVal, encAdvanceBasisInput]
          · intro slot
            apply evalExprWith_ifThenElse (b := !slot.bound_to_basis)
            · exact evalExprWith_not (by simp [evalExprWith, lookupVal, encFactSlot])
            · cases hb : slot.bound_to_basis with
              | false =>
                simp [hb, encFactSlot, encFactOrigin, evalExprWith, evalFieldExprs, lookupVal, updateFieldList]
              | true =>
                simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
                apply evalExprWith_ifThenElse
                  (b := slot.basis_id == inp.basis_id &&
                    (match slot.basis_epoch with | none => true | some fe => fe == inp.basis_epoch) &&
                    inp.renewed_facts.contains slot.name)
                · apply evalExprWith_and
                  · apply evalExprWith_and
                    · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encFactSlot])
                        (by simp [evalExprWith, lookupVal, encAdvanceBasisInput])
                    · apply eval_epoch_match (oe := slot.basis_epoch) (te := inp.basis_epoch)
                      · simp [evalExprWith, lookupVal, encFactSlot]
                      · intro _; simp [evalExprWith, lookupVal, encAdvanceBasisInput]
                  · exact evalExprWith_listContains_str
                      (by simp [evalExprWith, lookupVal, encAdvanceBasisInput, encStrList])
                      (by simp [evalExprWith, lookupVal, encFactSlot])
                · cases hren : (slot.basis_id == inp.basis_id &&
                      (match slot.basis_epoch with | none => true | some fe => fe == inp.basis_epoch) &&
                      inp.renewed_facts.contains slot.name) with
                  | true =>
                    simp [encFactSlot, encFactOrigin, encOptInt, encAdvanceBasisInput,
                      evalExprWith, evalFieldExprs, lookupVal]
                  | false =>
                    simp only [Bool.false_eq_true, ↓reduceIte]
                    set fencedEp := match slot.basis_epoch with
                      | none => inp.basis_epoch
                      | some fe => if fe ≤ inp.basis_epoch then fe else inp.basis_epoch
                    apply evalExprWith_letIn (rv := .int fencedEp)
                    · cases hse : slot.basis_epoch with
                      | none =>
                        simp [fencedEp, hse, encFactSlot, encOptInt, encAdvanceBasisInput,
                          evalExprWith, lookupVal]
                      | some fe =>
                        simp [fencedEp, hse, encFactSlot, encOptInt, encAdvanceBasisInput,
                          evalExprWith, evalBin, lookupVal]
                    · simp [encFactSlot, encFactOrigin, encOptInt, evalExprWith, evalFieldExprs, lookupVal]
        · simp only [evalExprWith, evalFieldExprs, lookupVal, encAdvanceBasisInput,
            encAdvanceBasisOutput]
          rfl

theorem eval_advance_basis (inp : AdvanceBasisInput) :
    evalModuleFn basisModule "advance_basis" (encAdvanceBasisInput inp) =
      .ok (encAdvanceBasisOutput (advanceBasis inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_advance_basis basisModule.fns.length inp

private theorem evalCall_revoke_facts (fuel : Nat) (inp : RevokeFactsInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "revoke_facts" (encRevokeFactsInput inp) =
      .ok (encRevokeFactsOutput (revokeFacts inp)) := by
  unfold evalCall; rw [findFn_revoke_facts]
  dsimp only [fnRevokeFacts, revokeFacts]
  apply evalExprWith_ifThenElse (b := (clampInt53 (Int.ofNat inp.revoke_specs.length) == zeroInt))
  · exact evalExprWith_eq_int
      (by simp [evalExprWith, lookupVal, encRevokeFactsInput, List.length_map])
      (by simp [evalExprWith, lookupVal, basisConstEnv, zeroInt])
  · cases hlen : (clampInt53 (Int.ofNat inp.revoke_specs.length) == zeroInt) with
    | true =>
      simp [evalExprWith, evalFieldExprs, lookupVal, encRevokeFactsInput, encRevokeFactsOutput]
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte]
      set revokeNames := inp.revoke_specs.map (·.name)
      apply evalExprWith_letIn (rv := .listVal (revokeNames.map KVal.str))
      · apply evalExprWith_listMap encFactSpecInput KVal.str (·.name)
        · simp [evalExprWith, lookupVal, encRevokeFactsInput]
        · intro sp; simp [evalExprWith, lookupVal, encFactSpecInput]
      · set filtered := inp.facts.filter fun slot => !revokeNames.contains slot.name
        apply evalExprWith_letIn (rv := .listVal (filtered.map encFactSlot))
        · apply evalExprWith_listFilter encFactSlot
          · simp [evalExprWith, lookupVal, encRevokeFactsInput]
          · intro slot
            exact evalExprWith_not (evalExprWith_listContains_str
              (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal, encFactSlot]))
        · set revokedBound := inp.revoke_specs.any (·.bound_to_basis)
          apply evalExprWith_letIn (rv := .bool revokedBound)
          · apply evalExprWith_listAny encFactSpecInput (·.bound_to_basis)
            · simp [evalExprWith, lookupVal, encRevokeFactsInput]
            · intro sp; simp [evalExprWith, lookupVal, encFactSpecInput]
          · apply evalExprWith_ifThenElse (b := (!revokedBound || inp.basis_already_advanced))
            · apply evalExprWith_or
              · exact evalExprWith_not (by simp [evalExprWith, lookupVal])
              · simp [evalExprWith, lookupVal, encRevokeFactsInput]
            · cases hskip : (!revokedBound || inp.basis_already_advanced) with
              | true =>
                simp [evalExprWith, evalFieldExprs, lookupVal, encRevokeFactsInput, encRevokeFactsOutput]
              | false =>
                simp only [Bool.false_eq_true, ↓reduceIte]
                set nextEpoch := satAdd inp.basis_epoch oneInt
                apply evalExprWith_letIn (rv := .int nextEpoch)
                · exact evalExprWith_add (by simp [evalExprWith, lookupVal, encRevokeFactsInput])
                    (by simp [evalExprWith, lookupVal, basisConstEnv, oneInt])
                · apply evalExprWith_letIn (rv := .listVal ((filtered.map fun slot =>
                    if isBoundSlotActive inp.basis_id inp.basis_epoch slot then
                      { slot with basis_epoch := some nextEpoch }
                    else slot).map encFactSlot))
                  · apply evalExprWith_listMap encFactSlot encFactSlot
                    · simp [evalExprWith, lookupVal]
                    · intro slot
                      apply evalExprWith_ifThenElse (b := isBoundSlotActive inp.basis_id inp.basis_epoch slot)
                      · simp only [isBoundSlotActive, Bool.and_assoc]
                        apply evalExprWith_and
                        · simp [evalExprWith, lookupVal, encFactSlot]
                        · apply evalExprWith_and
                          · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encFactSlot])
                              (by simp [evalExprWith, lookupVal, encRevokeFactsInput])
                          · apply eval_epoch_match (oe := slot.basis_epoch) (te := inp.basis_epoch)
                            · simp [evalExprWith, lookupVal, encFactSlot]
                            · intro _; simp [evalExprWith, lookupVal, encRevokeFactsInput]
                      · cases ha : isBoundSlotActive inp.basis_id inp.basis_epoch slot <;>
                          simp [encFactSlot, encOptInt, evalExprWith, evalFieldExprs, lookupVal, updateFieldList]
                  · simp [evalExprWith, evalFieldExprs, lookupVal, encRevokeFactsOutput]

theorem eval_revoke_facts (inp : RevokeFactsInput) :
    evalModuleFn basisModule "revoke_facts" (encRevokeFactsInput inp) =
      .ok (encRevokeFactsOutput (revokeFacts inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_revoke_facts basisModule.fns.length inp

private theorem evalCall_stamp_fact_slots (fuel : Nat) (inp : StampFactsInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "stamp_fact_slots" (encStampFactsInput inp) =
      .ok (.listVal ((stampFactSlots inp).map encFactSlot)) := by
  unfold evalCall; rw [findFn_stamp_fact_slots]
  dsimp only [fnStampFactSlots, stampFactSlots]
  set targetOrigin : FactOrigin := match inp.stamp_mode with | .Captured => .SetCaptured | .Next => .SetNext
  apply evalExprWith_letIn (rv := encFactOrigin targetOrigin)
  · cases hsm : inp.stamp_mode <;>
      simp [targetOrigin, hsm, encStampFactsInput, encStampMode, encFactOrigin, evalExprWith, evalEnumArms, lookupVal]
  · set staleCaptured : Bool :=
      (inp.stamp_mode == .Captured) &&
        (inp.target_basis_id != inp.live_basis_id || inp.target_basis_epoch != inp.live_basis_epoch)
    apply evalExprWith_letIn (rv := .bool staleCaptured)
    · apply evalExprWith_and
      · cases hsm : inp.stamp_mode
        · simp [hsm, encStampFactsInput, encStampMode, evalExprWith, lookupVal, evalBin, kValEq]; rfl
        · simp [hsm, encStampFactsInput, encStampMode, evalExprWith, lookupVal, evalBin, kValEq]; rfl
      · apply evalExprWith_or
        · exact evalExprWith_ne_str (by simp [evalExprWith, lookupVal, encStampFactsInput])
            (by simp [evalExprWith, lookupVal, encStampFactsInput])
        · exact evalExprWith_ne_int (by simp [evalExprWith, lookupVal, encStampFactsInput])
            (by simp [evalExprWith, lookupVal, encStampFactsInput])
    · apply evalExprWith_listFold encFactSpecInput (fun xs : List FactSlot => KVal.listVal (xs.map encFactSlot))
      · simp [evalExprWith, lookupVal, encStampFactsInput]
      · simp [evalExprWith, lookupVal, encStampFactsInput]
      · intro acc spec
        apply evalExprWith_ifThenElse (b := (spec.bound_to_basis && staleCaptured))
        · apply evalExprWith_and
          · simp [evalExprWith, lookupVal, encFactSpecInput]
          · simp [evalExprWith, lookupVal]
        · cases hskip : (spec.bound_to_basis && staleCaptured) with
          | true => simp [evalExprWith, lookupVal]
          | false =>
            simp only [Bool.false_eq_true, ↓reduceIte]
            apply evalExprWith_letIn (rv := .listVal ((acc.filter fun slot => slot.name != spec.name).map encFactSlot))
            · apply evalExprWith_listFilter encFactSlot
              · simp [evalExprWith, lookupVal]
              · intro slot
                exact evalExprWith_ne_str (by simp [evalExprWith, lookupVal, encFactSlot])
                  (by simp [evalExprWith, lookupVal, encFactSpecInput])
            · simp [targetOrigin, evalExprWith, evalFieldExprs, lookupVal, encFactSpecInput, encStampFactsInput,
                encFactSlot, encOptInt, List.map_append]
              cases inp.stamp_mode <;> rfl

theorem eval_stamp_fact_slots (inp : StampFactsInput) :
    evalModuleFn basisModule "stamp_fact_slots" (encStampFactsInput inp) =
      .ok (.listVal ((stampFactSlots inp).map encFactSlot)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_stamp_fact_slots basisModule.fns.length inp

private theorem evalCall_plan_renewal_candidates (fuel : Nat) (inp : PlanRenewalInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "plan_renewal_candidates" (encPlanRenewalInput inp) =
      .ok (encPlanRenewalOutput (planRenewalCandidates inp)) := by
  unfold evalCall; rw [findFn_plan_renewal_candidates]
  dsimp only [fnPlanRenewalCandidates, planRenewalCandidates]
  set usePreSync : Bool :=
    inp.has_next_basis &&
      inp.pre_sync_basis_id == inp.captured_basis_id &&
      inp.pre_sync_basis_epoch == inp.captured_basis_epoch &&
      (inp.working_basis_id == inp.next_basis_id || inp.working_basis_id == inp.pre_sync_basis_id)
  apply evalExprWith_letIn (rv := .bool usePreSync)
  · simp only [usePreSync, Bool.and_assoc]
    apply evalExprWith_and
    · simp [evalExprWith, lookupVal, encPlanRenewalInput]
    · apply evalExprWith_and
      · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encPlanRenewalInput])
          (by simp [evalExprWith, lookupVal, encPlanRenewalInput])
      · apply evalExprWith_and
        · exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal, encPlanRenewalInput])
            (by simp [evalExprWith, lookupVal, encPlanRenewalInput])
        · apply evalExprWith_or <;>
            exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encPlanRenewalInput])
              (by simp [evalExprWith, lookupVal, encPlanRenewalInput])
  · set origin : RenewalOrigin := if usePreSync then .PreSync else .Working
    set originBasisId := if usePreSync then inp.pre_sync_basis_id else inp.working_basis_id
    set originBasisEpoch := if usePreSync then inp.pre_sync_basis_epoch else inp.working_basis_epoch
    set originFacts := if usePreSync then inp.pre_sync_facts else inp.working_facts
    apply evalExprWith_letIn (rv := encRenewalOrigin origin)
    · apply evalExprWith_ifThenElse (b := usePreSync) (by simp [evalExprWith, lookupVal])
      cases hup : usePreSync <;> simp [origin, hup, encRenewalOrigin, evalExprWith]
    · apply evalExprWith_letIn (rv := .str originBasisId)
      · apply evalExprWith_ifThenElse (b := usePreSync) (by simp [evalExprWith, lookupVal])
        cases hup : usePreSync <;> simp [originBasisId, hup, encPlanRenewalInput, evalExprWith, lookupVal]
      · apply evalExprWith_letIn (rv := .int originBasisEpoch)
        · apply evalExprWith_ifThenElse (b := usePreSync) (by simp [evalExprWith, lookupVal])
          cases hup : usePreSync <;> simp [originBasisEpoch, hup, encPlanRenewalInput, evalExprWith, lookupVal]
        · apply evalExprWith_letIn (rv := .listVal (originFacts.map encFactSlot))
          · apply evalExprWith_ifThenElse (b := usePreSync) (by simp [evalExprWith, lookupVal])
            cases hup : usePreSync <;> simp [originFacts, hup, encPlanRenewalInput, evalExprWith, lookupVal]
          · apply evalExprWith_ifThenElse (b := (inp.next_basis_id == originBasisId))
            · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encPlanRenewalInput])
                (by simp [evalExprWith, lookupVal])
            · cases hsame : (inp.next_basis_id == originBasisId) with
              | true =>
                simp [evalExprWith, evalFieldExprs, lookupVal, encPlanRenewalOutput, encStrList]
              | false =>
                simp only [Bool.false_eq_true, ↓reduceIte]
                apply evalExprWith_letIn (rv := .listVal (((originFacts.filter fun slot =>
                  isBoundSlotActive originBasisId originBasisEpoch slot &&
                    inp.allow_fact_renewal.contains slot.name).map (·.name)).map KVal.str))
                · apply evalExprWith_listMap encFactSlot KVal.str (·.name)
                  · apply evalExprWith_listFilter encFactSlot
                      (fun slot =>
                        isBoundSlotActive originBasisId originBasisEpoch slot &&
                          inp.allow_fact_renewal.contains slot.name)
                    · simp [evalExprWith, lookupVal]
                    · intro slot
                      apply evalExprWith_and
                      · simp only [isBoundSlotActive, Bool.and_assoc]
                        apply evalExprWith_and
                        · simp [evalExprWith, lookupVal, encFactSlot]
                        · apply evalExprWith_and
                          · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encFactSlot])
                              (by simp [evalExprWith, lookupVal])
                          · apply eval_epoch_match (oe := slot.basis_epoch) (te := originBasisEpoch)
                            · simp [evalExprWith, lookupVal, encFactSlot]
                            · intro _; simp [evalExprWith, lookupVal]
                      · exact evalExprWith_listContains_str
                          (by simp [evalExprWith, lookupVal, encPlanRenewalInput, encStrList])
                          (by simp [evalExprWith, lookupVal, encFactSlot])
                  · intro slot; simp [evalExprWith, lookupVal, encFactSlot]
                · simp [evalExprWith, evalFieldExprs, lookupVal, encPlanRenewalOutput, encStrList]

theorem eval_plan_renewal_candidates (inp : PlanRenewalInput) :
    evalModuleFn basisModule "plan_renewal_candidates" (encPlanRenewalInput inp) =
      .ok (encPlanRenewalOutput (planRenewalCandidates inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_plan_renewal_candidates basisModule.fns.length inp

private theorem evalCall_evaluate_create (fuel : Nat) (inp : CreateEvalInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 2) "evaluate_create" (encCreateEvalInput inp) =
      .ok (encCreateEvalOutput (evaluateCreate inp)) := by
  unfold evalCall; rw [findFn_evaluate_create]
  dsimp only [fnEvaluateCreate, evaluateCreate]
  cases hex : inp.existing with
  | some cur =>
    apply evalExprWith_matchOption_some (v := encBasisState cur)
      (by simp [evalExprWith, lookupVal, encCreateEvalInput, hex, encOptBasisState])
    set lk := lookupLedger { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name }
    apply evalExprWith_letIn (rv := encLookupLedgerOutput lk)
    · apply evalExprWith_call (av := encLookupLedgerInput { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name })
      · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encCreateEvalInput, encLookupLedgerInput]
      · exact evalCall_lookup_ledger fuel _
    · cases hst : lk.status <;>
        simp [lk, encLookupLedgerOutput, encLedgerLookupStatus, hst, evalExprWith, evalEnumArms,
          evalFieldExprs, lookupVal, encCreateEvalOutput, encCreateDecisionKind, encOptBasisState, encOptStr]
  | none =>
    apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encCreateEvalInput, hex, encOptBasisState])
    cases hwr : inp.when_refusal with
    | some refusal =>
      apply evalExprWith_matchOption_some (v := .str refusal)
        (by simp [evalExprWith, lookupVal, encCreateEvalInput, hwr, encOptStr])
      simp [evalExprWith, evalFieldExprs, encCreateEvalOutput, encCreateDecisionKind, encOptBasisState, encOptStr]
    | none =>
      apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encCreateEvalInput, hwr, encOptStr])
      set mintedMismatch : Bool := match inp.minted_basis_id with | none => false | some mid => mid != inp.created_basis_id
      apply evalExprWith_letIn (rv := .bool mintedMismatch)
      · cases hm : inp.minted_basis_id with
        | none =>
          exact evalExprWith_matchOption_none
            (by simp [evalExprWith, lookupVal, encCreateEvalInput, hm, encOptStr])
            (by simp [mintedMismatch, hm, evalExprWith])
        | some mid =>
          apply evalExprWith_matchOption_some (v := .str mid)
            (by simp [evalExprWith, lookupVal, encCreateEvalInput, hm, encOptStr])
          simpa [mintedMismatch, hm] using evalExprWith_ne_str
            (c := basisConstEnv) (ce := evalCall basisConstEnv basisModule.fns (fuel + 1))
            (env := [("mid", .str mid), ("inp", encCreateEvalInput inp)])
            (a := .var "mid") (b := .field (.var "inp") "created_basis_id")
            (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal, encCreateEvalInput])
      · apply evalExprWith_ifThenElse (b := mintedMismatch) (by simp [evalExprWith, lookupVal])
        cases hmm : mintedMismatch with
        | true =>
          cases hm : inp.minted_basis_id with
          | none => simp [mintedMismatch, hm] at hmm
          | some mid =>
            simp only [mintedMismatch, hm] at hmm
            simp [hmm, evalExprWith, evalFieldExprs, encCreateEvalOutput, encCreateDecisionKind, encOptBasisState, encOptStr]
        | false =>
          have hSpec : (match inp.minted_basis_id with | none => false | some mid => mid != inp.created_basis_id) = false := hmm
          cases hm : inp.minted_basis_id with
          | none =>
            simp only [Bool.false_eq_true, ↓reduceIte]
            set initFacts : List FactSlot := inp.initial_facts.map fun spec =>
              { name := spec.name, bound_to_basis := spec.bound_to_basis,
                basis_id := inp.created_basis_id, basis_epoch := some initialEpoch, origin := .SetNext }
            apply evalExprWith_letIn (rv := .listVal (initFacts.map encFactSlot))
            · apply evalExprWith_listMap encFactSpecInput encFactSlot
              · simp [evalExprWith, lookupVal, encCreateEvalInput]
              · intro sp
                simp [encFactSpecInput, encFactSlot, encFactOrigin, encOptInt, encCreateEvalInput,
                  basisConstEnv, initialEpoch, evalExprWith, evalFieldExprs, lookupVal]
            · set nextLedger := appendLedger {
                ledger := [], commit_key := inp.commit_key, step_name := inp.step_name,
                max_entries := inp.max_ledger_entries
              }
              apply evalExprWith_letIn (rv := .listVal (nextLedger.map encLedgerEntry))
              · apply evalExprWith_call (av := encAppendLedgerInput {
                  ledger := [], commit_key := inp.commit_key, step_name := inp.step_name,
                  max_entries := inp.max_ledger_entries
                })
                · simp [evalExprWith, evalFieldExprs, lookupVal, encCreateEvalInput, encAppendLedgerInput]
                · exact evalCall_append_ledger fuel _
              · set createdState : BasisState := {
                  revision := initialRevision, phase := inp.created_phase, basis_id := inp.created_basis_id,
                  basis_epoch := initialEpoch, facts := initFacts, ledger := nextLedger,
                  open_obls := inp.initial_open_obls
                }
                apply evalExprWith_letIn (rv := encBasisState createdState)
                · simp [createdState, encBasisState, encCreateEvalInput, basisConstEnv, initialRevision,
                    initialEpoch, evalExprWith, evalFieldExprs, lookupVal]
                · simp [createdState, initFacts, nextLedger, evalExprWith, evalFieldExprs, lookupVal,
                    encCreateEvalOutput, encCreateDecisionKind, encOptBasisState, encOptStr]
          | some mid =>
            simp only [hm] at hSpec
            simp only [hSpec, Bool.false_eq_true, ↓reduceIte]
            set initFacts : List FactSlot := inp.initial_facts.map fun spec =>
              { name := spec.name, bound_to_basis := spec.bound_to_basis,
                basis_id := inp.created_basis_id, basis_epoch := some initialEpoch, origin := .SetNext }
            apply evalExprWith_letIn (rv := .listVal (initFacts.map encFactSlot))
            · apply evalExprWith_listMap encFactSpecInput encFactSlot
              · simp [evalExprWith, lookupVal, encCreateEvalInput]
              · intro sp
                simp [encFactSpecInput, encFactSlot, encFactOrigin, encOptInt, encCreateEvalInput,
                  basisConstEnv, initialEpoch, evalExprWith, evalFieldExprs, lookupVal]
            · set nextLedger := appendLedger {
                ledger := [], commit_key := inp.commit_key, step_name := inp.step_name,
                max_entries := inp.max_ledger_entries
              }
              apply evalExprWith_letIn (rv := .listVal (nextLedger.map encLedgerEntry))
              · apply evalExprWith_call (av := encAppendLedgerInput {
                  ledger := [], commit_key := inp.commit_key, step_name := inp.step_name,
                  max_entries := inp.max_ledger_entries
                })
                · simp [evalExprWith, evalFieldExprs, lookupVal, encCreateEvalInput, encAppendLedgerInput]
                · exact evalCall_append_ledger fuel _
              · set createdState : BasisState := {
                  revision := initialRevision, phase := inp.created_phase, basis_id := inp.created_basis_id,
                  basis_epoch := initialEpoch, facts := initFacts, ledger := nextLedger,
                  open_obls := inp.initial_open_obls
                }
                apply evalExprWith_letIn (rv := encBasisState createdState)
                · simp [createdState, encBasisState, encCreateEvalInput, basisConstEnv, initialRevision,
                    initialEpoch, evalExprWith, evalFieldExprs, lookupVal]
                · simp [createdState, initFacts, nextLedger, evalExprWith, evalFieldExprs, lookupVal,
                    encCreateEvalOutput, encCreateDecisionKind, encOptBasisState, encOptStr]

theorem eval_evaluate_create (inp : CreateEvalInput) :
    evalModuleFn basisModule "evaluate_create" (encCreateEvalInput inp) =
      .ok (encCreateEvalOutput (evaluateCreate inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_evaluate_create (basisModule.fns.length - 1) inp

private def captureFactsSpec (inp : CaptureEvalInput) (synced : BasisState) (drifted : Bool) : CaptureEvalOutput :=
  let activeNames := activeFactNames {
    basis_id := synced.basis_id
    basis_epoch := synced.basis_epoch
    facts := synced.facts
  }
  match inp.required_facts.find? (fun r => !activeNames.contains r) with
  | some missing =>
    let staleBasis := (synced.facts.find? (fun slot => slot.name == missing)).map (·.basis_id)
    {
      kind := .MissingFact
      persisted_state := some synced
      captured_state := some synced
      entered_in_flight := false
      pre_in_flight_phase := none
      in_flight_revision := none
      missing_fact := some missing
      missing_fact_stale_basis := staleBasis
      matched_step := none
      drifted := drifted
    }
  | none =>
    match inp.in_flight_phase with
    | none => {
        kind := .Proceed
        persisted_state := some synced
        captured_state := some synced
        entered_in_flight := false
        pre_in_flight_phase := none
        in_flight_revision := none
        missing_fact := none
        missing_fact_stale_basis := none
        matched_step := none
        drifted := drifted
      }
    | some ifp =>
      if ifp != synced.phase then
        let nextRev := satAdd synced.revision oneInt
        let lockedState : BasisState := { synced with revision := nextRev, phase := ifp }
        {
          kind := .Proceed
          persisted_state := some lockedState
          captured_state := some synced
          entered_in_flight := true
          pre_in_flight_phase := some synced.phase
          in_flight_revision := some nextRev
          missing_fact := none
          missing_fact_stale_basis := none
          matched_step := none
          drifted := drifted
        }
      else
        {
          kind := .Proceed
          persisted_state := some synced
          captured_state := some synced
          entered_in_flight := false
          pre_in_flight_phase := none
          in_flight_revision := none
          missing_fact := none
          missing_fact_stale_basis := none
          matched_step := none
          drifted := drifted
        }

private theorem evalCall_evaluate_capture_facts (fuel : Nat)
    (inp : CaptureEvalInput) (synced : BasisState) (drifted : Bool) :
    evalCall basisConstEnv basisModule.fns (fuel + 2) "evaluate_capture_facts"
      (.structVal "CaptureFactsInput" [
        ("req", encCaptureEvalInput inp),
        ("synced", encBasisState synced),
        ("drifted", .bool drifted)
      ]) = .ok (encCaptureEvalOutput (captureFactsSpec inp synced drifted)) := by
  unfold evalCall; rw [findFn_evaluate_capture_facts]
  dsimp only [fnEvaluateCaptureFacts, captureFactsSpec]
  set activeNames := activeFactNames {
    basis_id := synced.basis_id, basis_epoch := synced.basis_epoch, facts := synced.facts
  }
  apply evalExprWith_letIn (rv := encStrList activeNames)
  · apply evalExprWith_call (av := encActiveFactsInput {
      basis_id := synced.basis_id, basis_epoch := synced.basis_epoch, facts := synced.facts
    })
    · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encActiveFactsInput]
    · exact evalCall_active_fact_names fuel _
  · have hFindReq := evalExprWith_listFind (c := basisConstEnv)
      (ce := evalCall basisConstEnv basisModule.fns (fuel + 1))
      (env := [("active_names", encStrList activeNames),
        ("inp", .structVal "CaptureFactsInput" [
          ("req", encCaptureEvalInput inp), ("synced", encBasisState synced), ("drifted", .bool drifted)
        ])])
      (xs := .field (.field (.var "inp") "req") "required_facts") (binder := "req_name")
      (pred := .unary .not (.listContains (.var "active_names") (.var "req_name")))
      KVal.str (fun r => !activeNames.contains r) (ls := inp.required_facts)
      (by simp [evalExprWith, lookupVal, encCaptureEvalInput, encStrList])
      (fun r => evalExprWith_not (evalExprWith_listContains_str
        (by simp [evalExprWith, lookupVal, encStrList]) (by simp [evalExprWith, lookupVal])))
    cases hreq : inp.required_facts.find? (fun r => !activeNames.contains r) with
    | some missing =>
      rw [hreq] at hFindReq
      apply evalExprWith_matchOption_some hFindReq
      set staleBasis := (synced.facts.find? (fun slot => slot.name == missing)).map (·.basis_id)
      apply evalExprWith_letIn (rv := encOptStr staleBasis)
      · have hFindSlot := evalExprWith_listFind (c := basisConstEnv)
          (ce := evalCall basisConstEnv basisModule.fns (fuel + 1))
          (env := [("missing", .str missing), ("active_names", encStrList activeNames),
            ("inp", .structVal "CaptureFactsInput" [
              ("req", encCaptureEvalInput inp), ("synced", encBasisState synced), ("drifted", .bool drifted)
            ])])
          (xs := .field (.field (.var "inp") "synced") "facts") (binder := "stale_slot")
          (pred := .bin .eq (.field (.var "stale_slot") "name") (.var "missing"))
          encFactSlot (fun slot => slot.name == missing) (ls := synced.facts)
          (by simp [evalExprWith, lookupVal, encBasisState])
          (fun sl => evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encFactSlot])
            (by simp [evalExprWith, lookupVal]))
        cases hsl : synced.facts.find? (fun slot => slot.name == missing) with
        | none =>
          rw [hsl] at hFindSlot
          exact evalExprWith_matchOption_none hFindSlot (by simp [staleBasis, hsl, evalExprWith, encOptStr])
        | some sl =>
          rw [hsl] at hFindSlot
          exact evalExprWith_matchOption_some hFindSlot
            (by simp [staleBasis, hsl, evalExprWith, lookupVal, encFactSlot, encOptStr])
      · simp [staleBasis, evalExprWith, evalFieldExprs, lookupVal, encCaptureEvalOutput,
          encCaptureDecisionKind, encOptBasisState, encOptStr, encOptInt]
    | none =>
      rw [hreq] at hFindReq
      apply evalExprWith_matchOption_none hFindReq
      cases hifp : inp.in_flight_phase with
      | none =>
        apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encCaptureEvalInput, hifp, encOptStr])
        simp [evalExprWith, evalFieldExprs, lookupVal, encCaptureEvalOutput,
          encCaptureDecisionKind, encOptBasisState, encOptStr, encOptInt]
      | some ifp =>
        apply evalExprWith_matchOption_some (v := .str ifp)
          (by simp [evalExprWith, lookupVal, encCaptureEvalInput, hifp, encOptStr])
        apply evalExprWith_ifThenElse (b := (ifp != synced.phase))
        · exact evalExprWith_ne_str (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal, encBasisState])
        · by_cases hne : ifp = synced.phase
          · simp [hne, evalExprWith, evalFieldExprs, lookupVal, encCaptureEvalOutput,
              encCaptureDecisionKind, encOptBasisState, encOptStr, encOptInt]
          · have hbt : (ifp != synced.phase) = true := by simp [bne, beq_false_of_ne hne]
            simp only [hbt, ↓reduceIte]
            set nextRev := satAdd synced.revision oneInt
            apply evalExprWith_letIn (rv := .int nextRev)
            · exact evalExprWith_add (by simp [evalExprWith, lookupVal, encBasisState])
                (by simp [evalExprWith, lookupVal, basisConstEnv, oneInt])
            · apply evalExprWith_letIn (rv := encBasisState { synced with revision := nextRev, phase := ifp })
              · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, updateFieldList]
              · simp [nextRev, evalExprWith, evalFieldExprs, lookupVal, encBasisState, encCaptureEvalOutput,
                  encCaptureDecisionKind, encOptBasisState, encOptStr, encOptInt]

private def captureAbsentSpec (inp : CaptureEvalInput) (cur : BasisState) : CaptureEvalOutput :=
  let obsBid := inp.observed_basis_id.getD cur.basis_id
  let adv := advanceBasis {
    basis_id := cur.basis_id
    basis_epoch := cur.basis_epoch
    facts := cur.facts
    next_basis_id := obsBid
    renewed_facts := []
  }
  let drifted := adv.changed
  let synced : BasisState :=
    if drifted then
      { cur with
        revision := satAdd cur.revision oneInt
        basis_id := adv.basis_id
        basis_epoch := adv.basis_epoch
        facts := adv.facts }
    else cur
  if drifted && inp.drift_policy == .AbortOnDrift then
    {
      kind := .ConflictBasisChanged
      persisted_state := some synced
      captured_state := some synced
      entered_in_flight := false
      pre_in_flight_phase := none
      in_flight_revision := none
      missing_fact := none
      missing_fact_stale_basis := none
      matched_step := none
      drifted := true
    }
  else if !inp.allowed_phases.contains synced.phase then
    {
      kind := .ConflictInvalidPhase
      persisted_state := some synced
      captured_state := some synced
      entered_in_flight := false
      pre_in_flight_phase := none
      in_flight_revision := none
      missing_fact := none
      missing_fact_stale_basis := none
      matched_step := none
      drifted := drifted
    }
  else
    captureFactsSpec inp synced drifted

private theorem evalCall_evaluate_capture_absent (fuel : Nat)
    (inp : CaptureEvalInput) (cur : BasisState) :
    evalCall basisConstEnv basisModule.fns (fuel + 3) "evaluate_capture_absent"
      (.structVal "CaptureAbsentInput" [
        ("req", encCaptureEvalInput inp),
        ("cur", encBasisState cur)
      ]) = .ok (encCaptureEvalOutput (captureAbsentSpec inp cur)) := by
  unfold evalCall; rw [findFn_evaluate_capture_absent]
  dsimp only [fnEvaluateCaptureAbsent, captureAbsentSpec]
  set obsBid := inp.observed_basis_id.getD cur.basis_id
  apply evalExprWith_letIn (rv := .str obsBid)
  · cases hob : inp.observed_basis_id with
    | none =>
      exact evalExprWith_matchOption_none
        (by simp [evalExprWith, lookupVal, encCaptureEvalInput, hob, encOptStr])
        (by simp [obsBid, hob, evalExprWith, lookupVal, encBasisState])
    | some b =>
      exact evalExprWith_matchOption_some (v := .str b)
        (by simp [evalExprWith, lookupVal, encCaptureEvalInput, hob, encOptStr])
        (by simp [obsBid, hob, evalExprWith, lookupVal])
  · set adv := advanceBasis {
      basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
      next_basis_id := obsBid, renewed_facts := []
    }
    apply evalExprWith_letIn (rv := encAdvanceBasisOutput adv)
    · apply evalExprWith_call (av := encAdvanceBasisInput {
        basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
        next_basis_id := obsBid, renewed_facts := []
      })
      · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encAdvanceBasisInput, encStrList]
      · exact evalCall_advance_basis (fuel + 1) _
    · apply evalExprWith_letIn (rv := .bool adv.changed)
      · simp [evalExprWith, lookupVal, encAdvanceBasisOutput]
      · set synced : BasisState :=
          if adv.changed then
            { revision := satAdd cur.revision oneInt
              phase := cur.phase
              basis_id := adv.basis_id
              basis_epoch := adv.basis_epoch
              facts := adv.facts
              ledger := cur.ledger
              open_obls := cur.open_obls }
          else cur
        apply evalExprWith_letIn (rv := encBasisState synced)
        · apply evalExprWith_ifThenElse (b := adv.changed) (by simp [evalExprWith, lookupVal])
          cases hch : adv.changed <;>
            simp [synced, hch, encBasisState, encAdvanceBasisOutput, basisConstEnv, oneInt,
              evalExprWith, evalFieldExprs, lookupVal, evalBin, updateFieldList]
        · apply evalExprWith_ifThenElse (b := (adv.changed && inp.drift_policy == .AbortOnDrift))
          · apply evalExprWith_and (by simp [evalExprWith, lookupVal])
            · simp [evalExprWith, lookupVal, encCaptureEvalInput, evalBin, kValEq_driftPolicy_Abort]
          · cases hAb : (adv.changed && inp.drift_policy == .AbortOnDrift) with
            | true =>
              simp [evalExprWith, evalFieldExprs, lookupVal, encCaptureEvalOutput,
                encCaptureDecisionKind, encOptBasisState, encOptStr, encOptInt]
            | false =>
              simp only [Bool.false_eq_true, ↓reduceIte]
              apply evalExprWith_ifThenElse (b := !inp.allowed_phases.contains synced.phase)
              · exact evalExprWith_not (evalExprWith_listContains_str
                  (by simp [evalExprWith, lookupVal, encCaptureEvalInput, encStrList])
                  (by simp [evalExprWith, lookupVal, encBasisState]))
              · cases hPh : inp.allowed_phases.contains synced.phase with
                | false =>
                  simp [evalExprWith, evalFieldExprs, lookupVal, encCaptureEvalOutput,
                    encCaptureDecisionKind, encOptBasisState, encOptStr, encOptInt]
                | true =>
                  simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
                  apply evalExprWith_call (av := .structVal "CaptureFactsInput" [
                    ("req", encCaptureEvalInput inp),
                    ("synced", encBasisState synced),
                    ("drifted", .bool adv.changed)
                  ])
                  · simp [evalExprWith, evalFieldExprs, lookupVal]
                  · exact evalCall_evaluate_capture_facts fuel inp synced adv.changed

private theorem evalCall_evaluate_capture (fuel : Nat) (inp : CaptureEvalInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 4) "evaluate_capture" (encCaptureEvalInput inp) =
      .ok (encCaptureEvalOutput (evaluateCapture inp)) := by
  unfold evalCall; rw [findFn_evaluate_capture]
  dsimp only [fnEvaluateCapture, evaluateCapture]
  cases hex : inp.existing with
  | none =>
    apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encCaptureEvalInput, hex, encOptBasisState])
    simp [evalExprWith, evalFieldExprs, encCaptureEvalOutput, encCaptureDecisionKind,
      encOptBasisState, encOptStr, encOptInt]
  | some cur =>
    dsimp only
    apply evalExprWith_matchOption_some (v := encBasisState cur)
      (by simp [evalExprWith, lookupVal, encCaptureEvalInput, hex, encOptBasisState])
    set lk := lookupLedger { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name }
    apply evalExprWith_letIn (rv := encLookupLedgerOutput lk)
    · apply evalExprWith_call (av := encLookupLedgerInput { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name })
      · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encCaptureEvalInput, encLookupLedgerInput]
      · exact evalCall_lookup_ledger (fuel + 2) _
    · cases hst : lk.status with
      | Replay =>
        simp [lk, encLookupLedgerOutput, encLedgerLookupStatus, hst, evalExprWith, evalEnumArms,
          evalFieldExprs, lookupVal, encCaptureEvalOutput, encCaptureDecisionKind,
          encOptBasisState, encOptStr, encOptInt]
      | OpMismatch =>
        simp [lk, encLookupLedgerOutput, encLedgerLookupStatus, hst, evalExprWith, evalEnumArms,
          evalFieldExprs, lookupVal, encCaptureEvalOutput, encCaptureDecisionKind,
          encOptBasisState, encOptStr, encOptInt]
      | Absent =>
        dsimp only
        apply evalExprWith_matchEnum (enumName := "LedgerLookupStatus") (variant := "Absent")
          (by simp [evalExprWith, lookupVal, encLookupLedgerOutput, encLedgerLookupStatus, hst]) rfl
        apply evalExprWith_call (av := .structVal "CaptureAbsentInput" [
          ("req", encCaptureEvalInput inp),
          ("cur", encBasisState cur)
        ])
        · simp [evalExprWith, evalFieldExprs, lookupVal]
        · exact evalCall_evaluate_capture_absent fuel inp cur

theorem eval_evaluate_capture (inp : CaptureEvalInput) :
    evalModuleFn basisModule "evaluate_capture" (encCaptureEvalInput inp) =
      .ok (encCaptureEvalOutput (evaluateCapture inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_evaluate_capture (basisModule.fns.length - 3) inp

private theorem evalCall_evaluate_restore_in_flight (fuel : Nat) (inp : RestoreInFlightInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 2) "evaluate_restore_in_flight" (encRestoreInFlightInput inp) =
      .ok (encRestoreInFlightOutput (evaluateRestoreInFlight inp)) := by
  unfold evalCall; rw [findFn_evaluate_restore_in_flight]
  dsimp only [fnEvaluateRestoreInFlight, evaluateRestoreInFlight]
  cases hcur : inp.current with
  | none =>
    apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hcur, encOptBasisState])
    simp [evalExprWith, evalFieldExprs, encRestoreInFlightOutput, encOptBasisState]
  | some cur =>
    apply evalExprWith_matchOption_some (v := encBasisState cur)
      (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hcur, encOptBasisState])
    set ownsLock : Bool :=
      match inp.in_flight_phase with
      | none => false
      | some ifp => match inp.in_flight_revision with | none => false | some irev => cur.phase == ifp && cur.revision == irev
    apply evalExprWith_letIn (rv := .bool ownsLock)
    · cases hifp : inp.in_flight_phase with
      | none =>
        exact evalExprWith_matchOption_none
          (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hifp, encOptStr])
          (by simp [ownsLock, hifp, evalExprWith])
      | some ifp =>
        apply evalExprWith_matchOption_some (v := .str ifp)
          (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hifp, encOptStr])
        cases hirev : inp.in_flight_revision with
        | none =>
          exact evalExprWith_matchOption_none
            (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hirev, encOptInt])
            (by simp [ownsLock, hifp, hirev, evalExprWith])
        | some irev =>
          apply evalExprWith_matchOption_some (v := .int irev)
            (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hirev, encOptInt])
          simp only [ownsLock, hifp, hirev]
          apply evalExprWith_and
          · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encBasisState]) (by simp [evalExprWith, lookupVal])
          · exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal, encBasisState]) (by simp [evalExprWith, lookupVal])
    · apply evalExprWith_ifThenElse (b := !ownsLock) (evalExprWith_not (by simp [evalExprWith, lookupVal]))
      cases hown : ownsLock with
      | false =>
        cases hifp : inp.in_flight_phase with
        | none =>
          simp [evalExprWith, evalFieldExprs, lookupVal, encRestoreInFlightOutput, encOptBasisState]
        | some ifp =>
          cases hirev : inp.in_flight_revision with
          | none =>
            simp [evalExprWith, evalFieldExprs, lookupVal, encRestoreInFlightOutput, encOptBasisState]
          | some irev =>
            simp only [ownsLock, hifp, hirev] at hown
            simp [hown, evalExprWith, evalFieldExprs, lookupVal, encRestoreInFlightOutput, encOptBasisState]
      | true =>
        cases hifp : inp.in_flight_phase with
        | none => simp [ownsLock, hifp] at hown
        | some ifp =>
          cases hirev : inp.in_flight_revision with
          | none => simp [ownsLock, hifp, hirev] at hown
          | some irev =>
            simp only [ownsLock, hifp, hirev] at hown
            simp only [hown, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
            cases hpre : inp.pre_in_flight_phase with
            | none =>
              apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hpre, encOptStr])
              simp [evalExprWith, evalFieldExprs, lookupVal, encRestoreInFlightOutput, encOptBasisState]
            | some prePhase =>
              apply evalExprWith_matchOption_some (v := .str prePhase)
                (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hpre, encOptStr])
              set obsBid := inp.observed_basis_id.getD cur.basis_id
              apply evalExprWith_letIn (rv := .str obsBid)
              · cases hob : inp.observed_basis_id with
                | none =>
                  exact evalExprWith_matchOption_none
                    (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hob, encOptStr])
                    (by simp [obsBid, hob, evalExprWith, lookupVal, encBasisState])
                | some b =>
                  exact evalExprWith_matchOption_some (v := .str b)
                    (by simp [evalExprWith, lookupVal, encRestoreInFlightInput, hob, encOptStr])
                    (by simp [obsBid, hob, evalExprWith, lookupVal])
              · set adv := advanceBasis {
                  basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
                  next_basis_id := obsBid, renewed_facts := []
                }
                apply evalExprWith_letIn (rv := encAdvanceBasisOutput adv)
                · apply evalExprWith_call (av := encAdvanceBasisInput {
                    basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
                    next_basis_id := obsBid, renewed_facts := []
                  })
                  · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encAdvanceBasisInput, encStrList]
                  · exact evalCall_advance_basis fuel _
                · set synced : BasisState :=
                    if adv.changed then
                      { revision := satAdd cur.revision oneInt
                        phase := cur.phase
                        basis_id := adv.basis_id
                        basis_epoch := adv.basis_epoch
                        facts := adv.facts
                        ledger := cur.ledger
                        open_obls := cur.open_obls }
                    else cur
                  apply evalExprWith_letIn (rv := encBasisState synced)
                  · apply evalExprWith_ifThenElse (b := adv.changed) (by simp [evalExprWith, lookupVal, encAdvanceBasisOutput])
                    cases hch : adv.changed <;>
                      simp [synced, hch, encBasisState, encAdvanceBasisOutput, basisConstEnv, oneInt,
                        evalExprWith, evalFieldExprs, lookupVal, evalBin, updateFieldList]
                  · apply evalExprWith_letIn (rv := encBasisState { synced with revision := satAdd synced.revision oneInt, phase := prePhase })
                    · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, basisConstEnv, oneInt, evalBin, updateFieldList]
                    · simp [evalExprWith, evalFieldExprs, lookupVal, encAdvanceBasisOutput, encRestoreInFlightOutput, encOptBasisState]

theorem eval_evaluate_restore_in_flight (inp : RestoreInFlightInput) :
    evalModuleFn basisModule "evaluate_restore_in_flight" (encRestoreInFlightInput inp) =
      .ok (encRestoreInFlightOutput (evaluateRestoreInFlight inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_evaluate_restore_in_flight (basisModule.fns.length - 1) inp

private theorem evalCall_fence_rollback_base (fuel : Nat) (inp : FenceApplyInput) (cur : BasisState) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "fence_rollback_base"
      (.structVal "FenceRollbackInput" [
        ("req", encFenceApplyInput inp),
        ("cur", encBasisState cur)
      ]) = .ok (encBasisState (fenceRollbackBase inp cur)) := by
  unfold evalCall; rw [findFn_fence_rollback_base]
  dsimp only [fnFenceRollbackBase, fenceRollbackBase]
  set ownsLock : Bool :=
    match inp.in_flight_phase with
    | none => false
    | some ifp => match inp.in_flight_revision with | none => false | some irev => cur.phase == ifp && cur.revision == irev
  apply evalExprWith_letIn (rv := .bool ownsLock)
  · cases hifp : inp.in_flight_phase with
    | none =>
      exact evalExprWith_matchOption_none
        (by simp [evalExprWith, lookupVal, encFenceApplyInput, hifp, encOptStr])
        (by simp [ownsLock, hifp, evalExprWith])
    | some ifp =>
      apply evalExprWith_matchOption_some (v := .str ifp)
        (by simp [evalExprWith, lookupVal, encFenceApplyInput, hifp, encOptStr])
      cases hirev : inp.in_flight_revision with
      | none =>
        exact evalExprWith_matchOption_none
          (by simp [evalExprWith, lookupVal, encFenceApplyInput, hirev, encOptInt])
          (by simp [ownsLock, hifp, hirev, evalExprWith])
      | some irev =>
        apply evalExprWith_matchOption_some (v := .int irev)
          (by simp [evalExprWith, lookupVal, encFenceApplyInput, hirev, encOptInt])
        simp only [ownsLock, hifp, hirev]
        apply evalExprWith_and
        · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encBasisState]) (by simp [evalExprWith, lookupVal])
        · exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal, encBasisState]) (by simp [evalExprWith, lookupVal])
  · apply evalExprWith_ifThenElse (b := ownsLock) (by simp [evalExprWith, lookupVal])
    cases hown : ownsLock with
    | false =>
      cases hifp : inp.in_flight_phase with
      | none => simp [evalExprWith, lookupVal]
      | some ifp =>
        cases hirev : inp.in_flight_revision with
        | none => simp [evalExprWith, lookupVal]
        | some irev =>
          simp only [ownsLock, hifp, hirev] at hown
          simp [hown, evalExprWith, lookupVal]
    | true =>
      cases hifp : inp.in_flight_phase with
      | none => simp [ownsLock, hifp] at hown
      | some ifp =>
        cases hirev : inp.in_flight_revision with
        | none => simp [ownsLock, hifp, hirev] at hown
        | some irev =>
          simp only [ownsLock, hifp, hirev] at hown
          cases hpre : inp.pre_in_flight_phase with
          | none =>
            exact evalExprWith_matchOption_none
              (by simp [evalExprWith, lookupVal, encFenceApplyInput, hpre, encOptStr])
              (by simp [hown, evalExprWith, lookupVal])
          | some prePhase =>
            exact evalExprWith_matchOption_some (v := .str prePhase)
              (by simp [evalExprWith, lookupVal, encFenceApplyInput, hpre, encOptStr])
              (by simp [hown, evalExprWith, evalFieldExprs,
                    lookupVal, encBasisState, basisConstEnv, oneInt, evalBin, updateFieldList])

private theorem evalCall_fence_pre_sync (fuel : Nat) (inp : FenceApplyInput) (rollbackBase : BasisState) :
    evalCall basisConstEnv basisModule.fns (fuel + 2) "fence_pre_sync"
      (.structVal "FencePreSyncInput" [
        ("req", encFenceApplyInput inp),
        ("rollback_base", encBasisState rollbackBase)
      ]) = .ok (encBasisState (fencePreSync inp rollbackBase)) := by
  unfold evalCall; rw [findFn_fence_pre_sync]
  dsimp only [fnFencePreSync, fencePreSync]
  cases hpb : inp.projected_basis_id with
  | none =>
    exact evalExprWith_matchOption_none
      (by simp [evalExprWith, lookupVal, encFenceApplyInput, hpb, encOptStr])
      (by simp [evalExprWith, lookupVal])
  | some projBid =>
    apply evalExprWith_matchOption_some (v := .str projBid)
      (by simp [evalExprWith, lookupVal, encFenceApplyInput, hpb, encOptStr])
    set projAdv := advanceBasis {
      basis_id := rollbackBase.basis_id, basis_epoch := rollbackBase.basis_epoch,
      facts := rollbackBase.facts, next_basis_id := projBid,
      renewed_facts := inp.projected_renewed_facts
    }
    apply evalExprWith_letIn (rv := encAdvanceBasisOutput projAdv)
    · apply evalExprWith_call (av := encAdvanceBasisInput {
        basis_id := rollbackBase.basis_id, basis_epoch := rollbackBase.basis_epoch,
        facts := rollbackBase.facts, next_basis_id := projBid,
        renewed_facts := inp.projected_renewed_facts
      })
      · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encFenceApplyInput, encAdvanceBasisInput]
      · exact evalCall_advance_basis fuel _
    · set projFacts := stampFactSlots {
        facts := projAdv.facts, set_facts := inp.projected_set_facts, stamp_mode := .Next,
        target_basis_id := projAdv.basis_id, target_basis_epoch := projAdv.basis_epoch,
        live_basis_id := projAdv.basis_id, live_basis_epoch := projAdv.basis_epoch
      }
      apply evalExprWith_letIn (rv := .listVal (projFacts.map encFactSlot))
      · apply evalExprWith_call (av := encStampFactsInput {
          facts := projAdv.facts, set_facts := inp.projected_set_facts, stamp_mode := .Next,
          target_basis_id := projAdv.basis_id, target_basis_epoch := projAdv.basis_epoch,
          live_basis_id := projAdv.basis_id, live_basis_epoch := projAdv.basis_epoch
        })
        · simp [evalExprWith, evalFieldExprs, lookupVal, encAdvanceBasisOutput, encFenceApplyInput,
            encStampFactsInput, encStampMode]
        · exact evalCall_stamp_fact_slots fuel _
      · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encAdvanceBasisOutput,
          basisConstEnv, oneInt, evalBin, updateFieldList, projAdv, projFacts]

private def fenceAbortSpec (rollbackBase working : BasisState) (didProj drifted : Bool) : BasisState :=
  if !didProj then working
  else if !drifted then rollbackBase
  else
    let liveAdv := advanceBasis {
      basis_id := rollbackBase.basis_id
      basis_epoch := rollbackBase.basis_epoch
      facts := rollbackBase.facts
      next_basis_id := working.basis_id
      renewed_facts := []
    }
    { rollbackBase with
      revision := satAdd rollbackBase.revision oneInt
      basis_id := liveAdv.basis_id
      basis_epoch := liveAdv.basis_epoch
      facts := liveAdv.facts }

private theorem evalCall_fence_abort_state (fuel : Nat)
    (rollbackBase working : BasisState) (didProj drifted : Bool) :
    evalCall basisConstEnv basisModule.fns (fuel + 2) "fence_abort_state"
      (.structVal "FenceAbortInput" [
        ("rollback_base", encBasisState rollbackBase),
        ("working", encBasisState working),
        ("did_proj", .bool didProj),
        ("drifted", .bool drifted)
      ]) = .ok (encBasisState (fenceAbortSpec rollbackBase working didProj drifted)) := by
  unfold evalCall; rw [findFn_fence_abort_state]
  dsimp only [fnFenceAbortState, fenceAbortSpec]
  apply evalExprWith_ifThenElse (b := !didProj) (evalExprWith_not (by simp [evalExprWith, lookupVal]))
  cases hdp : didProj with
  | false => simp [evalExprWith, lookupVal]
  | true =>
    simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
    apply evalExprWith_ifThenElse (b := !drifted) (evalExprWith_not (by simp [evalExprWith, lookupVal]))
    cases hdr : drifted with
    | false => simp [evalExprWith, lookupVal]
    | true =>
      simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
      set liveAdv := advanceBasis {
        basis_id := rollbackBase.basis_id, basis_epoch := rollbackBase.basis_epoch,
        facts := rollbackBase.facts, next_basis_id := working.basis_id, renewed_facts := []
      }
      apply evalExprWith_letIn (rv := encAdvanceBasisOutput liveAdv)
      · apply evalExprWith_call (av := encAdvanceBasisInput {
          basis_id := rollbackBase.basis_id, basis_epoch := rollbackBase.basis_epoch,
          facts := rollbackBase.facts, next_basis_id := working.basis_id, renewed_facts := []
        })
        · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encAdvanceBasisInput, encStrList]
        · exact evalCall_advance_basis fuel _
      · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encAdvanceBasisOutput,
          basisConstEnv, oneInt, evalBin, updateFieldList]

private def fencePostSyncSpec (inp : FenceApplyInput) (preSync working abortState : BasisState)
    (expectedBid : String) (expectedEpoch : Int) (didProj projChanged drifted : Bool) : FenceApplyOutput :=
  if inp.drift_policy == .AbortOnDrift &&
      (drifted || working.basis_id != expectedBid || working.basis_epoch != expectedEpoch) then
    {
      kind := .ConflictBasisChanged
      working_state := some working
      pre_sync_state := some preSync
      abort_state := some abortState
      drifted := drifted
      did_speculative_projection := didProj
      projected_basis_changed := projChanged
      missing_fact := none
      missing_fact_stale_basis := none
      matched_step := none
    }
  else if !inp.allowed_phases.contains working.phase then
    {
      kind := .ConflictInvalidPhase
      working_state := some working
      pre_sync_state := some preSync
      abort_state := some abortState
      drifted := drifted
      did_speculative_projection := didProj
      projected_basis_changed := projChanged
      missing_fact := none
      missing_fact_stale_basis := none
      matched_step := none
    }
  else
    let activeNames := activeFactNames {
      basis_id := working.basis_id
      basis_epoch := working.basis_epoch
      facts := working.facts
    }
    match inp.required_facts.find? (fun r => !activeNames.contains r) with
    | some missing =>
      let staleBasis := (working.facts.find? (fun slot => slot.name == missing)).map (·.basis_id)
      {
        kind := .MissingFact
        working_state := some working
        pre_sync_state := some preSync
        abort_state := some abortState
        drifted := drifted
        did_speculative_projection := didProj
        projected_basis_changed := projChanged
        missing_fact := some missing
        missing_fact_stale_basis := staleBasis
        matched_step := none
      }
    | none => {
        kind := .ReadyToApply
        working_state := some working
        pre_sync_state := some preSync
        abort_state := some abortState
        drifted := drifted
        did_speculative_projection := didProj
        projected_basis_changed := projChanged
        missing_fact := none
        missing_fact_stale_basis := none
        matched_step := none
      }

private theorem evalCall_fence_post_sync (fuel : Nat) (inp : FenceApplyInput)
    (preSync working abortState : BasisState) (expectedBid : String) (expectedEpoch : Int)
    (didProj projChanged drifted : Bool) :
    evalCall basisConstEnv basisModule.fns (fuel + 2) "fence_post_sync"
      (.structVal "FencePostSyncInput" [
        ("req", encFenceApplyInput inp),
        ("pre_sync", encBasisState preSync),
        ("working", encBasisState working),
        ("abort_state", encBasisState abortState),
        ("expected_bid", .str expectedBid),
        ("expected_epoch", .int expectedEpoch),
        ("did_proj", .bool didProj),
        ("proj_changed", .bool projChanged),
        ("drifted", .bool drifted)
      ]) = .ok (encFenceApplyOutput (fencePostSyncSpec inp preSync working abortState expectedBid expectedEpoch didProj projChanged drifted)) := by
  unfold evalCall; rw [findFn_fence_post_sync]
  dsimp only [fnFencePostSync, fencePostSyncSpec]
  set postDrift :=
    inp.drift_policy == .AbortOnDrift &&
      (drifted || working.basis_id != expectedBid || working.basis_epoch != expectedEpoch)
  apply evalExprWith_ifThenElse (b := postDrift)
  · simp only [postDrift, Bool.or_assoc]
    apply evalExprWith_and
    · simp [evalExprWith, lookupVal, encFenceApplyInput, evalBin, kValEq_driftPolicy_Abort]
    · apply evalExprWith_or (by simp [evalExprWith, lookupVal])
      · apply evalExprWith_or
        · exact evalExprWith_ne_str (by simp [evalExprWith, lookupVal, encBasisState]) (by simp [evalExprWith, lookupVal])
        · exact evalExprWith_ne_int (by simp [evalExprWith, lookupVal, encBasisState]) (by simp [evalExprWith, lookupVal])
  · cases hpd : postDrift with
    | true =>
      simp [evalExprWith, evalFieldExprs, lookupVal, encFenceApplyOutput,
        encFenceDecisionKind, encOptBasisState, encOptStr]
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte]
      apply evalExprWith_ifThenElse (b := !inp.allowed_phases.contains working.phase)
      · exact evalExprWith_not (evalExprWith_listContains_str
          (by simp [evalExprWith, lookupVal, encFenceApplyInput, encStrList])
          (by simp [evalExprWith, lookupVal, encBasisState]))
      · cases hPh : inp.allowed_phases.contains working.phase with
        | false =>
          simp [evalExprWith, evalFieldExprs, lookupVal, encFenceApplyOutput,
            encFenceDecisionKind, encOptBasisState, encOptStr]
        | true =>
          simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
          set activeNames := activeFactNames {
            basis_id := working.basis_id, basis_epoch := working.basis_epoch, facts := working.facts
          }
          apply evalExprWith_letIn (rv := encStrList activeNames)
          · apply evalExprWith_call (av := encActiveFactsInput {
              basis_id := working.basis_id, basis_epoch := working.basis_epoch, facts := working.facts
            })
            · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encActiveFactsInput]
            · exact evalCall_active_fact_names fuel _
          · have hFindReq := evalExprWith_listFind (c := basisConstEnv)
              (ce := evalCall basisConstEnv basisModule.fns (fuel + 1))
              (env := [("active_names", encStrList activeNames),
                ("inp", .structVal "FencePostSyncInput" [
                  ("req", encFenceApplyInput inp), ("pre_sync", encBasisState preSync),
                  ("working", encBasisState working), ("abort_state", encBasisState abortState),
                  ("expected_bid", .str expectedBid), ("expected_epoch", .int expectedEpoch),
                  ("did_proj", .bool didProj), ("proj_changed", .bool projChanged),
                  ("drifted", .bool drifted)
                ])])
              (xs := .field (.field (.var "inp") "req") "required_facts") (binder := "req_name")
              (pred := .unary .not (.listContains (.var "active_names") (.var "req_name")))
              KVal.str (fun r => !activeNames.contains r) (ls := inp.required_facts)
              (by simp [evalExprWith, lookupVal, encFenceApplyInput, encStrList])
              (fun r => evalExprWith_not (evalExprWith_listContains_str
                (by simp [evalExprWith, lookupVal, encStrList]) (by simp [evalExprWith, lookupVal])))
            cases hreq : inp.required_facts.find? (fun r => !activeNames.contains r) with
            | none =>
              rw [hreq] at hFindReq
              apply evalExprWith_matchOption_none hFindReq
              simp [evalExprWith, evalFieldExprs, lookupVal, encFenceApplyOutput,
                encFenceDecisionKind, encOptBasisState, encOptStr]
            | some missing =>
              rw [hreq] at hFindReq
              apply evalExprWith_matchOption_some hFindReq
              set staleBasis := (working.facts.find? (fun slot => slot.name == missing)).map (·.basis_id)
              apply evalExprWith_letIn (rv := encOptStr staleBasis)
              · have hFindSlot := evalExprWith_listFind (c := basisConstEnv)
                  (ce := evalCall basisConstEnv basisModule.fns (fuel + 1))
                  (env := [("missing", .str missing), ("active_names", encStrList activeNames),
                    ("inp", .structVal "FencePostSyncInput" [
                      ("req", encFenceApplyInput inp), ("pre_sync", encBasisState preSync),
                      ("working", encBasisState working), ("abort_state", encBasisState abortState),
                      ("expected_bid", .str expectedBid), ("expected_epoch", .int expectedEpoch),
                      ("did_proj", .bool didProj), ("proj_changed", .bool projChanged),
                      ("drifted", .bool drifted)
                    ])])
                  (xs := .field (.field (.var "inp") "working") "facts") (binder := "stale_slot")
                  (pred := .bin .eq (.field (.var "stale_slot") "name") (.var "missing"))
                  encFactSlot (fun slot => slot.name == missing) (ls := working.facts)
                  (by simp [evalExprWith, lookupVal, encBasisState])
                  (fun sl => evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encFactSlot])
                    (by simp [evalExprWith, lookupVal]))
                cases hsl : working.facts.find? (fun slot => slot.name == missing) with
                | none =>
                  rw [hsl] at hFindSlot
                  exact evalExprWith_matchOption_none hFindSlot (by simp [staleBasis, hsl, evalExprWith, encOptStr])
                | some sl =>
                  rw [hsl] at hFindSlot
                  exact evalExprWith_matchOption_some hFindSlot
                    (by simp [staleBasis, hsl, evalExprWith, lookupVal, encFactSlot, encOptStr])
              · simp [staleBasis, evalExprWith, evalFieldExprs, lookupVal, encFenceApplyOutput,
                  encFenceDecisionKind, encOptBasisState, encOptStr]

private def fenceAbsentSpec (inp : FenceApplyInput) (rollbackBase : BasisState) : FenceApplyOutput :=
  let storeDrifted : Bool :=
    rollbackBase.basis_id != inp.captured_basis_id ||
      rollbackBase.basis_epoch != inp.captured_basis_epoch
  if inp.drift_policy == .AbortOnDrift && storeDrifted then
    {
      kind := .ConflictBasisChanged
      working_state := some rollbackBase
      pre_sync_state := some rollbackBase
      abort_state := some rollbackBase
      drifted := true
      did_speculative_projection := false
      projected_basis_changed := false
      missing_fact := none
      missing_fact_stale_basis := none
      matched_step := none
    }
  else
    let didProj : Bool := inp.projected_basis_id.isSome
    let preSync : BasisState := fencePreSync inp rollbackBase
    let projChanged : Bool := didProj && preSync.basis_id != rollbackBase.basis_id
    let expectedBid := if didProj then preSync.basis_id else inp.captured_basis_id
    let expectedEpoch := if didProj then preSync.basis_epoch else inp.captured_basis_epoch
    let obsBid := inp.observed_basis_id.getD preSync.basis_id
    let syncAdv := advanceBasis {
      basis_id := preSync.basis_id
      basis_epoch := preSync.basis_epoch
      facts := preSync.facts
      next_basis_id := obsBid
      renewed_facts := []
    }
    let drifted := syncAdv.changed
    let working : BasisState :=
      if drifted then
        { preSync with
          revision := satAdd preSync.revision oneInt
          basis_id := syncAdv.basis_id
          basis_epoch := syncAdv.basis_epoch
          facts := syncAdv.facts }
      else preSync
    let abortState := fenceAbortSpec rollbackBase working didProj drifted
    fencePostSyncSpec inp preSync working abortState expectedBid expectedEpoch didProj projChanged drifted

private theorem evalCall_fence_absent (fuel : Nat) (inp : FenceApplyInput) (rollbackBase : BasisState) :
    evalCall basisConstEnv basisModule.fns (fuel + 3) "fence_absent"
      (.structVal "FenceAbsentInput" [
        ("req", encFenceApplyInput inp),
        ("rollback_base", encBasisState rollbackBase)
      ]) = .ok (encFenceApplyOutput (fenceAbsentSpec inp rollbackBase)) := by
  unfold evalCall; rw [findFn_fence_absent]
  dsimp only [fnFenceAbsent, fenceAbsentSpec]
  set storeDrifted : Bool :=
    rollbackBase.basis_id != inp.captured_basis_id || rollbackBase.basis_epoch != inp.captured_basis_epoch
  apply evalExprWith_letIn (rv := .bool storeDrifted)
  · apply evalExprWith_or
    · exact evalExprWith_ne_str (by simp [evalExprWith, lookupVal, encBasisState])
        (by simp [evalExprWith, lookupVal, encFenceApplyInput])
    · exact evalExprWith_ne_int (by simp [evalExprWith, lookupVal, encBasisState])
        (by simp [evalExprWith, lookupVal, encFenceApplyInput])
  · apply evalExprWith_ifThenElse (b := (inp.drift_policy == .AbortOnDrift && storeDrifted))
    · apply evalExprWith_and
      · simp [evalExprWith, lookupVal, encFenceApplyInput, evalBin, kValEq_driftPolicy_Abort]
      · simp [evalExprWith, lookupVal]
    · cases hEarly : (inp.drift_policy == .AbortOnDrift && storeDrifted) with
      | true =>
        simp [evalExprWith, evalFieldExprs, lookupVal, encFenceApplyOutput,
          encFenceDecisionKind, encOptBasisState, encOptStr]
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte]
        set didProj : Bool := inp.projected_basis_id.isSome
        apply evalExprWith_letIn (rv := .bool didProj)
        · cases hpb : inp.projected_basis_id with
          | none =>
            exact evalExprWith_matchOption_none
              (by simp [evalExprWith, lookupVal, encFenceApplyInput, hpb, encOptStr])
              (by simp [didProj, hpb, evalExprWith])
          | some pbs =>
            exact evalExprWith_matchOption_some (v := .str pbs)
              (by simp [evalExprWith, lookupVal, encFenceApplyInput, hpb, encOptStr])
              (by simp [didProj, hpb, evalExprWith])
        · set preSync : BasisState := fencePreSync inp rollbackBase
          apply evalExprWith_letIn (rv := encBasisState preSync)
          · apply evalExprWith_call (av := .structVal "FencePreSyncInput" [
              ("req", encFenceApplyInput inp), ("rollback_base", encBasisState rollbackBase)
            ])
            · simp [evalExprWith, evalFieldExprs, lookupVal]
            · exact evalCall_fence_pre_sync fuel inp rollbackBase
          · set projChanged : Bool := didProj && preSync.basis_id != rollbackBase.basis_id
            apply evalExprWith_letIn (rv := .bool projChanged)
            · apply evalExprWith_and (by simp [evalExprWith, lookupVal])
              · exact evalExprWith_ne_str (by simp [evalExprWith, lookupVal, encBasisState])
                  (by simp [evalExprWith, lookupVal, encBasisState])
            · set expectedBid := if didProj then preSync.basis_id else inp.captured_basis_id
              set expectedEpoch := if didProj then preSync.basis_epoch else inp.captured_basis_epoch
              apply evalExprWith_letIn (rv := .str expectedBid)
              · apply evalExprWith_ifThenElse (b := didProj) (by simp [evalExprWith, lookupVal])
                cases hdp : didProj <;> simp [expectedBid, hdp, evalExprWith, lookupVal, encBasisState, encFenceApplyInput]
              · apply evalExprWith_letIn (rv := .int expectedEpoch)
                · apply evalExprWith_ifThenElse (b := didProj) (by simp [evalExprWith, lookupVal])
                  cases hdp : didProj <;> simp [expectedEpoch, hdp, evalExprWith, lookupVal, encBasisState, encFenceApplyInput]
                · set obsBid := inp.observed_basis_id.getD preSync.basis_id
                  apply evalExprWith_letIn (rv := .str obsBid)
                  · cases hob : inp.observed_basis_id with
                    | none =>
                      exact evalExprWith_matchOption_none
                        (by simp [evalExprWith, lookupVal, encFenceApplyInput, hob, encOptStr])
                        (by simp [obsBid, hob, evalExprWith, lookupVal, encBasisState])
                    | some b =>
                      exact evalExprWith_matchOption_some (v := .str b)
                        (by simp [evalExprWith, lookupVal, encFenceApplyInput, hob, encOptStr])
                        (by simp [obsBid, hob, evalExprWith, lookupVal])
                  · set syncAdv := advanceBasis {
                      basis_id := preSync.basis_id, basis_epoch := preSync.basis_epoch,
                      facts := preSync.facts, next_basis_id := obsBid, renewed_facts := []
                    }
                    apply evalExprWith_letIn (rv := encAdvanceBasisOutput syncAdv)
                    · apply evalExprWith_call (av := encAdvanceBasisInput {
                        basis_id := preSync.basis_id, basis_epoch := preSync.basis_epoch,
                        facts := preSync.facts, next_basis_id := obsBid, renewed_facts := []
                      })
                      · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encAdvanceBasisInput, encStrList]
                      · exact evalCall_advance_basis (fuel + 1) _
                    · set drifted := syncAdv.changed
                      apply evalExprWith_letIn (rv := .bool drifted) (by simp [drifted, evalExprWith, lookupVal, encAdvanceBasisOutput])
                      set working : BasisState :=
                        if drifted then
                          { revision := satAdd preSync.revision oneInt
                            phase := preSync.phase
                            basis_id := syncAdv.basis_id
                            basis_epoch := syncAdv.basis_epoch
                            facts := syncAdv.facts
                            ledger := preSync.ledger
                            open_obls := preSync.open_obls }
                        else preSync
                      apply evalExprWith_letIn (rv := encBasisState working)
                      · apply evalExprWith_ifThenElse (b := drifted) (by simp [evalExprWith, lookupVal])
                        cases hdr : drifted <;>
                          simp [working, hdr, encBasisState, encAdvanceBasisOutput, basisConstEnv, oneInt,
                            evalExprWith, evalFieldExprs, lookupVal, evalBin, updateFieldList]
                      · set abortState := fenceAbortSpec rollbackBase working didProj drifted
                        apply evalExprWith_letIn (rv := encBasisState abortState)
                        · apply evalExprWith_call (av := .structVal "FenceAbortInput" [
                            ("rollback_base", encBasisState rollbackBase), ("working", encBasisState working),
                            ("did_proj", .bool didProj), ("drifted", .bool drifted)
                          ])
                          · simp [evalExprWith, evalFieldExprs, lookupVal]
                          · exact evalCall_fence_abort_state fuel rollbackBase working didProj drifted
                        · apply evalExprWith_call (av := .structVal "FencePostSyncInput" [
                            ("req", encFenceApplyInput inp), ("pre_sync", encBasisState preSync),
                            ("working", encBasisState working), ("abort_state", encBasisState abortState),
                            ("expected_bid", .str expectedBid), ("expected_epoch", .int expectedEpoch),
                            ("did_proj", .bool didProj), ("proj_changed", .bool projChanged),
                            ("drifted", .bool drifted)
                          ])
                          · simp [evalExprWith, evalFieldExprs, lookupVal]
                          · exact evalCall_fence_post_sync fuel inp preSync working abortState expectedBid expectedEpoch didProj projChanged drifted

private theorem evalCall_evaluate_fence_apply (fuel : Nat) (inp : FenceApplyInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 4) "evaluate_fence_apply" (encFenceApplyInput inp) =
      .ok (encFenceApplyOutput (evaluateFenceApply inp)) := by
  unfold evalCall; rw [findFn_evaluate_fence_apply]
  dsimp only [fnEvaluateFenceApply, evaluateFenceApply]
  cases hex : inp.existing with
  | none =>
    apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encFenceApplyInput, hex, encOptBasisState])
    simp [evalExprWith, evalFieldExprs, encFenceApplyOutput, encFenceDecisionKind, encOptBasisState, encOptStr]
  | some cur =>
    dsimp only
    apply evalExprWith_matchOption_some (v := encBasisState cur)
      (by simp [evalExprWith, lookupVal, encFenceApplyInput, hex, encOptBasisState])
    set rollbackBase : BasisState := fenceRollbackBase inp cur
    apply evalExprWith_letIn (rv := encBasisState rollbackBase)
    · apply evalExprWith_call (av := .structVal "FenceRollbackInput" [
        ("req", encFenceApplyInput inp), ("cur", encBasisState cur)
      ])
      · simp [evalExprWith, evalFieldExprs, lookupVal]
      · exact evalCall_fence_rollback_base (fuel + 2) inp cur
    · set lk := lookupLedger { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name }
      apply evalExprWith_letIn (rv := encLookupLedgerOutput lk)
      · apply evalExprWith_call (av := encLookupLedgerInput { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name })
        · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encFenceApplyInput, encLookupLedgerInput]
        · exact evalCall_lookup_ledger (fuel + 2) _
      · cases hst : lk.status with
        | Replay =>
          simp [lk, encLookupLedgerOutput, encLedgerLookupStatus, hst, evalExprWith, evalEnumArms,
            evalFieldExprs, lookupVal, encFenceApplyOutput, encFenceDecisionKind, encOptBasisState, encOptStr]
        | OpMismatch =>
          simp [lk, rollbackBase, encLookupLedgerOutput, encLedgerLookupStatus, hst, evalExprWith, evalEnumArms,
            evalFieldExprs, lookupVal, encFenceApplyOutput, encFenceDecisionKind, encOptBasisState, encOptStr]
        | Absent =>
          dsimp only
          apply evalExprWith_matchEnum (enumName := "LedgerLookupStatus") (variant := "Absent")
            (by simp [evalExprWith, lookupVal, encLookupLedgerOutput, encLedgerLookupStatus, hst]) rfl
          apply evalExprWith_call (av := .structVal "FenceAbsentInput" [
            ("req", encFenceApplyInput inp), ("rollback_base", encBasisState rollbackBase)
          ])
          · simp [evalExprWith, evalFieldExprs, lookupVal]
          · exact evalCall_fence_absent fuel inp rollbackBase

theorem eval_evaluate_fence_apply (inp : FenceApplyInput) :
    evalModuleFn basisModule "evaluate_fence_apply" (encFenceApplyInput inp) =
      .ok (encFenceApplyOutput (evaluateFenceApply inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_evaluate_fence_apply (basisModule.fns.length - 3) inp

private def commitBuildFactsSpec (inp : CommitApplyInput) (originState : BasisState)
    (resolvedBid : String) : Int × List FactSlot :=
  let adv := advanceBasis {
    basis_id := originState.basis_id
    basis_epoch := originState.basis_epoch
    facts := originState.facts
    next_basis_id := resolvedBid
    renewed_facts := inp.renewed_facts
  }
  let basisAdvanced : Bool := adv.changed || inp.projected_basis_changed || inp.drifted
  let postAdvEpoch : Int :=
    if adv.basis_epoch ≥ inp.working_state.basis_epoch then adv.basis_epoch
    else inp.working_state.basis_epoch
  let normFacts := adv.facts.map fun slot =>
    if slot.origin == .Renewed then { slot with basis_epoch := some postAdvEpoch } else slot
  let rev := revokeFacts {
    basis_id := resolvedBid
    basis_epoch := postAdvEpoch
    facts := normFacts
    basis_already_advanced := basisAdvanced
    revoke_specs := inp.revoke_specs
  }
  let targetBid := match inp.stamp_mode with | .Captured => inp.captured_basis_id | .Next => resolvedBid
  let targetEpoch := match inp.stamp_mode with | .Captured => inp.captured_basis_epoch | .Next => rev.basis_epoch
  let finalFacts := stampFactSlots {
    facts := rev.facts
    set_facts := inp.set_facts
    stamp_mode := inp.stamp_mode
    target_basis_id := targetBid
    target_basis_epoch := targetEpoch
    live_basis_id := resolvedBid
    live_basis_epoch := rev.basis_epoch
  }
  (rev.basis_epoch, finalFacts)

private theorem evalCall_commit_build_facts (fuel : Nat) (inp : CommitApplyInput)
    (originState : BasisState) (resolvedBid : String) :
    evalCall basisConstEnv basisModule.fns (fuel + 2) "commit_build_facts"
      (.structVal "CommitFactsInput" [
        ("req", encCommitApplyInput inp),
        ("origin_state", encBasisState originState),
        ("resolved_basis_id", .str resolvedBid)
      ]) =
      let res := commitBuildFactsSpec inp originState resolvedBid
      .ok (.structVal "CommitFactsOutput" [
        ("basis_epoch", .int res.1),
        ("facts", .listVal (res.2.map encFactSlot))
      ]) := by
  unfold evalCall; rw [findFn_commit_build_facts]
  dsimp only [fnCommitBuildFacts, commitBuildFactsSpec]
  set adv := advanceBasis {
    basis_id := originState.basis_id, basis_epoch := originState.basis_epoch,
    facts := originState.facts, next_basis_id := resolvedBid, renewed_facts := inp.renewed_facts
  }
  apply evalExprWith_letIn (rv := encAdvanceBasisOutput adv)
  · apply evalExprWith_call (av := encAdvanceBasisInput {
      basis_id := originState.basis_id, basis_epoch := originState.basis_epoch,
      facts := originState.facts, next_basis_id := resolvedBid, renewed_facts := inp.renewed_facts
    })
    · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encCommitApplyInput, encAdvanceBasisInput]
    · exact evalCall_advance_basis fuel _
  · set basisAdvanced : Bool := adv.changed || inp.projected_basis_changed || inp.drifted
    apply evalExprWith_letIn (rv := .bool basisAdvanced)
    · simp only [basisAdvanced, Bool.or_assoc]
      apply evalExprWith_or (by simp [evalExprWith, lookupVal, encAdvanceBasisOutput])
      · apply evalExprWith_or <;> simp [evalExprWith, lookupVal, encCommitApplyInput]
    · set postAdvEpoch : Int :=
        if adv.basis_epoch ≥ inp.working_state.basis_epoch then adv.basis_epoch
        else inp.working_state.basis_epoch
      apply evalExprWith_letIn (rv := .int postAdvEpoch)
      · exact evalExprWith_max (by simp [evalExprWith, lookupVal, encAdvanceBasisOutput])
          (by simp [evalExprWith, lookupVal, encCommitApplyInput, encBasisState])
      · set normFacts := adv.facts.map fun slot =>
          if slot.origin == .Renewed then { slot with basis_epoch := some postAdvEpoch } else slot
        apply evalExprWith_letIn (rv := .listVal (normFacts.map encFactSlot))
        · apply evalExprWith_listMap encFactSlot encFactSlot
          · simp [evalExprWith, lookupVal, encAdvanceBasisOutput]
          · intro sl
            apply evalExprWith_ifThenElse (b := (sl.origin == .Renewed))
            · cases hor : sl.origin <;>
                (simp [hor, encFactSlot, encFactOrigin, evalExprWith, lookupVal, evalBin, kValEq]; rfl)
            · cases hor : sl.origin with
              | Renewed =>
                have heq : (FactOrigin.Renewed == FactOrigin.Renewed) = true := rfl
                simp [hor, heq, encFactSlot, encFactOrigin, encOptInt, evalExprWith, evalFieldExprs, lookupVal, updateFieldList]
              | KeepExisting =>
                have hne : (FactOrigin.KeepExisting == FactOrigin.Renewed) = false := rfl
                simp [hne, evalExprWith, lookupVal]
              | SetCaptured =>
                have hne : (FactOrigin.SetCaptured == FactOrigin.Renewed) = false := rfl
                simp [hne, evalExprWith, lookupVal]
              | SetNext =>
                have hne : (FactOrigin.SetNext == FactOrigin.Renewed) = false := rfl
                simp [hne, evalExprWith, lookupVal]
        · set rev := revokeFacts {
            basis_id := resolvedBid, basis_epoch := postAdvEpoch, facts := normFacts,
            basis_already_advanced := basisAdvanced, revoke_specs := inp.revoke_specs
          }
          apply evalExprWith_letIn (rv := encRevokeFactsOutput rev)
          · apply evalExprWith_call (av := encRevokeFactsInput {
              basis_id := resolvedBid, basis_epoch := postAdvEpoch, facts := normFacts,
              basis_already_advanced := basisAdvanced, revoke_specs := inp.revoke_specs
            })
            · simp [evalExprWith, evalFieldExprs, lookupVal, encCommitApplyInput, encRevokeFactsInput]
            · exact evalCall_revoke_facts fuel _
          · set targetBid := match inp.stamp_mode with | .Captured => inp.captured_basis_id | .Next => resolvedBid
            set targetEpoch := match inp.stamp_mode with | .Captured => inp.captured_basis_epoch | .Next => rev.basis_epoch
            apply evalExprWith_letIn (rv := .str targetBid)
            · cases hsm : inp.stamp_mode <;>
                simp [targetBid, hsm, encStampMode, encCommitApplyInput, evalExprWith, evalEnumArms, lookupVal]
            · apply evalExprWith_letIn (rv := .int targetEpoch)
              · cases hsm : inp.stamp_mode <;>
                  simp [targetEpoch, hsm, encStampMode, encCommitApplyInput, encRevokeFactsOutput,
                    evalExprWith, evalEnumArms, lookupVal]
              · set finalFacts := stampFactSlots {
                  facts := rev.facts, set_facts := inp.set_facts, stamp_mode := inp.stamp_mode,
                  target_basis_id := targetBid, target_basis_epoch := targetEpoch,
                  live_basis_id := resolvedBid, live_basis_epoch := rev.basis_epoch
                }
                apply evalExprWith_letIn (rv := .listVal (finalFacts.map encFactSlot))
                · apply evalExprWith_call (av := encStampFactsInput {
                    facts := rev.facts, set_facts := inp.set_facts, stamp_mode := inp.stamp_mode,
                    target_basis_id := targetBid, target_basis_epoch := targetEpoch,
                    live_basis_id := resolvedBid, live_basis_epoch := rev.basis_epoch
                  })
                  · simp [evalExprWith, evalFieldExprs, lookupVal, encRevokeFactsOutput, encCommitApplyInput, encStampFactsInput]
                  · exact evalCall_stamp_fact_slots fuel _
                · simp only [evalExprWith, evalFieldExprs, lookupVal, encRevokeFactsOutput]
                  rfl

private theorem evalCall_consume_obls (fuel : Nat) (inp : ConsumeOblsInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "consume_obls" (encConsumeOblsInput inp) =
      .ok (encConsumeOblsOutput (consumeObls inp)) := by
  unfold evalCall; rw [findFn_consume_obls]
  dsimp only [fnConsumeObls, consumeObls]
  apply evalExprWith_listFold KVal.str encConsumeOblsOutput
  · simp [evalExprWith, lookupVal, encConsumeOblsInput, encStrList]
  · simp [evalExprWith, evalFieldExprs, lookupVal, encConsumeOblsInput, encConsumeOblsOutput, encOptStr]
  · intro acc obl
    cases hmo : acc.missing_obl with
    | some m =>
      apply evalExprWith_matchOption_some (v := .str m)
        (by simp [evalExprWith, lookupVal, encConsumeOblsOutput, hmo, encOptStr])
      simp [evalExprWith, lookupVal]
    | none =>
      apply evalExprWith_matchOption_none
        (by simp [evalExprWith, lookupVal, encConsumeOblsOutput, hmo, encOptStr])
      apply evalExprWith_ifThenElse (b := acc.remaining_obls.contains obl)
      · exact evalExprWith_listContains_str
          (by simp [evalExprWith, lookupVal, encConsumeOblsOutput, encStrList])
          (by simp [evalExprWith, lookupVal])
      · cases hhas : acc.remaining_obls.contains obl with
        | true =>
          simp only [↓reduceIte]
          have hRem := evalExprWith_listRemoveFirstWhere (c := basisConstEnv)
            (ce := evalCall basisConstEnv basisModule.fns fuel)
            (env := [("obl", .str obl), ("obl_acc", encConsumeOblsOutput acc), ("inp", encConsumeOblsInput inp)])
            (xs := .field (.var "obl_acc") "remaining_obls") (binder := "cur_obl")
            (pred := .bin .eq (.var "cur_obl") (.var "obl"))
            KVal.str (fun curObl => curObl == obl) (ls := acc.remaining_obls)
            (by simp [evalExprWith, lookupVal, encConsumeOblsOutput, encStrList])
            (fun curObl => evalExprWith_eq_str (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal]))
          rw [evalExprWith, evalFieldExprs, hRem]
          rfl
        | false =>
          simp [evalExprWith, evalFieldExprs, lookupVal, encConsumeOblsOutput, encOptStr]

private def commitApplyAbsentSpec (inp : CommitApplyInput) : CommitApplyOutput :=
  let oblRes := consumeObls {
    open_obls := inp.working_state.open_obls
    consume_obls := inp.consume_obls
  }
  match oblRes.missing_obl with
  | some missing => {
      kind := .MissingObligation
      committed_state := inp.working_state
      renewal_origin := .Working
      matched_step := none
      missing_obl := some missing
    }
  | none =>
    let resolvedPhase := match inp.next_phase with | none => inp.working_state.phase | some np => np
    let hasNextBasis := inp.next_basis_id.isSome
    let resolvedBid := match inp.next_basis_id with | none => inp.working_state.basis_id | some nb => nb
    let usePreSync : Bool :=
      hasNextBasis &&
        inp.pre_sync_state.basis_id == inp.captured_basis_id &&
        inp.pre_sync_state.basis_epoch == inp.captured_basis_epoch &&
        (inp.working_state.basis_id == resolvedBid ||
          inp.working_state.basis_id == inp.pre_sync_state.basis_id)
    let originKind : RenewalOrigin := if usePreSync then .PreSync else .Working
    let originState : BasisState := if usePreSync then inp.pre_sync_state else inp.working_state
    let factOut := commitBuildFactsSpec inp originState resolvedBid
    let nextObls := inp.acquire_obls ++ oblRes.remaining_obls
    let nextLedger := appendLedger {
      ledger := inp.working_state.ledger
      commit_key := inp.commit_key
      step_name := inp.step_name
      max_entries := inp.max_ledger_entries
    }
    let committed : BasisState := {
      revision := satAdd inp.working_state.revision oneInt
      phase := resolvedPhase
      basis_id := resolvedBid
      basis_epoch := factOut.1
      facts := factOut.2
      ledger := nextLedger
      open_obls := nextObls
    }
    {
      kind := .Committed
      committed_state := committed
      renewal_origin := originKind
      matched_step := none
      missing_obl := none
    }

private theorem evalCall_commit_apply_absent (fuel : Nat) (inp : CommitApplyInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 3) "commit_apply_absent" (encCommitApplyInput inp) =
      .ok (encCommitApplyOutput (commitApplyAbsentSpec inp)) := by
  unfold evalCall; rw [findFn_commit_apply_absent]
  dsimp only [fnCommitApplyAbsent, commitApplyAbsentSpec]
  set oblRes := consumeObls { open_obls := inp.working_state.open_obls, consume_obls := inp.consume_obls }
  apply evalExprWith_letIn (rv := encConsumeOblsOutput oblRes)
  · apply evalExprWith_call (av := encConsumeOblsInput {
      open_obls := inp.working_state.open_obls, consume_obls := inp.consume_obls
    })
    · simp [evalExprWith, evalFieldExprs, lookupVal, encCommitApplyInput, encBasisState, encConsumeOblsInput]
    · exact evalCall_consume_obls (fuel + 1) _
  · cases hmiss : oblRes.missing_obl with
    | some missing =>
      apply evalExprWith_matchOption_some (v := .str missing)
        (by simp [evalExprWith, lookupVal, encConsumeOblsOutput, hmiss, encOptStr])
      simp [evalExprWith, evalFieldExprs, lookupVal, encCommitApplyInput, encCommitApplyOutput,
        encCommitDecisionKind, encRenewalOrigin, encOptStr]
    | none =>
      apply evalExprWith_matchOption_none
        (by simp [evalExprWith, lookupVal, encConsumeOblsOutput, hmiss, encOptStr])
      set resolvedPhase := match inp.next_phase with | none => inp.working_state.phase | some np => np
      apply evalExprWith_letIn (rv := .str resolvedPhase)
      · cases hnp : inp.next_phase with
        | none =>
          exact evalExprWith_matchOption_none
            (by simp [evalExprWith, lookupVal, encCommitApplyInput, hnp, encOptStr])
            (by simp [resolvedPhase, hnp, evalExprWith, lookupVal, encCommitApplyInput, encBasisState])
        | some np =>
          exact evalExprWith_matchOption_some (v := .str np)
            (by simp [evalExprWith, lookupVal, encCommitApplyInput, hnp, encOptStr])
            (by simp [resolvedPhase, hnp, evalExprWith, lookupVal])
      · set hasNextBasis := inp.next_basis_id.isSome
        apply evalExprWith_letIn (rv := .bool hasNextBasis)
        · cases hnb : inp.next_basis_id with
          | none =>
            exact evalExprWith_matchOption_none
              (by simp [evalExprWith, lookupVal, encCommitApplyInput, hnb, encOptStr])
              (by simp [hasNextBasis, hnb, evalExprWith])
          | some nbs =>
            exact evalExprWith_matchOption_some (v := .str nbs)
              (by simp [evalExprWith, lookupVal, encCommitApplyInput, hnb, encOptStr])
              (by simp [hasNextBasis, hnb, evalExprWith])
        · set resolvedBid := match inp.next_basis_id with | none => inp.working_state.basis_id | some nb => nb
          apply evalExprWith_letIn (rv := .str resolvedBid)
          · cases hnb : inp.next_basis_id with
            | none =>
              exact evalExprWith_matchOption_none
                (by simp [evalExprWith, lookupVal, encCommitApplyInput, hnb, encOptStr])
                (by simp [resolvedBid, hnb, evalExprWith, lookupVal, encCommitApplyInput, encBasisState])
            | some nb =>
              exact evalExprWith_matchOption_some (v := .str nb)
                (by simp [evalExprWith, lookupVal, encCommitApplyInput, hnb, encOptStr])
                (by simp [resolvedBid, hnb, evalExprWith, lookupVal])
          · set usePreSync : Bool :=
              hasNextBasis &&
                inp.pre_sync_state.basis_id == inp.captured_basis_id &&
                inp.pre_sync_state.basis_epoch == inp.captured_basis_epoch &&
                (inp.working_state.basis_id == resolvedBid ||
                  inp.working_state.basis_id == inp.pre_sync_state.basis_id)
            apply evalExprWith_letIn (rv := .bool usePreSync)
            · simp only [usePreSync, Bool.and_assoc]
              apply evalExprWith_and (by simp [evalExprWith, lookupVal])
              · apply evalExprWith_and
                · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encCommitApplyInput, encBasisState])
                    (by simp [evalExprWith, lookupVal, encCommitApplyInput])
                · apply evalExprWith_and
                  · exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal, encCommitApplyInput, encBasisState])
                      (by simp [evalExprWith, lookupVal, encCommitApplyInput])
                  · apply evalExprWith_or
                    · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encCommitApplyInput, encBasisState])
                        (by simp [evalExprWith, lookupVal])
                    · exact evalExprWith_eq_str (by simp [evalExprWith, lookupVal, encCommitApplyInput, encBasisState])
                        (by simp [evalExprWith, lookupVal, encCommitApplyInput, encBasisState])
            · set originKind : RenewalOrigin := if usePreSync then .PreSync else .Working
              set originState : BasisState := if usePreSync then inp.pre_sync_state else inp.working_state
              apply evalExprWith_letIn (rv := encRenewalOrigin originKind)
              · apply evalExprWith_ifThenElse (b := usePreSync) (by simp [evalExprWith, lookupVal])
                cases hup : usePreSync <;> simp [originKind, hup, encRenewalOrigin, evalExprWith]
              · apply evalExprWith_letIn (rv := encBasisState originState)
                · apply evalExprWith_ifThenElse (b := usePreSync) (by simp [evalExprWith, lookupVal])
                  cases hup : usePreSync <;> simp [originState, hup, encCommitApplyInput, evalExprWith, lookupVal]
                · set factOut := commitBuildFactsSpec inp originState resolvedBid
                  apply evalExprWith_letIn (rv := .structVal "CommitFactsOutput" [
                    ("basis_epoch", .int factOut.1),
                    ("facts", .listVal (factOut.2.map encFactSlot))
                  ])
                  · apply evalExprWith_call (av := .structVal "CommitFactsInput" [
                      ("req", encCommitApplyInput inp),
                      ("origin_state", encBasisState originState),
                      ("resolved_basis_id", .str resolvedBid)
                    ])
                    · simp [evalExprWith, evalFieldExprs, lookupVal]
                    · exact evalCall_commit_build_facts fuel inp originState resolvedBid
                  · set nextObls := inp.acquire_obls ++ oblRes.remaining_obls
                    apply evalExprWith_letIn (rv := encStrList nextObls)
                    · simp [nextObls, encStrList, evalExprWith, lookupVal, encCommitApplyInput,
                        encConsumeOblsOutput, List.map_append]
                    · set nextLedger := appendLedger {
                        ledger := inp.working_state.ledger, commit_key := inp.commit_key,
                        step_name := inp.step_name, max_entries := inp.max_ledger_entries
                      }
                      apply evalExprWith_letIn (rv := .listVal (nextLedger.map encLedgerEntry))
                      · apply evalExprWith_call (av := encAppendLedgerInput {
                          ledger := inp.working_state.ledger, commit_key := inp.commit_key,
                          step_name := inp.step_name, max_entries := inp.max_ledger_entries
                        })
                        · simp [evalExprWith, evalFieldExprs, lookupVal, encCommitApplyInput, encBasisState, encAppendLedgerInput]
                        · exact evalCall_append_ledger (fuel + 1) _
                      · set committed : BasisState := {
                          revision := satAdd inp.working_state.revision oneInt, phase := resolvedPhase,
                          basis_id := resolvedBid, basis_epoch := factOut.1,
                          facts := factOut.2, ledger := nextLedger, open_obls := nextObls
                        }
                        apply evalExprWith_letIn (rv := encBasisState committed)
                        · simp [committed, encBasisState, evalExprWith, evalFieldExprs, lookupVal,
                            encCommitApplyInput, basisConstEnv, oneInt, evalBin]
                        · simp only [evalExprWith, evalFieldExprs, lookupVal, encCommitApplyOutput,
                            encCommitDecisionKind, encOptStr]
                          rfl

private theorem evalCall_evaluate_commit_apply (fuel : Nat) (inp : CommitApplyInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 4) "evaluate_commit_apply" (encCommitApplyInput inp) =
      .ok (encCommitApplyOutput (evaluateCommitApply inp)) := by
  unfold evalCall; rw [findFn_evaluate_commit_apply]
  dsimp only [fnEvaluateCommitApply, evaluateCommitApply]
  set lk := lookupLedger { ledger := inp.working_state.ledger, commit_key := inp.commit_key, step_name := inp.step_name }
  apply evalExprWith_letIn (rv := encLookupLedgerOutput lk)
  · apply evalExprWith_call (av := encLookupLedgerInput {
      ledger := inp.working_state.ledger, commit_key := inp.commit_key, step_name := inp.step_name
    })
    · simp [evalExprWith, evalFieldExprs, lookupVal, encCommitApplyInput, encBasisState, encLookupLedgerInput]
    · exact evalCall_lookup_ledger (fuel + 2) _
  · cases hst : lk.status with
    | Replay =>
      simp [lk, encLookupLedgerOutput, encLedgerLookupStatus, hst, evalExprWith, evalEnumArms,
        evalFieldExprs, lookupVal, encCommitApplyInput, encCommitApplyOutput,
        encCommitDecisionKind, encRenewalOrigin, encOptStr]
    | OpMismatch =>
      simp [lk, encLookupLedgerOutput, encLedgerLookupStatus, hst, evalExprWith, evalEnumArms,
        evalFieldExprs, lookupVal, encCommitApplyInput, encCommitApplyOutput,
        encCommitDecisionKind, encRenewalOrigin, encOptStr]
    | Absent =>
      dsimp only
      apply evalExprWith_matchEnum (enumName := "LedgerLookupStatus") (variant := "Absent")
        (by simp [evalExprWith, lookupVal, encLookupLedgerOutput, encLedgerLookupStatus, hst]) rfl
      apply evalExprWith_call (av := encCommitApplyInput inp)
      · simp [evalExprWith, lookupVal]
      · exact evalCall_commit_apply_absent fuel inp

theorem eval_evaluate_commit_apply (inp : CommitApplyInput) :
    evalModuleFn basisModule "evaluate_commit_apply" (encCommitApplyInput inp) =
      .ok (encCommitApplyOutput (evaluateCommitApply inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_evaluate_commit_apply (basisModule.fns.length - 3) inp

private theorem evalCall_evaluate_abandon (fuel : Nat) (inp : AbandonEvalInput) :
    evalCall basisConstEnv basisModule.fns (fuel + 1) "evaluate_abandon" (encAbandonEvalInput inp) =
      .ok (encAbandonEvalOutput (evaluateAbandon inp)) := by
  unfold evalCall; rw [findFn_evaluate_abandon]
  dsimp only [fnEvaluateAbandon, evaluateAbandon]
  cases hcur : inp.current with
  | none =>
    apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encAbandonEvalInput, hcur, encOptBasisState])
    simp [evalExprWith, evalFieldExprs, encAbandonEvalOutput, encOptBasisState, encStrList]
  | some cur =>
    apply evalExprWith_matchOption_some (v := encBasisState cur)
      (by simp [evalExprWith, lookupVal, encAbandonEvalInput, hcur, encOptBasisState])
    apply evalExprWith_letIn (rv := encBasisState { cur with revision := satAdd cur.revision oneInt, phase := inp.terminal_phase, open_obls := [] })
    · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encAbandonEvalInput,
        basisConstEnv, oneInt, evalBin, updateFieldList, encStrList]
    · simp [evalExprWith, evalFieldExprs, lookupVal, encBasisState, encAbandonEvalOutput, encOptBasisState]

theorem eval_evaluate_abandon (inp : AbandonEvalInput) :
    evalModuleFn basisModule "evaluate_abandon" (encAbandonEvalInput inp) =
      .ok (encAbandonEvalOutput (evaluateAbandon inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_basis]
  exact evalCall_evaluate_abandon basisModule.fns.length inp

/-! ## 3. Refinement Proofs (`BasisEngineFixed` on `epoch := Nat`, `ContractCore.Protocol`, & Hardening) -/

private theorem satAdd_one_eq {e : Int} (hlo : 0 ≤ e) (hhi : e < maxInt53) :
    satAdd e oneInt = e + 1 := by
  unfold satAdd oneInt clampInt53 maxInt53 minInt53 at *
  split
  · omega
  · split <;> omega

/-- **Theorem 13a (Monotonic Epoch, Epoch-Fenced Stale Retention, ABA Non-Resurrection & Unbound Fact Preservation):**
    Advancing to a different basis strictly increments `basis_epoch` (`e + 1 > e`),
    ensures every active bound slot on `(next_basis_id, e + 1)` was explicitly renewed,
    retains every non-renewed bound slot in `storedFacts` with its original `basis_id`
    fenced to an epoch `≤ e` (making ABA `A → B → A` resurrection impossible for ALL
    future epochs `≥ e + 1`, even for legacy epochless slots), and preserves every
    `bound_to_basis = false` fact untouched. -/
theorem basisKernel_advance_basis_monotonic_and_no_aba
    (inp : AdvanceBasisInput)
    (hlo : 0 ≤ inp.basis_epoch)
    (hhi : inp.basis_epoch < maxInt53)
    (hdiff : inp.next_basis_id ≠ inp.basis_id) :
    let out := advanceBasis inp
    out.changed = true ∧
    out.basis_epoch = inp.basis_epoch + 1 ∧
    (∀ slot ∈ out.facts, slot.bound_to_basis = true →
      (slot.basis_id = inp.next_basis_id ∧
        slot.basis_epoch = some (inp.basis_epoch + 1) ∧
        inp.renewed_facts.contains slot.name = true) ∨
      (∃ fe, slot.basis_epoch = some fe ∧ fe ≤ inp.basis_epoch ∧
        ∀ futureBid futureEp, inp.basis_epoch + 1 ≤ futureEp →
          isBoundSlotActive futureBid futureEp slot = false)) ∧
    (∀ slot ∈ inp.facts, slot.bound_to_basis = false →
      { slot with origin := .KeepExisting } ∈ out.facts) ∧
    (∀ slot ∈ inp.facts, slot.bound_to_basis = true →
      ∃ outSlot ∈ out.facts, outSlot.name = slot.name ∧
        (outSlot.origin = .Renewed ∨ outSlot.basis_id = slot.basis_id)) := by
  have hne : (inp.next_basis_id == inp.basis_id) = false := beq_false_of_ne hdiff
  have hsat : satAdd inp.basis_epoch oneInt = inp.basis_epoch + 1 := satAdd_one_eq hlo hhi
  simp only [advanceBasis, hne, Bool.false_eq_true, ↓reduceIte, hsat]
  refine ⟨trivial, trivial, ?_, ?_, ?_⟩
  · intro slot hmem hbound
    rw [List.mem_map] at hmem
    rcases hmem with ⟨orig, _, rfl⟩
    cases hob : orig.bound_to_basis with
    | false => simp [hob] at hbound
    | true =>
      simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
      cases hren : (orig.basis_id == inp.basis_id &&
          (match orig.basis_epoch with | none => true | some fe => fe == inp.basis_epoch) &&
          inp.renewed_facts.contains orig.name) with
      | true =>
        simp only [↓reduceIte]
        left
        simp only [Bool.and_eq_true] at hren
        exact ⟨trivial, trivial, hren.2⟩
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte]
        right
        set fe' := match orig.basis_epoch with
          | none => inp.basis_epoch
          | some fe => if fe ≤ inp.basis_epoch then fe else inp.basis_epoch
        have hfeLe : fe' ≤ inp.basis_epoch := by
          dsimp only [fe']
          cases orig.basis_epoch with
          | none => exact Int.le_refl _
          | some fe => split <;> omega
        refine ⟨fe', rfl, hfeLe, fun futureBid futureEp hFuture => ?_⟩
        change (true && orig.basis_id == futureBid && (fe' == futureEp)) = false
        have hNeq : (fe' == futureEp) = false := beq_false_of_ne (by omega)
        simp [hNeq]
  · intro slot hmem hnotbound
    rw [List.mem_map]
    exact ⟨slot, hmem, by simp [hnotbound]⟩
  · intro slot hmem hbound
    refine ⟨_, List.mem_map.mpr ⟨slot, hmem, rfl⟩, ?_⟩
    simp only [hbound, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
    cases (slot.basis_id == inp.basis_id &&
        (match slot.basis_epoch with | none => true | some fe => fe == inp.basis_epoch) &&
        inp.renewed_facts.contains slot.name) with
    | true => exact ⟨rfl, Or.inl rfl⟩
    | false => exact ⟨rfl, Or.inr rfl⟩

/-- Concrete non-vacuous `BasisEngineFixed.Theory` instantiated with `epoch := Nat`
    and `init_epoch := 0`. -/
def natBasisEngineTheory
    (WorkerPC TransitionKind : Type)
    (initBasis reqFact : String)
    (renewable : String → String → String → Bool) :
    BasisEngineFixed.Theory String String Nat String WorkerPC TransitionKind := {
  init_epoch := 0
  init_basis := initBasis
  req_fact := reqFact
  renewable := renewable
}

/-- **Theorem 13b (Explicit Non-Vacuous `BasisEngineFixed` `epoch := Nat` Instantiation):**
    Constructs a real `BasisEngineFixed.Theory` on `epoch := Nat, init_epoch := 0`,
    discharges `BasisEngineFixed.Assumptions` (including `init_min : ∀ E : Nat, 0 ≤ E`)
    with ZERO hypotheses, links `EngineCore.basisEngine_refines_witness_and_obligations`
    to that concrete theory, AND proves that every `BasisKernelSpec.advanceBasis` step
    with `0 ≤ e < maxInt53` satisfies the exact `Veil.TotalOrder.le` strict-monotonicity
    epoch guard of `BasisEngineFixed.advanceBasis`. -/
theorem basisKernel_refines_basisEngineFixed_nat_epoch
    (WorkerPC TransitionKind : Type)
    [DecidableEq WorkerPC] [Inhabited WorkerPC] [BasisEngineFixed.WorkerPC_EnumClass WorkerPC]
    [DecidableEq TransitionKind] [Inhabited TransitionKind]
    [BasisEngineFixed.TransitionKind_EnumClass TransitionKind]
    (initBasis reqFact : String)
    (renewable : String → String → String → Bool)
    (inp : AdvanceBasisInput)
    (hlo : 0 ≤ inp.basis_epoch)
    (hhi : inp.basis_epoch < maxInt53)
    (hdiff : inp.next_basis_id ≠ inp.basis_id) :
    let th := natBasisEngineTheory WorkerPC TransitionKind initBasis reqFact renewable
    BasisEngineFixed.Assumptions
      (BasisEngineFixed.Theory String String Nat String WorkerPC TransitionKind)
      String String Nat String WorkerPC TransitionKind th ∧
    (∀ st,
      (BasisEngineFixed.relationalTransitionSystem String String Nat String
        WorkerPC TransitionKind).reachable th st →
      ∀ w, st.w_pc w = BasisEngineFixed.WorkerPC_EnumClass.Idle →
        TypedEndpoints.ContractCore.isCleanlyClosed
          (TypedEndpoints.EngineCore.abstractWorkerProto st w)) ∧
    (Veil.TotalOrder.le inp.basis_epoch.toNat (advanceBasis inp).basis_epoch.toNat ∧
      inp.basis_epoch.toNat ≠ (advanceBasis inp).basis_epoch.toNat) := by
  have hAdv := basisKernel_advance_basis_monotonic_and_no_aba inp hlo hhi hdiff
  refine ⟨?_, ?_, ?_⟩
  · unfold BasisEngineFixed.Assumptions BasisEngineFixed.init_min
    intro E
    exact Nat.zero_le E
  · intro st hReach
    exact (TypedEndpoints.EngineCore.basisEngine_refines_witness_and_obligations
      String String Nat String WorkerPC TransitionKind
      (natBasisEngineTheory WorkerPC TransitionKind initBasis reqFact renewable) st hReach).2.1
  · rw [hAdv.2.1]
    change inp.basis_epoch.toNat ≤ (inp.basis_epoch + 1).toNat ∧
      inp.basis_epoch.toNat ≠ (inp.basis_epoch + 1).toNat
    omega

/-- **Theorem 13c (Bound Revocation Epoch Bump & Delayed `Captured` Clobber Immunity):**
    Revoking ANY bound fact on an unchanged basis (even one not yet present in `facts`)
    strictly bumps `basis_epoch` to `e + 1`, removes all revoked names, migrates
    surviving active bound facts to `e + 1`, AND causes any stale `stamp_mode = .Captured`
    worker from epoch `e` to leave all bound facts untouched! -/
theorem basisKernel_revoke_bound_bumps_epoch_and_blocks_captured_stamp
    (inp : RevokeFactsInput)
    (hlo : 0 ≤ inp.basis_epoch)
    (hhi : inp.basis_epoch < maxInt53)
    (hnotadv : inp.basis_already_advanced = false)
    (hhasBound : ∃ s ∈ inp.revoke_specs, s.bound_to_basis = true) :
    let out := revokeFacts inp
    out.bumped_epoch = true ∧
    out.basis_epoch = inp.basis_epoch + 1 ∧
    (∀ slot ∈ out.facts, ∀ s ∈ inp.revoke_specs, slot.name ≠ s.name) ∧
    (∀ (setFacts : List FactSpecInput),
      (∀ sf ∈ setFacts, sf.bound_to_basis = true) →
      stampFactSlots {
        facts := out.facts
        set_facts := setFacts
        stamp_mode := .Captured
        target_basis_id := inp.basis_id
        target_basis_epoch := inp.basis_epoch
        live_basis_id := inp.basis_id
        live_basis_epoch := out.basis_epoch
      } = out.facts) := by
  rcases hhasBound with ⟨sb, hsbMem, hsbBound⟩
  have hlenPos : 0 < inp.revoke_specs.length := List.length_pos_of_mem hsbMem
  have hlenPosInt : (0 : Int) < Int.ofNat inp.revoke_specs.length := by
    change (0 : Int) < (inp.revoke_specs.length : Int); omega
  have hclampPos : 0 < clampInt53 (Int.ofNat inp.revoke_specs.length) := by
    unfold clampInt53 maxInt53 minInt53
    split
    · omega
    · split <;> omega
  have hlenNeZero : (clampInt53 (Int.ofNat inp.revoke_specs.length) == zeroInt) = false := by
    apply beq_false_of_ne
    unfold zeroInt; omega
  have hany : inp.revoke_specs.any (·.bound_to_basis) = true :=
    List.any_eq_true.mpr ⟨sb, hsbMem, hsbBound⟩
  have hsat : satAdd inp.basis_epoch oneInt = inp.basis_epoch + 1 := satAdd_one_eq hlo hhi
  simp only [revokeFacts, hlenNeZero, Bool.false_eq_true, ↓reduceIte, hany, hnotadv,
    Bool.not_true, Bool.false_or, hsat]
  refine ⟨trivial, trivial, ?_, ?_⟩
  · intro slot hmem s hsMem heq
    rw [List.mem_map] at hmem
    rcases hmem with ⟨orig, horig, rfl⟩
    rw [List.mem_filter] at horig
    have hnameEq : (if isBoundSlotActive inp.basis_id inp.basis_epoch orig
        then { orig with basis_epoch := some (inp.basis_epoch + 1) } else orig).name = orig.name := by
      split <;> rfl
    rw [hnameEq] at heq
    have hNotIn : (inp.revoke_specs.map (·.name)).contains orig.name = false := by
      simpa using horig.2
    have hIn : (inp.revoke_specs.map (·.name)).contains orig.name = true := by
      rw [List.contains_iff_mem, List.mem_map]
      exact ⟨s, hsMem, heq.symm⟩
    rw [hIn] at hNotIn
    cases hNotIn
  · intro setFacts hAllBound
    unfold stampFactSlots
    have hStale : (inp.basis_id != inp.basis_id || inp.basis_epoch != inp.basis_epoch + 1) = true := by
      have hne : (inp.basis_epoch == inp.basis_epoch + 1) = false := beq_false_of_ne (by omega)
      simp [bne, hne]
    simp only [hStale]
    have hFoldConst : ∀ (l : List FactSpecInput) (acc : List FactSlot),
        (∀ sf ∈ l, sf.bound_to_basis = true) →
        l.foldl (fun a sp =>
          if sp.bound_to_basis && ((StampMode.Captured == StampMode.Captured) && true) then a
          else (a.filter fun slot => slot.name != sp.name) ++
            [{ name := sp.name, bound_to_basis := sp.bound_to_basis,
               basis_id := inp.basis_id, basis_epoch := some inp.basis_epoch,
               origin := .SetCaptured }]) acc = acc := by
      intro l
      induction l with
      | nil => intro acc _; rfl
      | cons hd tl ih =>
        intro acc hall
        have hhd : hd.bound_to_basis = true := hall hd (by simp)
        simp only [List.foldl_cons, hhd, Bool.and_true]
        exact ih acc (fun sf hsf => hall sf (by simp [hsf]))
    exact hFoldConst setFacts _ hAllBound

/-- **Theorem 13d (Mandatory Live Fence Soundness — `BasisEngineFixed.applyCommitSuccess`):**
    Whenever `evaluateFenceApply` returns `ReadyToApply` with `working_state = some ws`,
    1. `ws.phase ∈ inp.allowed_phases`,
    2. EVERY `req ∈ inp.required_facts` is genuinely active on `(ws.basis_id, ws.basis_epoch)`,
    3. Under `AbortOnDrift` without speculative projection, `ws.basis_id = inp.captured_basis_id`
       and `ws.basis_epoch = inp.captured_basis_epoch`. -/
theorem basisKernel_live_fence_sound
    (inp : FenceApplyInput) (ws : BasisState)
    (hReady : (evaluateFenceApply inp).kind = .ReadyToApply)
    (hWs : (evaluateFenceApply inp).working_state = some ws) :
    inp.allowed_phases.contains ws.phase = true ∧
    (∀ req ∈ inp.required_facts,
      (activeFactNames { basis_id := ws.basis_id, basis_epoch := ws.basis_epoch, facts := ws.facts }).contains req = true) ∧
    (inp.drift_policy = .AbortOnDrift → inp.projected_basis_id = none →
      ws.basis_id = inp.captured_basis_id ∧ ws.basis_epoch = inp.captured_basis_epoch) := by
  unfold evaluateFenceApply at hReady hWs
  cases hex : inp.existing with
  | none => rw [hex] at hReady; cases hReady
  | some cur =>
    rw [hex] at hReady hWs
    dsimp only at hReady hWs
    cases hst : (lookupLedger { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name }).status with
    | Replay => rw [hst] at hReady; cases hReady
    | OpMismatch => rw [hst] at hReady; cases hReady
    | Absent =>
      rw [hst] at hReady hWs
      dsimp only at hReady hWs
      generalize hrb : fenceRollbackBase inp cur = rollbackBase at hReady hWs
      by_cases hEarly : (inp.drift_policy == .AbortOnDrift &&
          (rollbackBase.basis_id != inp.captured_basis_id ||
            rollbackBase.basis_epoch != inp.captured_basis_epoch)) = true
      · simp only [hEarly, ↓reduceIte] at hReady; cases hReady
      · simp only [hEarly] at hReady hWs
        generalize hps : fencePreSync inp rollbackBase = preSync at hReady hWs
        generalize hdp : inp.projected_basis_id.isSome = didProj at hReady hWs
        generalize hsa : advanceBasis {
          basis_id := preSync.basis_id
          basis_epoch := preSync.basis_epoch
          facts := preSync.facts
          next_basis_id := inp.observed_basis_id.getD preSync.basis_id
          renewed_facts := []
        } = syncAdv at hReady hWs
        set expectedBid := if didProj then preSync.basis_id else inp.captured_basis_id
        set expectedEpoch := if didProj then preSync.basis_epoch else inp.captured_basis_epoch
        generalize hwk : (if syncAdv.changed = true then
            { preSync with
              revision := satAdd preSync.revision oneInt
              basis_id := syncAdv.basis_id
              basis_epoch := syncAdv.basis_epoch
              facts := syncAdv.facts }
          else preSync) = working at hReady hWs
        by_cases hPost : (inp.drift_policy == .AbortOnDrift &&
            (syncAdv.changed || working.basis_id != expectedBid || working.basis_epoch != expectedEpoch)) = true
        · simp only [hPost, ↓reduceIte] at hReady; cases hReady
        · simp only [hPost] at hReady hWs
          by_cases hPhase : (!inp.allowed_phases.contains working.phase) = true
          · simp only [hPhase, ↓reduceIte] at hReady; cases hReady
          · simp only [hPhase] at hReady hWs
            cases hMiss : inp.required_facts.find? (fun r => !(activeFactNames {
              basis_id := working.basis_id
              basis_epoch := working.basis_epoch
              facts := working.facts
            }).contains r) with
            | some m =>
              rw [hMiss] at hReady; cases hReady
            | none =>
              rw [hMiss] at hWs
              injection hWs with hEq
              subst hEq
              refine ⟨by simpa using hPhase, ?_, ?_⟩
              · intro req hReqMem
                have hNone := List.find?_eq_none.mp hMiss req hReqMem
                simpa using hNone
              · intro hAbort hNoProj
                have hpdFalse : (inp.drift_policy == .AbortOnDrift &&
                    (syncAdv.changed || working.basis_id != expectedBid || working.basis_epoch != expectedEpoch)) = false :=
                  Bool.eq_false_iff.mpr hPost
                have hdpFalse : didProj = false := by rw [← hdp, hNoProj]; rfl
                have hexpBid : expectedBid = inp.captured_basis_id := by simp [expectedBid, hdpFalse]
                have hexpEp : expectedEpoch = inp.captured_basis_epoch := by simp [expectedEpoch, hdpFalse]
                have hSelf : (DriftPolicy.AbortOnDrift == DriftPolicy.AbortOnDrift) = true := rfl
                simp only [hAbort, hSelf, Bool.true_and, hexpBid, hexpEp,
                  Bool.or_eq_false_iff] at hpdFalse
                rcases hpdFalse with ⟨⟨_, hbidNe⟩, hepNe⟩
                exact ⟨by simpa [bne] using hbidNe, by simpa [bne] using hepNe⟩

/-- Canonical projection from `BasisKernelSpec.LedgerEntry` list to `ContractCore.Protocol` ledger. -/
def toContractLedger (l : List LedgerEntry) : List ((String × String) × Unit) :=
  l.map fun e => ((e.commit_key, e.step_name), ())

/-- **Theorem 13e (`ContractCore.Protocol` Ledger Refinement — Exact Replay & Op-Mismatch):**
    After `evaluateCommitApply` commits with `commit_key = some k`, satisfied obligations,
    and unbounded ledger (`max_ledger_entries = none`), looking up `(some k, step_name)`
    yields `.Replay`, looking up `(some k, other_step)` (`other_step ≠ step_name`) yields
    `.OpMismatch`, and `toContractLedger` agrees with `ContractCore.Protocol`'s
    `(CommitKey × Op)` entry. -/
theorem basisKernel_refines_contractCore_ledger
    (inp : CommitApplyInput) (k : String)
    (hKey : inp.commit_key = some k)
    (hUnbounded : inp.max_ledger_entries = none)
    (hFresh : (lookupLedger { ledger := inp.working_state.ledger, commit_key := some k, step_name := inp.step_name }).status = .Absent)
    (hObls : (consumeObls { open_obls := inp.working_state.open_obls, consume_obls := inp.consume_obls }).missing_obl = none) :
    let out := evaluateCommitApply inp
    out.kind = .Committed ∧
    (lookupLedger { ledger := out.committed_state.ledger, commit_key := some k, step_name := inp.step_name }).status = .Replay ∧
    (∀ otherStep, otherStep ≠ inp.step_name →
      (lookupLedger { ledger := out.committed_state.ledger, commit_key := some k, step_name := otherStep }).status = .OpMismatch) ∧
    (toContractLedger out.committed_state.ledger).find? (fun p => p.1.1 == k) =
      some ((k, inp.step_name), ()) := by
  simp only [evaluateCommitApply, hKey, hFresh, hObls, appendLedger, hUnbounded]
  refine ⟨trivial, ?_, ?_, ?_⟩
  · simp [lookupLedger]
  · intro otherStep hne
    have hneq : (inp.step_name == otherStep) = false := beq_false_of_ne (Ne.symm hne)
    simp [lookupLedger, hneq]
  · simp [toContractLedger]

/-- **Theorem 13f (`ContractCore.Protocol` Abandonment Refinement & In-Flight Lock Fence):**
    `evaluateAbandon` cleanly drains `open_obls` (`ContractCore.isCleanlyClosed`), returns
    the exact discharged list (`cur.open_obls`), transitions to `terminal_phase`, AND bumps
    `revision` so any stale worker holding `in_flight_revision = some cur.revision` CANNOT
    clobber the abandoned state via `evaluateRestoreInFlight`. -/
theorem basisKernel_refines_contractCore_abandon
    (cur : BasisState) (term : String)
    (hlo : 0 ≤ cur.revision) (hhi : cur.revision < maxInt53) :
    let out := evaluateAbandon { current := some cur, terminal_phase := term }
    ∃ nextState,
      out.next_state = some nextState ∧
      out.abandoned = true ∧
      out.discharged_obls = cur.open_obls ∧
      nextState.phase = term ∧
      nextState.open_obls = [] ∧
      TypedEndpoints.ContractCore.isCleanlyClosed
        ({ phase := nextState.phase, openObls := nextState.open_obls,
           ledger := toContractLedger nextState.ledger } :
          TypedEndpoints.ContractCore.ProtoState String String String Unit String) ∧
      (∀ (ifp prePhase : Option String) (obs : Option String),
        (evaluateRestoreInFlight {
          current := some nextState
          in_flight_phase := ifp
          pre_in_flight_phase := prePhase
          in_flight_revision := some cur.revision
          observed_basis_id := obs
        }).restored = false) := by
  have hsat : satAdd cur.revision oneInt = cur.revision + 1 := satAdd_one_eq hlo hhi
  refine ⟨{ cur with revision := cur.revision + 1, phase := term, open_obls := [] }, ?_⟩
  simp only [evaluateAbandon, hsat]
  refine ⟨trivial, trivial, trivial, trivial, trivial, rfl, ?_⟩
  intro ifp prePhase obs
  have hne : (cur.revision + 1 == cur.revision) = false := beq_false_of_ne (by omega)
  cases ifp <;> simp [evaluateRestoreInFlight, hne]

/-- **Theorem 13g (`inFlightRevision` Rollback Non-Clobber):**
    Whenever `cur.revision ≠ irev`, `evaluateRestoreInFlight` returns `restored = false`
    and leaves `cur` completely untouched. -/
theorem basisKernel_inFlightRevision_no_clobber
    (cur : BasisState) (ifp prePhase obs : Option String) (irev : Int)
    (hne : cur.revision ≠ irev) :
    evaluateRestoreInFlight {
      current := some cur
      in_flight_phase := ifp
      pre_in_flight_phase := prePhase
      in_flight_revision := some irev
      observed_basis_id := obs
    } = { next_state := some cur, restored := false, drifted := false } := by
  have hbf : (cur.revision == irev) = false := beq_false_of_ne hne
  cases ifp <;> simp [evaluateRestoreInFlight, hbf]

/-- **Theorem 13h (`rebasedBasisFromEffect` Speculative Abort Isolation):**
    When `evaluateFenceApply` runs with a speculative projection `projected_basis_id = some pb`
    and NO real out-of-band drift (`observed_basis_id = none`), `abort_state` equals
    `some (fenceRollbackBase inp cur)` verbatim — leaking ZERO speculative basis, epoch,
    or `projected_set_facts`. -/
theorem basisKernel_speculative_abort_isolation
    (inp : FenceApplyInput) (cur : BasisState) (pb : String)
    (hex : inp.existing = some cur)
    (hpb : inp.projected_basis_id = some pb)
    (hobs : inp.observed_basis_id = none)
    (hFresh : (lookupLedger { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name }).status = .Absent) :
    (evaluateFenceApply inp).abort_state = some (fenceRollbackBase inp cur) := by
  unfold evaluateFenceApply
  rw [hex]; dsimp only
  rw [hFresh]; dsimp only
  split
  · rfl
  · simp only [hpb, hobs, Option.isSome_some, Option.getD_none, advanceBasis, beq_self_eq_true,
      ↓reduceIte, Bool.not_true, Bool.not_false, Bool.false_eq_true]
    split
    · rfl
    · split
      · rfl
      · split <;> rfl

private theorem listRemoveFirstWhereSpec_subset {α : Type} (p : α → Bool) (xs : List α) {x : α}
    (hx : x ∈ listRemoveFirstWhereSpec p xs) : x ∈ xs := by
  induction xs with
  | nil => cases hx
  | cons hd tl ih =>
    unfold listRemoveFirstWhereSpec at hx
    cases hp : p hd with
    | true =>
      simp only [hp, ↓reduceIte] at hx
      exact List.mem_cons_of_mem hd hx
    | false =>
      simp only [hp, Bool.false_eq_true, ↓reduceIte, List.mem_cons] at hx
      rcases hx with rfl | htl
      · exact List.mem_cons_self
      · exact List.mem_cons_of_mem hd (ih htl)

private theorem foldl_sticky_missing
    (f : ConsumeOblsOutput → String → ConsumeOblsOutput)
    (hf : ∀ acc o, acc.missing_obl.isSome = true → f acc o = acc)
    (l : List String) (acc : ConsumeOblsOutput)
    (h : acc.missing_obl.isSome = true) :
    (l.foldl f acc).missing_obl.isSome = true := by
  induction l generalizing acc with
  | nil => exact h
  | cons hd tl ih =>
    simp only [List.foldl_cons, hf acc hd h]
    exact ih acc h

private theorem consumeObls_missing_of_absent (obls rem : List String)
    (hMiss : ∃ o ∈ obls, o ∉ rem) :
    (consumeObls { open_obls := rem, consume_obls := obls }).missing_obl.isSome = true := by
  unfold consumeObls
  induction obls generalizing rem with
  | nil =>
    rcases hMiss with ⟨_, hMem, _⟩
    cases hMem
  | cons hd tl ih =>
    simp only [List.foldl_cons]
    cases hHas : rem.contains hd with
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte]
      apply foldl_sticky_missing
      · intro acc o hSome
        cases hmo : acc.missing_obl with
        | none => rw [hmo] at hSome; cases hSome
        | some _ => rfl
      · rfl
    | true =>
      simp only [↓reduceIte]
      rcases hMiss with ⟨o, hMem, hNotIn⟩
      have hHdIn : hd ∈ rem := List.contains_iff_mem.mp hHas
      rw [List.mem_cons] at hMem
      rcases hMem with rfl | hInTl
      · exact False.elim (hNotIn hHdIn)
      · exact ih (listRemoveFirstWhereSpec (fun curObl => curObl == hd) rem)
          ⟨o, hInTl, fun hSub => hNotIn (listRemoveFirstWhereSpec_subset _ _ hSub)⟩

/-- **Theorem 13i (Linear Obligation Fail-Closed Semantics — `ContractCore.Protocol` Theorem 8a):**
    1. Attempting to consume any obligation token absent from `working_state.open_obls`
       fails closed with `CommitDecisionKind.MissingObligation` and `missing_obl.isSome = true`.
    2. A single-use obligation `[tok]` consumed once (and not re-acquired) cannot be spent
       a second time: any subsequent fresh commit attempting to consume `tok` fails closed
       with `MissingObligation`.
    3. After `evaluateAbandon`, any fresh commit attempting to consume a non-empty obligation
       list fails closed with `MissingObligation`. -/
theorem basisKernel_singleUse_cannot_spend_twice :
    (∀ (inp : CommitApplyInput),
      (lookupLedger { ledger := inp.working_state.ledger, commit_key := inp.commit_key, step_name := inp.step_name }).status = .Absent →
      (∃ o ∈ inp.consume_obls, o ∉ inp.working_state.open_obls) →
      (evaluateCommitApply inp).kind = .MissingObligation ∧
        (evaluateCommitApply inp).missing_obl.isSome = true) ∧
    (∀ (inp1 inp2 : CommitApplyInput) (tok : String),
      (lookupLedger { ledger := inp1.working_state.ledger, commit_key := inp1.commit_key, step_name := inp1.step_name }).status = .Absent →
      inp1.working_state.open_obls = [tok] →
      inp1.consume_obls = [tok] →
      tok ∉ inp1.acquire_obls →
      let out1 := evaluateCommitApply inp1
      out1.kind = .Committed ∧
      (inp2.working_state = out1.committed_state →
        (lookupLedger { ledger := inp2.working_state.ledger, commit_key := inp2.commit_key, step_name := inp2.step_name }).status = .Absent →
        tok ∈ inp2.consume_obls →
        (evaluateCommitApply inp2).kind = .MissingObligation)) ∧
    (∀ (cur : BasisState) (term : String) (inp2 : CommitApplyInput) (o : String) (nextState : BasisState),
      (evaluateAbandon { current := some cur, terminal_phase := term }).next_state = some nextState →
      inp2.working_state = nextState →
      (lookupLedger { ledger := inp2.working_state.ledger, commit_key := inp2.commit_key, step_name := inp2.step_name }).status = .Absent →
      o ∈ inp2.consume_obls →
      (evaluateCommitApply inp2).kind = .MissingObligation) := by
  have hPart1 : ∀ (inp : CommitApplyInput),
      (lookupLedger { ledger := inp.working_state.ledger, commit_key := inp.commit_key, step_name := inp.step_name }).status = .Absent →
      (∃ o ∈ inp.consume_obls, o ∉ inp.working_state.open_obls) →
      (evaluateCommitApply inp).kind = .MissingObligation ∧
        (evaluateCommitApply inp).missing_obl.isSome = true := by
    intro inp hFresh hMiss
    have hSome := consumeObls_missing_of_absent inp.consume_obls inp.working_state.open_obls hMiss
    simp only [evaluateCommitApply, hFresh]
    cases hmo : (consumeObls { open_obls := inp.working_state.open_obls, consume_obls := inp.consume_obls }).missing_obl with
    | none => rw [hmo] at hSome; cases hSome
    | some m => simp
  refine ⟨hPart1, ?_, ?_⟩
  · intro inp1 inp2 tok hFresh1 hOpen1 hCons1 hNoReacq
    have hObl1 : consumeObls { open_obls := [tok], consume_obls := [tok] } =
        { remaining_obls := [], missing_obl := none } := by
      simp [consumeObls, listRemoveFirstWhereSpec]
    have hComm1 : (evaluateCommitApply inp1).kind = .Committed ∧
        (evaluateCommitApply inp1).committed_state.open_obls = inp1.acquire_obls := by
      simp only [evaluateCommitApply, hFresh1, hOpen1, hCons1, hObl1]
      simp
    refine ⟨hComm1.1, ?_⟩
    intro hWs2 hFresh2 hTokIn2
    apply (hPart1 inp2 hFresh2 ⟨tok, hTokIn2, ?_⟩).1
    rw [hWs2, hComm1.2]
    exact hNoReacq
  · intro cur term inp2 o nextState hNext hWs2 hFresh2 hIn2
    have hOpenEmpty : nextState.open_obls = [] := by
      simp only [evaluateAbandon] at hNext
      injection hNext with hEq
      rw [← hEq]
    apply (hPart1 inp2 hFresh2 ⟨o, hIn2, ?_⟩).1
    rw [hWs2, hOpenEmpty]
    simp

private theorem fenceRollbackBase_epoch (inp : FenceApplyInput) (cur : BasisState) :
    (fenceRollbackBase inp cur).basis_epoch = cur.basis_epoch := by
  unfold fenceRollbackBase
  cases inp.in_flight_phase with
  | none => simp
  | some ifp =>
    cases inp.in_flight_revision with
    | none => simp
    | some irev =>
      cases inp.pre_in_flight_phase with
      | none => simp
      | some prePhase =>
        by_cases h : (cur.phase == ifp && cur.revision == irev) = true <;> simp [h]

private theorem advanceBasis_epoch_ge (inp : AdvanceBasisInput)
    (hlo : 0 ≤ inp.basis_epoch) (hhi : inp.basis_epoch < maxInt53) :
    inp.basis_epoch ≤ (advanceBasis inp).basis_epoch ∧
    (advanceBasis inp).basis_epoch ≤ inp.basis_epoch + 1 ∧
    ((advanceBasis inp).changed = true → (advanceBasis inp).basis_epoch = inp.basis_epoch + 1) ∧
    ((advanceBasis inp).changed = false → (advanceBasis inp).basis_epoch = inp.basis_epoch) := by
  unfold advanceBasis
  cases hEq : (inp.next_basis_id == inp.basis_id) with
  | true =>
    simp only [↓reduceIte]
    refine ⟨Int.le_refl _, by omega, ?_, ?_⟩
    · intro h; cases h
    · intro _; exact trivial
  | false =>
    have hsat : satAdd inp.basis_epoch oneInt = inp.basis_epoch + 1 := satAdd_one_eq hlo hhi
    simp only [Bool.false_eq_true, ↓reduceIte, hsat]
    refine ⟨by omega, Int.le_refl _, ?_, ?_⟩
    · intro _; exact trivial
    · intro h; cases h

private theorem revokeFacts_epoch_ge (inp : RevokeFactsInput)
    (hlo : 0 ≤ inp.basis_epoch) (hhi : inp.basis_epoch < maxInt53) :
    inp.basis_epoch ≤ (revokeFacts inp).basis_epoch := by
  unfold revokeFacts
  dsimp only
  cases h1 : (clampInt53 (Int.ofNat inp.revoke_specs.length) == zeroInt) with
  | true => simp only [↓reduceIte]; exact Int.le_refl _
  | false =>
    simp only [Bool.false_eq_true, ↓reduceIte]
    cases h2 : (!(inp.revoke_specs.any (·.bound_to_basis)) || inp.basis_already_advanced) with
    | true => simp only [↓reduceIte]; exact Int.le_refl _
    | false => simp only [Bool.false_eq_true, ↓reduceIte, satAdd_one_eq hlo hhi]; omega

/-- **Theorem 13j (End-to-End `evaluateFenceApply` → `evaluateCommitApply` Bound Revocation Epoch Bump):**
    Whenever `evaluateFenceApply` returns `ReadyToApply` on `existing = some cur`
    (with `0 ≤ cur.basis_epoch` and `cur.basis_epoch + 3 < maxInt53`), and
    `evaluateCommitApply` wired with `pre_sync_state`, `working_state`,
    `projected_basis_changed`, and `drifted` from `fenceOut` returns `Committed` while
    revoking at least one bound fact, `cur.basis_epoch < committed_state.basis_epoch`
    UNCONDITIONALLY — including when `rebasedBasisFromEffect` projected the unchanged
    `cur.basis_id`. -/
theorem eval_fence_then_commit_revoke_bumps_epoch
    (fenceInp : FenceApplyInput) (cur preSync working : BasisState)
    (commitInp : CommitApplyInput)
    (hEx : fenceInp.existing = some cur)
    (hLo : 0 ≤ cur.basis_epoch)
    (hHi : cur.basis_epoch + 3 < maxInt53)
    (hReady : (evaluateFenceApply fenceInp).kind = .ReadyToApply)
    (hPre : (evaluateFenceApply fenceInp).pre_sync_state = some preSync)
    (hWork : (evaluateFenceApply fenceInp).working_state = some working)
    (hWirePre : commitInp.pre_sync_state = preSync)
    (hWireWork : commitInp.working_state = working)
    (hWireProj : commitInp.projected_basis_changed = (evaluateFenceApply fenceInp).projected_basis_changed)
    (hWireDrift : commitInp.drifted = (evaluateFenceApply fenceInp).drifted)
    (hComm : (evaluateCommitApply commitInp).kind = .Committed)
    (hRevBound : ∃ s ∈ commitInp.revoke_specs, s.bound_to_basis = true) :
    cur.basis_epoch < (evaluateCommitApply commitInp).committed_state.basis_epoch := by
  -- 1. Extract epoch bounds and `projChanged` / `drifted` invariants from `evaluateFenceApply`
  have hFence :
      cur.basis_epoch ≤ preSync.basis_epoch ∧
      preSync.basis_epoch ≤ cur.basis_epoch + 1 ∧
      preSync.basis_epoch ≤ working.basis_epoch ∧
      working.basis_epoch ≤ cur.basis_epoch + 2 ∧
      ((evaluateFenceApply fenceInp).projected_basis_changed = true → cur.basis_epoch + 1 ≤ working.basis_epoch) ∧
      ((evaluateFenceApply fenceInp).drifted = true → cur.basis_epoch + 1 ≤ working.basis_epoch) := by
    unfold evaluateFenceApply at hReady hPre hWork ⊢
    rw [hEx] at hReady hPre hWork ⊢
    dsimp only at hReady hPre hWork ⊢
    cases hst : (lookupLedger { ledger := cur.ledger, commit_key := fenceInp.commit_key, step_name := fenceInp.step_name }).status with
    | Replay => simp only [hst] at hReady; cases hReady
    | OpMismatch => simp only [hst] at hReady; cases hReady
    | Absent =>
      simp only [hst] at hReady hPre hWork ⊢
      generalize hrb : fenceRollbackBase fenceInp cur = rb at hReady hPre hWork ⊢
      have hRbEp : rb.basis_epoch = cur.basis_epoch := by rw [← hrb]; exact fenceRollbackBase_epoch fenceInp cur
      by_cases hEarly : (fenceInp.drift_policy == .AbortOnDrift &&
          (rb.basis_id != fenceInp.captured_basis_id || rb.basis_epoch != fenceInp.captured_basis_epoch)) = true
      · simp only [hEarly, ↓reduceIte] at hReady; cases hReady
      · simp only [hEarly] at hReady hPre hWork ⊢
        generalize hdp : fenceInp.projected_basis_id.isSome = didProj at hReady hPre hWork ⊢
        generalize hps : fencePreSync fenceInp rb = ps at hReady hPre hWork ⊢
        have hPsBounds :
            cur.basis_epoch ≤ ps.basis_epoch ∧
            ps.basis_epoch ≤ cur.basis_epoch + 1 ∧
            ((didProj && ps.basis_id != rb.basis_id) = true → ps.basis_epoch = cur.basis_epoch + 1) := by
          rw [← hps, ← hdp]
          unfold fencePreSync
          cases hpb : fenceInp.projected_basis_id with
          | none =>
            rw [hRbEp]
            exact ⟨Int.le_refl _, by omega, by simp⟩
          | some pb =>
            dsimp only
            set pArg : AdvanceBasisInput := {
              basis_id := rb.basis_id, basis_epoch := rb.basis_epoch, facts := rb.facts,
              next_basis_id := pb, renewed_facts := fenceInp.projected_renewed_facts
            }
            have hpLo : 0 ≤ pArg.basis_epoch := by dsimp only [pArg]; omega
            have hpHi : pArg.basis_epoch < maxInt53 := by dsimp only [pArg]; omega
            rcases advanceBasis_epoch_ge pArg hpLo hpHi with ⟨hA1, hA2, hA3, _⟩
            have hpEp : pArg.basis_epoch = cur.basis_epoch := hRbEp
            refine ⟨by omega, by omega, ?_⟩
            intro hCh
            have hNeId : (advanceBasis pArg).basis_id ≠ rb.basis_id := by
              have h2 := (Bool.and_eq_true _ _).mp hCh
              simpa [bne] using h2.2
            have hAdvCh : (advanceBasis pArg).changed = true := by
              cases hcf : (advanceBasis pArg).changed with
              | true => rfl
              | false =>
                exfalso
                unfold advanceBasis at hcf hNeId
                cases hSame : (pb == rb.basis_id) with
                | true => simp [pArg, hSame] at hNeId
                | false => simp [pArg, hSame] at hcf
            have hEq := hA3 hAdvCh
            omega
        rcases hPsBounds with ⟨hPs1, hPs2, hPsCh⟩
        generalize hsa : advanceBasis {
          basis_id := ps.basis_id, basis_epoch := ps.basis_epoch, facts := ps.facts,
          next_basis_id := fenceInp.observed_basis_id.getD ps.basis_id, renewed_facts := []
        } = syncAdv at hReady hPre hWork ⊢
        have hSyncBounds :
            ps.basis_epoch ≤ syncAdv.basis_epoch ∧
            syncAdv.basis_epoch ≤ ps.basis_epoch + 1 ∧
            (syncAdv.changed = true → syncAdv.basis_epoch = ps.basis_epoch + 1) := by
          rw [← hsa]
          set sArg : AdvanceBasisInput := {
            basis_id := ps.basis_id, basis_epoch := ps.basis_epoch, facts := ps.facts,
            next_basis_id := fenceInp.observed_basis_id.getD ps.basis_id, renewed_facts := []
          }
          rcases advanceBasis_epoch_ge sArg (by dsimp only [sArg]; omega) (by dsimp only [sArg]; omega)
            with ⟨hS1, hS2, hS3, _⟩
          exact ⟨hS1, hS2, hS3⟩
        rcases hSyncBounds with ⟨hS1, hS2, hS3⟩
        generalize hwk : (if syncAdv.changed = true then
            { ps with
              revision := satAdd ps.revision oneInt
              basis_id := syncAdv.basis_id
              basis_epoch := syncAdv.basis_epoch
              facts := syncAdv.facts }
          else ps) = wk at hReady hPre hWork ⊢
        have hWkBounds :
            ps.basis_epoch ≤ wk.basis_epoch ∧
            wk.basis_epoch ≤ cur.basis_epoch + 2 ∧
            (syncAdv.changed = true → cur.basis_epoch + 1 ≤ wk.basis_epoch) := by
          rw [← hwk]
          cases hsc : syncAdv.changed with
          | false =>
            simp only [Bool.false_eq_true, ↓reduceIte]
            exact ⟨Int.le_refl _, by omega, fun h => by cases h⟩
          | true =>
            simp only [↓reduceIte]
            have hse := hS3 hsc
            exact ⟨by omega, by omega, fun _ => by omega⟩
        rcases hWkBounds with ⟨hW1, hW2, hWDrift⟩
        by_cases hPost : (fenceInp.drift_policy == .AbortOnDrift &&
            (syncAdv.changed || wk.basis_id != (if didProj then ps.basis_id else fenceInp.captured_basis_id) ||
              wk.basis_epoch != (if didProj then ps.basis_epoch else fenceInp.captured_basis_epoch))) = true
        · simp only [hPost, ↓reduceIte] at hReady; cases hReady
        · simp only [hPost] at hReady hPre hWork ⊢
          by_cases hPhase : (!fenceInp.allowed_phases.contains wk.phase) = true
          · simp only [hPhase, ↓reduceIte] at hReady; cases hReady
          · simp only [hPhase] at hReady hPre hWork ⊢
            cases hMiss : fenceInp.required_facts.find? (fun r => !(activeFactNames {
              basis_id := wk.basis_id, basis_epoch := wk.basis_epoch, facts := wk.facts
            }).contains r) with
            | some m => simp only [hMiss] at hReady; cases hReady
            | none =>
              simp only [hMiss] at hPre hWork ⊢
              injection hPre with hPreEq
              injection hWork with hWorkEq
              subst hPreEq; subst hWorkEq
              refine ⟨hPs1, hPs2, hW1, hW2, ?_, hWDrift⟩
              intro hpc
              have hpe := hPsCh hpc
              omega
  rcases hFence with ⟨hF1, hF2, hF3, hF4, hFProj, hFDrift⟩
  -- 2. Unfold `evaluateCommitApply` and prove `cur.basis_epoch < rev.basis_epoch` in every case
  unfold evaluateCommitApply at hComm ⊢
  cases hlk : (lookupLedger { ledger := commitInp.working_state.ledger, commit_key := commitInp.commit_key, step_name := commitInp.step_name }).status with
  | Replay => simp only [hlk] at hComm; cases hComm
  | OpMismatch => simp only [hlk] at hComm; cases hComm
  | Absent =>
    simp only [hlk] at hComm ⊢
    cases hmo : (consumeObls { open_obls := commitInp.working_state.open_obls, consume_obls := commitInp.consume_obls }).missing_obl with
    | some m => simp only [hmo] at hComm; cases hComm
    | none =>
      simp only [hmo] at hComm ⊢
      set resolvedBid := match commitInp.next_basis_id with | none => commitInp.working_state.basis_id | some nb => nb
      set usePreSync : Bool :=
        commitInp.next_basis_id.isSome &&
          commitInp.pre_sync_state.basis_id == commitInp.captured_basis_id &&
          commitInp.pre_sync_state.basis_epoch == commitInp.captured_basis_epoch &&
          (commitInp.working_state.basis_id == resolvedBid ||
            commitInp.working_state.basis_id == commitInp.pre_sync_state.basis_id)
      set originState := if usePreSync then commitInp.pre_sync_state else commitInp.working_state
      have hOrigBounds : cur.basis_epoch ≤ originState.basis_epoch ∧ originState.basis_epoch ≤ cur.basis_epoch + 2 := by
        cases hup : usePreSync with
        | true =>
          have : originState = preSync := by simp only [originState, hup, ↓reduceIte, hWirePre]
          rw [this]; omega
        | false =>
          have : originState = working := by simp only [originState, hup, Bool.false_eq_true, ↓reduceIte, hWireWork]
          rw [this]; omega
      rcases hOrigBounds with ⟨hO1, hO2⟩
      set advArg : AdvanceBasisInput := {
        basis_id := originState.basis_id, basis_epoch := originState.basis_epoch,
        facts := originState.facts, next_basis_id := resolvedBid, renewed_facts := commitInp.renewed_facts
      }
      set adv := advanceBasis advArg
      rcases advanceBasis_epoch_ge advArg (by dsimp only [advArg]; omega) (by dsimp only [advArg]; omega)
        with ⟨hA1, hA2, hA3, _⟩
      have hAdvLo : originState.basis_epoch ≤ adv.basis_epoch := hA1
      have hAdvHi : adv.basis_epoch ≤ originState.basis_epoch + 1 := hA2
      set postAdvEpoch : Int :=
        if adv.basis_epoch ≥ commitInp.working_state.basis_epoch then adv.basis_epoch
        else commitInp.working_state.basis_epoch
      have hPostGeWork : working.basis_epoch ≤ postAdvEpoch := by
        unfold postAdvEpoch; rw [hWireWork]; split <;> omega
      have hPostGeAdv : adv.basis_epoch ≤ postAdvEpoch := by
        unfold postAdvEpoch; split <;> omega
      have hPostUpper : postAdvEpoch ≤ cur.basis_epoch + 3 := by
        unfold postAdvEpoch; rw [hWireWork]; split <;> omega
      set basisAdv : Bool := adv.changed || commitInp.projected_basis_changed || commitInp.drifted
      set revArg : RevokeFactsInput := {
        basis_id := resolvedBid, basis_epoch := postAdvEpoch,
        facts := adv.facts.map (fun slot => if slot.origin == .Renewed then { slot with basis_epoch := some postAdvEpoch } else slot),
        basis_already_advanced := basisAdv, revoke_specs := commitInp.revoke_specs
      }
      have hRevGe : postAdvEpoch ≤ (revokeFacts revArg).basis_epoch :=
        revokeFacts_epoch_ge revArg (by dsimp only [revArg]; omega) (by dsimp only [revArg]; omega)
      change cur.basis_epoch < (revokeFacts revArg).basis_epoch
      cases hba : basisAdv with
      | false =>
        have hRev := basisKernel_revoke_bound_bumps_epoch_and_blocks_captured_stamp
          revArg (by dsimp only [revArg]; omega) (by dsimp only [revArg]; omega)
          (by dsimp only [revArg]; exact hba) (by dsimp only [revArg]; exact hRevBound)
        have hRevEq : (revokeFacts revArg).basis_epoch = postAdvEpoch + 1 := hRev.2.1
        omega
      | true =>
        have hCases : adv.changed = true ∨ commitInp.projected_basis_changed = true ∨ commitInp.drifted = true := by
          unfold basisAdv at hba
          rcases Bool.or_eq_true_iff.mp hba with h1 | h3
          · rcases Bool.or_eq_true_iff.mp h1 with ha | h2
            · exact Or.inl ha
            · exact Or.inr (Or.inl h2)
          · exact Or.inr (Or.inr h3)
        rcases hCases with ha | hp | hd
        · have hae : adv.basis_epoch = originState.basis_epoch + 1 := hA3 ha
          omega
        · rw [hWireProj] at hp
          have hpe := hFProj hp
          omega
        · rw [hWireDrift] at hd
          have hde := hFDrift hd
          omega

/-! ## 4. Multi-Step Inductive Reachability & Global Safety over `BasisKernelSpec`

Proves global multi-worker safety invariants across arbitrary interleaved sequences
of the actual 6 `BasisKernelSpec` lifecycle reducers (`evaluateCreate`,
`evaluateCapture`, `evaluateRestoreInFlight`, `evaluateFenceApply`,
`evaluateCommitApply`, `evaluateAbandon`), closing the gap between single-step
lemmas and unbounded multi-step protocol executions. -/

/-- Slot/fact inductive invariant: every slot carries an epoch `≤ ep`, and every
    active bound slot on `(bid, ep)` is genuinely valid under `gv`. -/
def FactsInv (gv : String → Int → String → Prop) (bid : String) (ep : Int)
    (facts : List FactSlot) : Prop :=
  ∀ slot ∈ facts,
    (∀ fe, slot.basis_epoch = some fe → fe ≤ ep) ∧
    (slot.bound_to_basis = true →
      (∃ fe, slot.basis_epoch = some fe ∧ fe ≤ ep) ∧
      (isBoundSlotActive bid ep slot = true → gv bid ep slot.name))

/-- No commit key appears in `ledger` mapped to two distinct step names. -/
def LedgerNoConflict (ledger : List LedgerEntry) : Prop :=
  ∀ e1 ∈ ledger, ∀ e2 ∈ ledger, e1.commit_key = e2.commit_key → e1.step_name = e2.step_name

/-- Captured in-flight worker token produced by `evaluateCapture`. -/
structure InFlightWorker where
  captured_basis_id : String
  captured_basis_epoch : Int
  in_flight_phase : Option String
  pre_in_flight_phase : Option String
  in_flight_revision : Option Int
  deriving DecidableEq, Repr

/-- Full concurrent machine state combining the concrete `BasisState`, active
    in-flight workers, and non-circular ground-truth `genuinelyValid`. -/
structure MachineState where
  record : Option BasisState
  workers : List InFlightWorker
  genuinelyValid : String → Int → String → Prop

/-- Initial pre-creation machine state. -/
def MachineInit : MachineState := {
  record := none
  workers := []
  genuinelyValid := fun _ _ _ => False
}

/-- Complete inductive safety invariant over `MachineState`. -/
def MachineInv (m : MachineState) : Prop :=
  match m.record with
  | none => m.workers = []
  | some st =>
    0 ≤ st.basis_epoch ∧
    0 ≤ st.revision ∧
    FactsInv m.genuinelyValid st.basis_id st.basis_epoch st.facts ∧
    LedgerNoConflict st.ledger ∧
    (∀ w ∈ m.workers,
      0 ≤ w.captured_basis_epoch ∧
      w.captured_basis_epoch ≤ st.basis_epoch ∧
      (∀ irev, w.in_flight_revision = some irev → irev ≤ st.revision))

/-- Non-circular ghost validity update for `advanceBasis`: retains prior validity and
    adds `(nextBid, nextEp, f)` ONLY when `f ∈ renewed_facts` was ALREADY genuinely
    valid on the immediately active `(oldBid, oldEp)`. -/
def gvAdvance (oldBid : String) (oldEp : Int) (nextBid : String) (nextEp : Int)
    (renewed : List String) (changed : Bool)
    (gv : String → Int → String → Prop) : String → Int → String → Prop :=
  fun b e f =>
    gv b e f ∨
    (changed = true ∧ b = nextBid ∧ e = nextEp ∧ f ∈ renewed ∧ gv oldBid oldEp f)

/-- Non-circular ghost validity update for `revokeFacts`: retains prior validity and
    migrates `(bid, nextEp, f)` ONLY when `f` was ALREADY genuinely valid on `(bid, oldEp)`
    and NOT in `revoke_specs`. -/
def gvRevoke (bid : String) (oldEp nextEp : Int) (revokeSpecs : List FactSpecInput)
    (bumped : Bool) (gv : String → Int → String → Prop) : String → Int → String → Prop :=
  fun b e f =>
    gv b e f ∨
    (bumped = true ∧ b = bid ∧ e = nextEp ∧ gv bid oldEp f ∧
      f ∉ revokeSpecs.map (·.name))

/-- Non-circular ghost validity update for `stampFactSlots`: retains prior validity and
    adds `(liveBid, liveEp, sp.name)` ONLY for bound specs established with `StampMode.Next`
    or with `StampMode.Captured` matching the exact live `(liveBid, liveEp)`. -/
def gvStamp (setFacts : List FactSpecInput) (mode : StampMode)
    (targetBid : String) (targetEp : Int) (liveBid : String) (liveEp : Int)
    (gv : String → Int → String → Prop) : String → Int → String → Prop :=
  fun b e f =>
    gv b e f ∨
    (b = liveBid ∧ e = liveEp ∧
      (mode = .Next ∨ (targetBid = liveBid ∧ targetEp = liveEp)) ∧
      ∃ sp ∈ setFacts, sp.bound_to_basis = true ∧ sp.name = f)

/-- Non-circular ghost validity after `fencePreSync`. -/
def gvAfterPreSync (fenceInp : FenceApplyInput) (rb : BasisState)
    (gv : String → Int → String → Prop) : String → Int → String → Prop :=
  match fenceInp.projected_basis_id with
  | none => gv
  | some projBid =>
    let projAdv := advanceBasis {
      basis_id := rb.basis_id
      basis_epoch := rb.basis_epoch
      facts := rb.facts
      next_basis_id := projBid
      renewed_facts := fenceInp.projected_renewed_facts
    }
    let gv1 := gvAdvance rb.basis_id rb.basis_epoch projAdv.basis_id projAdv.basis_epoch
      fenceInp.projected_renewed_facts projAdv.changed gv
    gvStamp fenceInp.projected_set_facts .Next
      projAdv.basis_id projAdv.basis_epoch projAdv.basis_id projAdv.basis_epoch gv1

/-- Non-circular ghost validity after `evaluateCommitApply` wired from `fenceOut`. -/
def gvAfterCommit (fenceInp : FenceApplyInput) (rb preSync working : BasisState)
    (commitInp : CommitApplyInput) (gv : String → Int → String → Prop) :
    String → Int → String → Prop :=
  let gv1 := gvAfterPreSync fenceInp rb gv
  let resolvedBid := match commitInp.next_basis_id with | none => working.basis_id | some nb => nb
  let usePreSync : Bool :=
    commitInp.next_basis_id.isSome &&
      preSync.basis_id == commitInp.captured_basis_id &&
      preSync.basis_epoch == commitInp.captured_basis_epoch &&
      (working.basis_id == resolvedBid || working.basis_id == preSync.basis_id)
  let originState := if usePreSync then preSync else working
  let adv := advanceBasis {
    basis_id := originState.basis_id
    basis_epoch := originState.basis_epoch
    facts := originState.facts
    next_basis_id := resolvedBid
    renewed_facts := commitInp.renewed_facts
  }
  let postAdvEpoch : Int :=
    if adv.basis_epoch ≥ working.basis_epoch then adv.basis_epoch else working.basis_epoch
  let basisAdv : Bool := adv.changed || commitInp.projected_basis_changed || commitInp.drifted
  let rev := revokeFacts {
    basis_id := resolvedBid
    basis_epoch := postAdvEpoch
    facts := adv.facts.map (fun slot =>
      if slot.origin == .Renewed then { slot with basis_epoch := some postAdvEpoch } else slot)
    basis_already_advanced := basisAdv
    revoke_specs := commitInp.revoke_specs
  }
  let gv2 := gvAdvance originState.basis_id originState.basis_epoch adv.basis_id adv.basis_epoch
    commitInp.renewed_facts adv.changed gv1
  let gv3 := gvRevoke resolvedBid postAdvEpoch rev.basis_epoch commitInp.revoke_specs rev.bumped_epoch gv2
  let targetBid := match commitInp.stamp_mode with | .Captured => commitInp.captured_basis_id | .Next => resolvedBid
  let targetEp := match commitInp.stamp_mode with | .Captured => commitInp.captured_basis_epoch | .Next => rev.basis_epoch
  gvStamp commitInp.set_facts commitInp.stamp_mode targetBid targetEp resolvedBid rev.basis_epoch gv3

/-- Single atomic step of the concurrent `BasisKernel` state machine. Every transition
    invokes the exact `BasisKernelSpec` reducer proved equivalent to `BasisKernelIR`. -/
inductive BasisKernelStep : MachineState → MachineState → Prop where
  | create (m : MachineState) (inp : CreateEvalInput) (st' : BasisState)
      (hEx : inp.existing = m.record)
      (hKind : (evaluateCreate inp).kind = .CommitCreate)
      (hNext : (evaluateCreate inp).next_state = some st') :
      BasisKernelStep m {
        record := some st'
        workers := m.workers
        genuinelyValid := fun b e f =>
          m.genuinelyValid b e f ∨
          (b = inp.created_basis_id ∧ e = initialEpoch ∧
            ∃ sp ∈ inp.initial_facts, sp.bound_to_basis = true ∧ sp.name = f)
      }
  | capture (m : MachineState) (cur : BasisState) (inp : CaptureEvalInput)
      (hRec : m.record = some cur)
      (hEx : inp.existing = some cur)
      (hEpHi : cur.basis_epoch + 1 < maxInt53)
      (hRevHi : cur.revision + 2 < maxInt53) :
      BasisKernelStep m {
        record := (evaluateCapture inp).persisted_state
        workers :=
          match (evaluateCapture inp).kind, (evaluateCapture inp).captured_state with
          | .Proceed, some capSt =>
            { captured_basis_id := capSt.basis_id
              captured_basis_epoch := capSt.basis_epoch
              in_flight_phase := inp.in_flight_phase
              pre_in_flight_phase := (evaluateCapture inp).pre_in_flight_phase
              in_flight_revision := (evaluateCapture inp).in_flight_revision } :: m.workers
          | _, _ => m.workers
        genuinelyValid := m.genuinelyValid
      }
  | restore_in_flight (m : MachineState) (cur : BasisState) (w : InFlightWorker)
      (inp : RestoreInFlightInput)
      (hRec : m.record = some cur)
      (hW : w ∈ m.workers)
      (hCur : inp.current = some cur)
      (hIfp : inp.in_flight_phase = w.in_flight_phase)
      (hPre : inp.pre_in_flight_phase = w.pre_in_flight_phase)
      (hRev : inp.in_flight_revision = w.in_flight_revision)
      (hEpHi : cur.basis_epoch + 1 < maxInt53)
      (hRevHi : cur.revision + 2 < maxInt53) :
      BasisKernelStep m {
        record := (evaluateRestoreInFlight inp).next_state
        workers := m.workers
        genuinelyValid := m.genuinelyValid
      }
  | fence_abort (m : MachineState) (cur : BasisState) (w : InFlightWorker)
      (fenceInp : FenceApplyInput)
      (hRec : m.record = some cur)
      (hW : w ∈ m.workers)
      (hEx : fenceInp.existing = some cur)
      (hCapBid : fenceInp.captured_basis_id = w.captured_basis_id)
      (hCapEp : fenceInp.captured_basis_epoch = w.captured_basis_epoch)
      (hIfp : fenceInp.in_flight_phase = w.in_flight_phase)
      (hPre : fenceInp.pre_in_flight_phase = w.pre_in_flight_phase)
      (hRev : fenceInp.in_flight_revision = w.in_flight_revision)
      (hEpHi : cur.basis_epoch + 3 < maxInt53)
      (hRevHi : cur.revision + 3 < maxInt53) :
      BasisKernelStep m {
        record := (evaluateFenceApply fenceInp).abort_state
        workers := m.workers
        genuinelyValid := m.genuinelyValid
      }
  | fence_commit (m : MachineState) (cur preSync working : BasisState) (w : InFlightWorker)
      (fenceInp : FenceApplyInput) (commitInp : CommitApplyInput)
      (hRec : m.record = some cur)
      (hW : w ∈ m.workers)
      (hEx : fenceInp.existing = some cur)
      (hCapBid : fenceInp.captured_basis_id = w.captured_basis_id)
      (hCapEp : fenceInp.captured_basis_epoch = w.captured_basis_epoch)
      (hIfp : fenceInp.in_flight_phase = w.in_flight_phase)
      (hPre : fenceInp.pre_in_flight_phase = w.pre_in_flight_phase)
      (hRev : fenceInp.in_flight_revision = w.in_flight_revision)
      (hReady : (evaluateFenceApply fenceInp).kind = .ReadyToApply)
      (hPreSt : (evaluateFenceApply fenceInp).pre_sync_state = some preSync)
      (hWorkSt : (evaluateFenceApply fenceInp).working_state = some working)
      (hWirePre : commitInp.pre_sync_state = preSync)
      (hWireWork : commitInp.working_state = working)
      (hWireCapBid : commitInp.captured_basis_id = w.captured_basis_id)
      (hWireCapEp : commitInp.captured_basis_epoch = w.captured_basis_epoch)
      (hWireProj : commitInp.projected_basis_changed = (evaluateFenceApply fenceInp).projected_basis_changed)
      (hWireDrift : commitInp.drifted = (evaluateFenceApply fenceInp).drifted)
      (hComm : (evaluateCommitApply commitInp).kind = .Committed)
      (hEpHi : cur.basis_epoch + 4 < maxInt53)
      (hRevHi : cur.revision + 4 < maxInt53) :
      BasisKernelStep m {
        record := some (evaluateCommitApply commitInp).committed_state
        workers := m.workers
        genuinelyValid := gvAfterCommit fenceInp (fenceRollbackBase fenceInp cur) preSync working commitInp m.genuinelyValid
      }
  | abandon (m : MachineState) (cur : BasisState) (term : String)
      (hRec : m.record = some cur)
      (hRevHi : cur.revision + 1 < maxInt53) :
      BasisKernelStep m {
        record := (evaluateAbandon { current := some cur, terminal_phase := term }).next_state
        workers := m.workers
        genuinelyValid := m.genuinelyValid
      }

/-- Reflexive-transitive reachability of `BasisKernelStep` from `m₀`. -/
inductive BasisKernelReachableFrom (m₀ : MachineState) : MachineState → Prop where
  | refl : BasisKernelReachableFrom m₀ m₀
  | step {m₁ m₂} : BasisKernelReachableFrom m₀ m₁ → BasisKernelStep m₁ m₂ → BasisKernelReachableFrom m₀ m₂

/-- Reachability from `MachineInit`. -/
abbrev BasisKernelReachable (m : MachineState) : Prop :=
  BasisKernelReachableFrom MachineInit m

private theorem factsInv_mono {gv₁ gv₂ : String → Int → String → Prop} {bid : String} {ep : Int}
    {facts : List FactSlot}
    (hMono : ∀ b e f, gv₁ b e f → gv₂ b e f)
    (hInv : FactsInv gv₁ bid ep facts) :
    FactsInv gv₂ bid ep facts := by
  intro slot hMem
  rcases hInv slot hMem with ⟨hEp, hBound⟩
  exact ⟨hEp, fun hb => ⟨(hBound hb).1, fun hAct => hMono _ _ _ ((hBound hb).2 hAct)⟩⟩

private theorem factsInv_advanceBasis
    (inp : AdvanceBasisInput) (gv : String → Int → String → Prop)
    (hlo : 0 ≤ inp.basis_epoch) (hhi : inp.basis_epoch < maxInt53)
    (hInv : FactsInv gv inp.basis_id inp.basis_epoch inp.facts) :
    let adv := advanceBasis inp
    FactsInv (gvAdvance inp.basis_id inp.basis_epoch adv.basis_id adv.basis_epoch inp.renewed_facts adv.changed gv)
      adv.basis_id adv.basis_epoch adv.facts := by
  unfold advanceBasis
  cases hEq : (inp.next_basis_id == inp.basis_id) with
  | true =>
    simp only [↓reduceIte]
    intro slot hMem
    rw [List.mem_map] at hMem
    rcases hMem with ⟨orig, hOrigMem, rfl⟩
    rcases hInv orig hOrigMem with ⟨hEp, hBound⟩
    refine ⟨hEp, fun hb => ⟨(hBound hb).1, fun hAct => Or.inl ((hBound hb).2 hAct)⟩⟩
  | false =>
    have hsat : satAdd inp.basis_epoch oneInt = inp.basis_epoch + 1 := satAdd_one_eq hlo hhi
    simp only [Bool.false_eq_true, ↓reduceIte, hsat]
    intro slot hMem
    rw [List.mem_map] at hMem
    rcases hMem with ⟨orig, hOrigMem, rfl⟩
    rcases hInv orig hOrigMem with ⟨hEp, hBound⟩
    cases hb : orig.bound_to_basis with
    | false =>
      simp only [Bool.not_false, ↓reduceIte]
      exact ⟨fun fe hfe => by have := hEp fe hfe; omega, fun h => by cases h⟩
    | true =>
      simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
      cases hKeep : (orig.basis_id == inp.basis_id &&
          (match orig.basis_epoch with | none => true | some fe => fe == inp.basis_epoch) &&
          inp.renewed_facts.contains orig.name) with
      | true =>
        simp only [↓reduceIte]
        simp only [Bool.and_eq_true] at hKeep
        rcases hKeep with ⟨⟨hBidEq, hEpEq⟩, hRen⟩
        refine ⟨fun fe hfe => by injection hfe with h; omega, fun _ => ?_⟩
        refine ⟨⟨inp.basis_epoch + 1, rfl, Int.le_refl _⟩, fun _ => ?_⟩
        have hOrigAct : isBoundSlotActive inp.basis_id inp.basis_epoch orig = true := by
          simp [isBoundSlotActive, hb, hBidEq]
          exact hEpEq
        exact Or.inr ⟨rfl, rfl, rfl, List.contains_iff_mem.mp hRen, (hBound hb).2 hOrigAct⟩
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte]
        set fe' := match orig.basis_epoch with
          | none => inp.basis_epoch
          | some fe => if fe ≤ inp.basis_epoch then fe else inp.basis_epoch
        have hfeLe : fe' ≤ inp.basis_epoch := by
          dsimp only [fe']
          cases orig.basis_epoch with
          | none => exact Int.le_refl _
          | some fe => split <;> omega
        refine ⟨fun fe hfe => ?_, fun _ => ?_⟩
        · have hfeEq : fe' = fe := by injection hfe
          omega
        · refine ⟨⟨fe', rfl, by omega⟩, fun hAct => ?_⟩
          exfalso
          have hAct' : fe' = inp.basis_epoch + 1 := by
            simp only [isBoundSlotActive, Bool.true_and, Bool.and_eq_true, beq_iff_eq] at hAct
            exact hAct.2
          omega

private theorem factsInv_advanceBasis_no_renew
    (inp : AdvanceBasisInput) (gv : String → Int → String → Prop)
    (hNoRen : inp.renewed_facts = [])
    (hlo : 0 ≤ inp.basis_epoch) (hhi : inp.basis_epoch < maxInt53)
    (hInv : FactsInv gv inp.basis_id inp.basis_epoch inp.facts) :
    let adv := advanceBasis inp
    FactsInv gv adv.basis_id adv.basis_epoch adv.facts := by
  have h := factsInv_advanceBasis inp gv hlo hhi hInv
  refine factsInv_mono ?_ h
  intro b e f hgv
  rcases hgv with hOld | ⟨_, _, _, hMem, _⟩
  · exact hOld
  · rw [hNoRen] at hMem; cases hMem

private theorem factsInv_revokeFacts
    (inp : RevokeFactsInput) (gv : String → Int → String → Prop)
    (hlo : 0 ≤ inp.basis_epoch) (hhi : inp.basis_epoch < maxInt53)
    (hInv : FactsInv gv inp.basis_id inp.basis_epoch inp.facts) :
    let rev := revokeFacts inp
    FactsInv (gvRevoke inp.basis_id inp.basis_epoch rev.basis_epoch inp.revoke_specs rev.bumped_epoch gv)
      inp.basis_id rev.basis_epoch rev.facts := by
  unfold revokeFacts
  dsimp only
  cases hLen : (clampInt53 (Int.ofNat inp.revoke_specs.length) == zeroInt) with
  | true =>
    simp only [↓reduceIte]
    exact factsInv_mono (fun _ _ _ h => Or.inl h) hInv
  | false =>
    simp only [Bool.false_eq_true, ↓reduceIte]
    cases hSkip : (!(inp.revoke_specs.any (·.bound_to_basis)) || inp.basis_already_advanced) with
    | true =>
      simp only [↓reduceIte]
      intro slot hMem
      rw [List.mem_filter] at hMem
      rcases hInv slot hMem.1 with ⟨hEp, hBound⟩
      exact ⟨hEp, fun hb => ⟨(hBound hb).1, fun hAct => Or.inl ((hBound hb).2 hAct)⟩⟩
    | false =>
      have hsat : satAdd inp.basis_epoch oneInt = inp.basis_epoch + 1 := satAdd_one_eq hlo hhi
      simp only [Bool.false_eq_true, ↓reduceIte, hsat]
      intro slot hMem
      rw [List.mem_map] at hMem
      rcases hMem with ⟨orig, hFilt, rfl⟩
      rw [List.mem_filter] at hFilt
      rcases hFilt with ⟨hOrigMem, hNotRev⟩
      rcases hInv orig hOrigMem with ⟨hEp, hBound⟩
      have hNotInRev : orig.name ∉ inp.revoke_specs.map (·.name) := by
        intro hIn
        have hC : (inp.revoke_specs.map (·.name)).contains orig.name = true := List.contains_iff_mem.mpr hIn
        rw [hC] at hNotRev
        cases hNotRev
      cases hActOld : isBoundSlotActive inp.basis_id inp.basis_epoch orig with
      | true =>
        simp only [↓reduceIte]
        have hb : orig.bound_to_basis = true := by
          unfold isBoundSlotActive at hActOld
          cases hbo : orig.bound_to_basis with
          | true => rfl
          | false => simp [hbo] at hActOld
        refine ⟨fun fe hfe => by injection hfe with h; omega, fun _ => ?_⟩
        refine ⟨⟨inp.basis_epoch + 1, rfl, Int.le_refl _⟩, fun _ => ?_⟩
        exact Or.inr ⟨rfl, rfl, rfl, (hBound hb).2 hActOld, hNotInRev⟩
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte]
        refine ⟨fun fe hfe => by have := hEp fe hfe; omega, fun hb => ?_⟩
        rcases (hBound hb).1 with ⟨fe, hfe, hfeLe⟩
        refine ⟨⟨fe, hfe, by omega⟩, fun hActNew => ?_⟩
        exfalso
        simp only [isBoundSlotActive, hb, hfe, Bool.true_and, Bool.and_eq_true, beq_iff_eq] at hActNew
        omega

private theorem factsInv_stampFactSlots
    (inp : StampFactsInput) (gv : String → Int → String → Prop)
    (hTargetLe : inp.target_basis_epoch ≤ inp.live_basis_epoch)
    (hInv : FactsInv gv inp.live_basis_id inp.live_basis_epoch inp.facts) :
    FactsInv
      (gvStamp inp.set_facts inp.stamp_mode inp.target_basis_id inp.target_basis_epoch
        inp.live_basis_id inp.live_basis_epoch gv)
      inp.live_basis_id inp.live_basis_epoch (stampFactSlots inp) := by
  unfold stampFactSlots
  dsimp only
  set gv' := gvStamp inp.set_facts inp.stamp_mode inp.target_basis_id inp.target_basis_epoch
    inp.live_basis_id inp.live_basis_epoch gv
  have hInit : FactsInv gv' inp.live_basis_id inp.live_basis_epoch inp.facts :=
    factsInv_mono (fun _ _ _ h => Or.inl h) hInv
  have hStep : ∀ (specs : List FactSpecInput) (acc : List FactSlot),
      (∀ sp ∈ specs, sp ∈ inp.set_facts) →
      FactsInv gv' inp.live_basis_id inp.live_basis_epoch acc →
      FactsInv gv' inp.live_basis_id inp.live_basis_epoch
        (specs.foldl
          (fun a spec =>
            if spec.bound_to_basis &&
                ((inp.stamp_mode == .Captured) &&
                  (inp.target_basis_id != inp.live_basis_id ||
                    inp.target_basis_epoch != inp.live_basis_epoch)) then
              a
            else
              a.filter (fun slot => slot.name != spec.name) ++ [{
                name := spec.name
                bound_to_basis := spec.bound_to_basis
                basis_id := inp.target_basis_id
                basis_epoch := some inp.target_basis_epoch
                origin := match inp.stamp_mode with | .Captured => .SetCaptured | .Next => .SetNext
              }])
          acc) := by
    intro specs
    induction specs with
    | nil => intro acc _ hAcc; exact hAcc
    | cons sp tl ih =>
      intro acc hSub hAcc
      simp only [List.foldl_cons]
      apply ih _ (fun s hs => hSub s (List.mem_cons_of_mem _ hs))
      by_cases hSkip : (sp.bound_to_basis &&
          ((inp.stamp_mode == .Captured) &&
            (inp.target_basis_id != inp.live_basis_id ||
              inp.target_basis_epoch != inp.live_basis_epoch))) = true
      · simp only [hSkip, ↓reduceIte]; exact hAcc
      · simp only [hSkip, Bool.false_eq_true, ↓reduceIte]
        intro slot hMem
        rw [List.mem_append] at hMem
        rcases hMem with hOld | hNew
        · rw [List.mem_filter] at hOld
          exact hAcc slot hOld.1
        · simp only [List.mem_singleton] at hNew
          subst hNew
          refine ⟨fun fe hfe => by injection hfe with h; omega, fun hb => ?_⟩
          refine ⟨⟨inp.target_basis_epoch, rfl, hTargetLe⟩, fun hAct => ?_⟩
          have hModeOk : inp.stamp_mode = .Next ∨
              (inp.target_basis_id = inp.live_basis_id ∧ inp.target_basis_epoch = inp.live_basis_epoch) := by
            cases hm : inp.stamp_mode with
            | Next => exact Or.inl rfl
            | Captured =>
              right
              change sp.bound_to_basis = true at hb
              have hSelf : (StampMode.Captured == StampMode.Captured) = true := rfl
              rw [hb, hm, hSelf] at hSkip
              simp only [Bool.true_and, Bool.or_eq_true, bne_iff_ne] at hSkip
              exact ⟨Classical.byContradiction fun hne => hSkip (Or.inl hne),
                     Classical.byContradiction fun hne => hSkip (Or.inr hne)⟩
          exact Or.inr ⟨rfl, rfl, hModeOk, sp, hSub sp (List.mem_cons_self ..), hb, rfl⟩
  exact hStep inp.set_facts inp.facts (fun _ h => h) hInit

private theorem appendLedger_mem (inp : AppendLedgerInput) (e : LedgerEntry)
    (hMem : e ∈ appendLedger inp) :
    e ∈ inp.ledger ∨ (∃ k, inp.commit_key = some k ∧ e = { commit_key := k, step_name := inp.step_name }) := by
  unfold appendLedger at hMem
  cases hk : inp.commit_key with
  | none =>
    simp only [hk] at hMem
    exact Or.inl hMem
  | some k =>
    simp only [hk] at hMem
    set updated : List LedgerEntry := { commit_key := k, step_name := inp.step_name } :: inp.ledger
    have hInUpdated : e ∈ updated := by
      cases hMax : inp.max_entries with
      | none =>
        simp only [hMax] at hMem
        exact hMem
      | some limit =>
        simp only [hMax] at hMem
        by_cases hle : limit ≤ zeroInt
        · simp only [hle, ↓reduceIte] at hMem; cases hMem
        · simp only [hle, ↓reduceIte] at hMem
          have hFoldSub : ∀ (l acc : List LedgerEntry),
              (∀ x ∈ acc, x ∈ updated) → (∀ x ∈ l, x ∈ updated) →
              ∀ x ∈ l.foldl (fun a item => if clampInt53 (Int.ofNat a.length) < limit then a ++ [item] else a) acc,
                x ∈ updated := by
            intro l
            induction l with
            | nil => intro acc hAcc _ x hx; exact hAcc x hx
            | cons hd tl ih =>
              intro acc hAcc hL x hx
              simp only [List.foldl_cons] at hx
              apply ih _ _ (fun y hy => hL y (List.mem_cons_of_mem _ hy)) x hx
              intro y hy
              by_cases hlt : clampInt53 (Int.ofNat acc.length) < limit
              · simp only [hlt, ↓reduceIte, List.mem_append, List.mem_singleton] at hy
                rcases hy with h1 | rfl
                · exact hAcc y h1
                · exact hL y (List.mem_cons_self ..)
              · simp only [hlt, ↓reduceIte] at hy
                exact hAcc y hy
          exact hFoldSub updated [] (fun _ h => by cases h) (fun _ h => h) e hMem
    rw [List.mem_cons] at hInUpdated
    rcases hInUpdated with rfl | hOld
    · exact Or.inr ⟨k, rfl, rfl⟩
    · exact Or.inl hOld

private theorem ledgerNoConflict_appendLedger (inp : AppendLedgerInput)
    (hPrev : LedgerNoConflict inp.ledger)
    (hFresh : (lookupLedger { ledger := inp.ledger, commit_key := inp.commit_key, step_name := inp.step_name }).status = .Absent) :
    LedgerNoConflict (appendLedger inp) := by
  have hNoKey : ∀ k, inp.commit_key = some k → ∀ e ∈ inp.ledger, e.commit_key ≠ k := by
    intro k hk e heMem hEq
    unfold lookupLedger at hFresh
    simp only [hk] at hFresh
    cases hf : inp.ledger.find? (fun x => x.commit_key == k) with
    | some entry =>
      simp only [hf] at hFresh
      by_cases hs : (entry.step_name == inp.step_name) = true <;> simp [hs] at hFresh
    | none =>
      have hNone := List.find?_eq_none.mp hf e heMem
      simp [hEq] at hNone
  intro e1 h1 e2 h2 hKeyEq
  rcases appendLedger_mem inp e1 h1 with h1Old | ⟨k1, hk1, rfl⟩
  · rcases appendLedger_mem inp e2 h2 with h2Old | ⟨k2, hk2, rfl⟩
    · exact hPrev e1 h1Old e2 h2Old hKeyEq
    · exact False.elim (hNoKey k2 hk2 e1 h1Old hKeyEq)
  · rcases appendLedger_mem inp e2 h2 with h2Old | ⟨k2, hk2, rfl⟩
    · exact False.elim (hNoKey k1 hk1 e2 h2Old hKeyEq.symm)
    · rfl

private theorem fenceRollbackBase_props (inp : FenceApplyInput) (cur : BasisState)
    (hRevLo : 0 ≤ cur.revision) (hRevHi : cur.revision < maxInt53) :
    let rb := fenceRollbackBase inp cur
    rb.basis_id = cur.basis_id ∧
    rb.basis_epoch = cur.basis_epoch ∧
    rb.facts = cur.facts ∧
    rb.ledger = cur.ledger ∧
    cur.revision ≤ rb.revision ∧
    rb.revision ≤ cur.revision + 1 := by
  unfold fenceRollbackBase
  cases inp.in_flight_phase with
  | none => simp; omega
  | some ifp =>
    cases inp.in_flight_revision with
    | none => simp; omega
    | some irev =>
      cases inp.pre_in_flight_phase with
      | none => simp; omega
      | some prePhase =>
        by_cases h : (cur.phase == ifp && cur.revision == irev) = true
        · simp [h, satAdd_one_eq hRevLo hRevHi]; omega
        · simp [h]; omega

private theorem fenceApply_ready_elim (c1 c2 : Bool) (m : Option String)
    (a b : FenceApplyOutput) (fc : String → FenceApplyOutput) (d : FenceApplyOutput)
    (ha : a.kind ≠ .ReadyToApply) (hb : b.kind ≠ .ReadyToApply)
    (hc : ∀ x, (fc x).kind ≠ .ReadyToApply)
    (hReady : (if c1 = true then a else if c2 = true then b else match m with | some x => fc x | none => d).kind = .ReadyToApply) :
    c1 = false ∧ c2 = false ∧ m = none := by
  cases c1 with
  | true => simp only [↓reduceIte] at hReady; exact False.elim (ha hReady)
  | false =>
    cases c2 with
    | true => simp only [Bool.false_eq_true, ↓reduceIte] at hReady; exact False.elim (hb hReady)
    | false =>
      cases m with
      | some x => simp only [Bool.false_eq_true, ↓reduceIte] at hReady; exact False.elim (hc x hReady)
      | none => exact ⟨rfl, rfl, rfl⟩

/-- Every single `BasisKernelStep` preserves `MachineInv` AND monotonically advances
    `(basis_epoch, revision)` whenever a record exists. -/
theorem basisKernelStep_preserves_inv_and_monotone {m₁ m₂ : MachineState}
    (hInv : MachineInv m₁) (hStep : BasisKernelStep m₁ m₂) :
    MachineInv m₂ ∧
    (∀ s₁ s₂, m₁.record = some s₁ → m₂.record = some s₂ →
      s₁.basis_epoch ≤ s₂.basis_epoch ∧ s₁.revision ≤ s₂.revision) := by
  cases hStep with
  | create inp st' hEx hKind hNext =>
    unfold evaluateCreate at hKind hNext
    rw [hEx] at hKind hNext
    cases hRec : m₁.record with
    | some cur =>
      rw [hRec] at hKind
      cases hlk : (lookupLedger { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name }).status <;>
        simp [hlk] at hKind
    | none =>
      unfold MachineInv at hInv
      rw [hRec] at hKind hNext hInv
      cases hRef : inp.when_refusal with
      | some _ => simp [hRef] at hKind
      | none =>
        simp only [hRef] at hKind hNext
        have hNext' :
            some
              { revision := initialRevision
                phase := inp.created_phase
                basis_id := inp.created_basis_id
                basis_epoch := initialEpoch
                facts := inp.initial_facts.map fun spec =>
                  { name := spec.name, bound_to_basis := spec.bound_to_basis,
                    basis_id := inp.created_basis_id, basis_epoch := some initialEpoch,
                    origin := .SetNext }
                ledger := appendLedger {
                  ledger := [], commit_key := inp.commit_key,
                  step_name := inp.step_name, max_entries := inp.max_ledger_entries }
                open_obls := inp.initial_open_obls } = some st' := by
          cases hmb : inp.minted_basis_id with
          | none =>
            simp only [hmb, Bool.false_eq_true, ↓reduceIte] at hNext
            exact hNext
          | some mid =>
            cases hne : (mid != inp.created_basis_id) with
            | true => simp [hmb, hne] at hKind
            | false =>
              simp only [hmb, hne, Bool.false_eq_true, ↓reduceIte] at hNext
              exact hNext
        injection hNext' with hStEq
        subst hStEq
        refine ⟨?_, fun _ _ h => by cases h⟩
        dsimp only [MachineInv]
        refine ⟨by decide, by decide, ?_, ?_, ?_⟩
        · intro slot hMem
          rw [List.mem_map] at hMem
          rcases hMem with ⟨sp, hSpMem, rfl⟩
          refine ⟨fun fe hfe => by injection hfe with h; omega, fun hb => ?_⟩
          exact ⟨⟨initialEpoch, rfl, Int.le_refl _⟩, fun _ => Or.inr ⟨rfl, rfl, sp, hSpMem, hb, rfl⟩⟩
        · apply ledgerNoConflict_appendLedger
          · intro e1 h1; cases h1
          · unfold lookupLedger; cases inp.commit_key <;> simp
        · intro w hw; rw [hInv] at hw; cases hw
  | capture cur inp hRec hEx hEpHi hRevHi =>
    dsimp only
    unfold MachineInv at hInv
    rw [hRec] at hInv
    rcases hInv with ⟨hEpLo, hRevLo, hFacts, hLed, hWorkers⟩
    unfold evaluateCapture
    rw [hEx]
    dsimp only
    cases hlk : (lookupLedger { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name }).status with
    | Replay =>
      refine ⟨⟨hEpLo, hRevLo, hFacts, hLed, hWorkers⟩, fun s1 s2 h1 h2 => ?_⟩
      rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
      exact ⟨Int.le_refl _, Int.le_refl _⟩
    | OpMismatch =>
      refine ⟨⟨hEpLo, hRevLo, hFacts, hLed, hWorkers⟩, fun s1 s2 h1 h2 => ?_⟩
      rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
      exact ⟨Int.le_refl _, Int.le_refl _⟩
    | Absent =>
      dsimp only
      generalize hadv : advanceBasis {
        basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
        next_basis_id := inp.observed_basis_id.getD cur.basis_id, renewed_facts := []
      } = adv
      have hAdvEp := advanceBasis_epoch_ge {
        basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
        next_basis_id := inp.observed_basis_id.getD cur.basis_id, renewed_facts := []
      } hEpLo (by dsimp only; omega)
      rw [hadv] at hAdvEp
      have hAdvFacts := factsInv_advanceBasis_no_renew {
        basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
        next_basis_id := inp.observed_basis_id.getD cur.basis_id, renewed_facts := []
      } m₁.genuinelyValid rfl hEpLo (by dsimp only; omega) hFacts
      rw [hadv] at hAdvFacts
      generalize hsyn : (if adv.changed = true then
          { cur with revision := satAdd cur.revision oneInt, basis_id := adv.basis_id,
                     basis_epoch := adv.basis_epoch, facts := adv.facts }
        else cur) = synced
      have hSynced :
          cur.basis_epoch ≤ synced.basis_epoch ∧
          cur.revision ≤ synced.revision ∧
          synced.revision ≤ cur.revision + 1 ∧
          FactsInv m₁.genuinelyValid synced.basis_id synced.basis_epoch synced.facts ∧
          synced.ledger = cur.ledger := by
        rw [← hsyn]
        cases hch : adv.changed with
        | false =>
          simp only [Bool.false_eq_true, ↓reduceIte]
          exact ⟨Int.le_refl _, Int.le_refl _, by omega, hFacts, trivial⟩
        | true =>
          simp only [↓reduceIte, satAdd_one_eq hRevLo (by omega)]
          exact ⟨hAdvEp.1, by omega, Int.le_refl _, hAdvFacts, trivial⟩
      rcases hSynced with ⟨hSEp, hSRevLo, hSRevHi, hSFacts, hSLed⟩
      have hInvSynced : MachineInv { record := some synced, workers := m₁.workers, genuinelyValid := m₁.genuinelyValid } := by
        refine ⟨by omega, by omega, hSFacts, by rw [hSLed]; exact hLed, ?_⟩
        intro w hw
        rcases hWorkers w hw with ⟨h1, h2, h3⟩
        exact ⟨h1, by omega, fun irev hir => by have := h3 irev hir; omega⟩
      by_cases hDriftAbort : (adv.changed && inp.drift_policy == .AbortOnDrift) = true
      · simp only [hDriftAbort, ↓reduceIte]
        refine ⟨hInvSynced, fun s1 s2 h1 h2 => ?_⟩
        rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
        exact ⟨hSEp, hSRevLo⟩
      · simp only [hDriftAbort, Bool.false_eq_true, ↓reduceIte]
        by_cases hPhase : (!inp.allowed_phases.contains synced.phase) = true
        · simp only [hPhase, ↓reduceIte]
          refine ⟨hInvSynced, fun s1 s2 h1 h2 => ?_⟩
          rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
          exact ⟨hSEp, hSRevLo⟩
        · simp only [hPhase, Bool.false_eq_true, ↓reduceIte]
          cases hMiss : inp.required_facts.find? (fun r => !(activeFactNames {
            basis_id := synced.basis_id, basis_epoch := synced.basis_epoch, facts := synced.facts
          }).contains r) with
          | some m =>
            refine ⟨hInvSynced, fun s1 s2 h1 h2 => ?_⟩
            rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
            exact ⟨hSEp, hSRevLo⟩
          | none =>
            cases hIfp : inp.in_flight_phase with
            | none =>
              refine ⟨⟨by omega, by omega, hSFacts, by rw [hSLed]; exact hLed, ?_⟩, fun s1 s2 h1 h2 => ?_⟩
              · intro w hw
                rw [List.mem_cons] at hw
                rcases hw with rfl | hOld
                · dsimp only; exact ⟨by omega, Int.le_refl _, fun _ h => by cases h⟩
                · rcases hWorkers w hOld with ⟨h1, h2, h3⟩
                  exact ⟨h1, by omega, fun irev hir => by have := h3 irev hir; omega⟩
              · rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
                exact ⟨hSEp, hSRevLo⟩
            | some ifp =>
              by_cases hNeP : (ifp != synced.phase) = true
              · simp only [hNeP, ↓reduceIte]
                have hSat2 : satAdd synced.revision oneInt = synced.revision + 1 :=
                  satAdd_one_eq (by omega) (by omega)
                rw [hSat2]
                dsimp only [MachineInv]
                refine ⟨⟨by omega, by omega, hSFacts, by rw [hSLed]; exact hLed, ?_⟩, fun s1 s2 h1 h2 => ?_⟩
                · intro w hw
                  rw [List.mem_cons] at hw
                  rcases hw with rfl | hOld
                  · dsimp only; exact ⟨by omega, Int.le_refl _, fun irev hir => by injection hir with h; omega⟩
                  · rcases hWorkers w hOld with ⟨h1, h2, h3⟩
                    exact ⟨h1, by omega, fun irev hir => by have := h3 irev hir; omega⟩
                · rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
                  dsimp only; exact ⟨hSEp, by omega⟩
              · simp only [hNeP, Bool.false_eq_true, ↓reduceIte]
                refine ⟨⟨by omega, by omega, hSFacts, by rw [hSLed]; exact hLed, ?_⟩, fun s1 s2 h1 h2 => ?_⟩
                · intro w hw
                  rw [List.mem_cons] at hw
                  rcases hw with rfl | hOld
                  · dsimp only; exact ⟨by omega, Int.le_refl _, fun _ h => by cases h⟩
                  · rcases hWorkers w hOld with ⟨h1, h2, h3⟩
                    exact ⟨h1, by omega, fun irev hir => by have := h3 irev hir; omega⟩
                · rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
                  exact ⟨hSEp, hSRevLo⟩
  | restore_in_flight cur w inp hRec hW hCur hIfp hPre hRev hEpHi hRevHi =>
    unfold MachineInv at hInv
    rw [hRec] at hInv
    rcases hInv with ⟨hEpLo, hRevLo, hFacts, hLed, hWorkers⟩
    unfold evaluateRestoreInFlight
    rw [hCur]
    dsimp only
    have hNoChange :
        MachineInv { record := some cur, workers := m₁.workers, genuinelyValid := m₁.genuinelyValid } ∧
        (∀ s₁ s₂, m₁.record = some s₁ → some cur = some s₂ →
          s₁.basis_epoch ≤ s₂.basis_epoch ∧ s₁.revision ≤ s₂.revision) := by
      refine ⟨⟨hEpLo, hRevLo, hFacts, hLed, hWorkers⟩, fun s1 s2 h1 h2 => ?_⟩
      rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
      exact ⟨Int.le_refl _, Int.le_refl _⟩
    cases hIfp' : inp.in_flight_phase with
    | none => simp only [Bool.not_false, ↓reduceIte]; exact hNoChange
    | some ifp =>
      cases hIrev' : inp.in_flight_revision with
      | none => simp only [Bool.not_false, ↓reduceIte]; exact hNoChange
      | some irev =>
        by_cases hOwns : (cur.phase == ifp && cur.revision == irev) = true
        · simp only [hOwns, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
          cases hPreP : inp.pre_in_flight_phase with
          | none => exact hNoChange
          | some prePhase =>
            dsimp only
            generalize hadv : advanceBasis {
              basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
              next_basis_id := inp.observed_basis_id.getD cur.basis_id, renewed_facts := []
            } = adv
            have hAdvEp := advanceBasis_epoch_ge {
              basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
              next_basis_id := inp.observed_basis_id.getD cur.basis_id, renewed_facts := []
            } hEpLo (by dsimp only; omega)
            rw [hadv] at hAdvEp
            have hAdvFacts := factsInv_advanceBasis_no_renew {
              basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
              next_basis_id := inp.observed_basis_id.getD cur.basis_id, renewed_facts := []
            } m₁.genuinelyValid rfl hEpLo (by dsimp only; omega) hFacts
            rw [hadv] at hAdvFacts
            generalize hsyn : (if adv.changed = true then
                { cur with revision := satAdd cur.revision oneInt, basis_id := adv.basis_id,
                           basis_epoch := adv.basis_epoch, facts := adv.facts }
              else cur) = synced
            have hSynced :
                cur.basis_epoch ≤ synced.basis_epoch ∧ cur.revision ≤ synced.revision ∧
                synced.revision ≤ cur.revision + 1 ∧
                FactsInv m₁.genuinelyValid synced.basis_id synced.basis_epoch synced.facts ∧
                synced.ledger = cur.ledger := by
              rw [← hsyn]
              cases hch : adv.changed with
              | false =>
                simp only [Bool.false_eq_true, ↓reduceIte]
                exact ⟨Int.le_refl _, Int.le_refl _, by omega, hFacts, trivial⟩
              | true =>
                simp only [↓reduceIte, satAdd_one_eq hRevLo (by omega)]
                exact ⟨hAdvEp.1, by omega, Int.le_refl _, hAdvFacts, trivial⟩
            rcases hSynced with ⟨hSEp, hSRevLo, hSRevHi, hSFacts, hSLed⟩
            have hSat2 : satAdd synced.revision oneInt = synced.revision + 1 :=
              satAdd_one_eq (by omega) (by omega)
            rw [hSat2]
            dsimp only [MachineInv]
            refine ⟨⟨by omega, by omega, hSFacts, by rw [hSLed]; exact hLed, ?_⟩, fun s1 s2 h1 h2 => ?_⟩
            · intro w' hw'
              rcases hWorkers w' hw' with ⟨h1, h2, h3⟩
              exact ⟨h1, by omega, fun irev' hir => by have := h3 irev' hir; omega⟩
            · rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
              dsimp only; exact ⟨hSEp, by omega⟩
        · simp only [hOwns, Bool.not_false, ↓reduceIte]; exact hNoChange
  | fence_abort cur w fenceInp hRec hW hEx hCapBid hCapEp hIfp hPre hRev hEpHi hRevHi =>
    unfold MachineInv at hInv
    rw [hRec] at hInv
    rcases hInv with ⟨hEpLo, hRevLo, hFacts, hLed, hWorkers⟩
    unfold evaluateFenceApply
    rw [hEx]
    dsimp only
    generalize hrb : fenceRollbackBase fenceInp cur = rb
    have hRbProps := fenceRollbackBase_props fenceInp cur hRevLo (by omega)
    rw [hrb] at hRbProps
    rcases hRbProps with ⟨hRbBid, hRbEp, hRbFacts, hRbLed, hRbRevLo, hRbRevHi⟩
    have hInvRb : MachineInv { record := some rb, workers := m₁.workers, genuinelyValid := m₁.genuinelyValid } := by
      refine ⟨by omega, by omega, by rw [hRbBid, hRbEp, hRbFacts]; exact hFacts, by rw [hRbLed]; exact hLed, ?_⟩
      intro w' hw'
      rcases hWorkers w' hw' with ⟨h1, h2, h3⟩
      exact ⟨h1, by omega, fun irev hir => by have := h3 irev hir; omega⟩
    cases hlk : (lookupLedger { ledger := cur.ledger, commit_key := fenceInp.commit_key, step_name := fenceInp.step_name }).status with
    | Replay =>
      refine ⟨⟨hEpLo, hRevLo, hFacts, hLed, hWorkers⟩, fun s1 s2 h1 h2 => ?_⟩
      rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
      exact ⟨Int.le_refl _, Int.le_refl _⟩
    | OpMismatch =>
      refine ⟨hInvRb, fun s1 s2 h1 h2 => ?_⟩
      rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
      exact ⟨by omega, hRbRevLo⟩
    | Absent =>
      by_cases hEarly : (fenceInp.drift_policy == .AbortOnDrift &&
          (rb.basis_id != fenceInp.captured_basis_id || rb.basis_epoch != fenceInp.captured_basis_epoch)) = true
      · simp only [hEarly, ↓reduceIte]
        refine ⟨hInvRb, fun s1 s2 h1 h2 => ?_⟩
        rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
        exact ⟨by omega, hRbRevLo⟩
      · simp only [hEarly, Bool.false_eq_true, ↓reduceIte]
        generalize hps : fencePreSync fenceInp rb = ps
        generalize hsync : advanceBasis {
          basis_id := ps.basis_id, basis_epoch := ps.basis_epoch, facts := ps.facts,
          next_basis_id := fenceInp.observed_basis_id.getD ps.basis_id, renewed_facts := []
        } = syncAdv
        generalize hwk : (if syncAdv.changed = true then
            { ps with revision := satAdd ps.revision oneInt, basis_id := syncAdv.basis_id,
                      basis_epoch := syncAdv.basis_epoch, facts := syncAdv.facts }
          else ps) = working
        generalize hab : (if (!fenceInp.projected_basis_id.isSome) = true then working
          else if (!syncAdv.changed) = true then rb
          else
            let liveAdv := advanceBasis {
              basis_id := rb.basis_id, basis_epoch := rb.basis_epoch, facts := rb.facts,
              next_basis_id := working.basis_id, renewed_facts := []
            }
            { rb with revision := satAdd rb.revision oneInt, basis_id := liveAdv.basis_id,
                      basis_epoch := liveAdv.basis_epoch, facts := liveAdv.facts }) = abortState
        have hAbortInv :
            MachineInv { record := some abortState, workers := m₁.workers, genuinelyValid := m₁.genuinelyValid } ∧
            cur.basis_epoch ≤ abortState.basis_epoch ∧ cur.revision ≤ abortState.revision := by
          rw [← hab]
          cases hProj : fenceInp.projected_basis_id with
          | none =>
            have hPsEq : ps = rb := by rw [← hps]; simp [fencePreSync, hProj]
            simp only [Option.isSome_none, Bool.not_false, ↓reduceIte]
            rw [← hwk]
            have hSAEp := advanceBasis_epoch_ge {
              basis_id := ps.basis_id, basis_epoch := ps.basis_epoch, facts := ps.facts,
              next_basis_id := fenceInp.observed_basis_id.getD ps.basis_id, renewed_facts := []
            } (by dsimp only; rw [hPsEq, hRbEp]; exact hEpLo) (by dsimp only; rw [hPsEq, hRbEp]; omega)
            rw [hsync] at hSAEp
            have hSFacts := factsInv_advanceBasis_no_renew {
              basis_id := ps.basis_id, basis_epoch := ps.basis_epoch, facts := ps.facts,
              next_basis_id := fenceInp.observed_basis_id.getD ps.basis_id, renewed_facts := []
            } m₁.genuinelyValid rfl (by dsimp only; rw [hPsEq, hRbEp]; exact hEpLo) (by dsimp only; rw [hPsEq, hRbEp]; omega)
              (by dsimp only; rw [hPsEq, hRbBid, hRbEp, hRbFacts]; exact hFacts)
            rw [hsync] at hSFacts
            cases hsc : syncAdv.changed with
            | false =>
              simp only [Bool.false_eq_true, ↓reduceIte, hPsEq]
              exact ⟨hInvRb, by omega, hRbRevLo⟩
            | true =>
              simp only [↓reduceIte, hPsEq]
              rw [satAdd_one_eq (by omega) (by omega)]
              have hEpGe : cur.basis_epoch ≤ syncAdv.basis_epoch := by
                have := hSAEp.1; rw [hPsEq, hRbEp] at this; exact this
              dsimp only [MachineInv]
              refine ⟨⟨by omega, by omega, hSFacts, by rw [hRbLed]; exact hLed, ?_⟩, hEpGe, by omega⟩
              intro w' hw'
              rcases hWorkers w' hw' with ⟨h1, h2, h3⟩
              exact ⟨h1, by omega, fun irev hir => by have := h3 irev hir; omega⟩
          | some projBid =>
            simp only [Option.isSome_some, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
            cases hsc : syncAdv.changed with
            | false =>
              simp only [Bool.not_false, ↓reduceIte]
              exact ⟨hInvRb, by omega, hRbRevLo⟩
            | true =>
              simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
              generalize hlive : advanceBasis {
                basis_id := rb.basis_id, basis_epoch := rb.basis_epoch, facts := rb.facts,
                next_basis_id := working.basis_id, renewed_facts := []
              } = liveAdv
              have hLAEp := advanceBasis_epoch_ge {
                basis_id := rb.basis_id, basis_epoch := rb.basis_epoch, facts := rb.facts,
                next_basis_id := working.basis_id, renewed_facts := []
              } (by dsimp only; rw [hRbEp]; exact hEpLo) (by dsimp only; rw [hRbEp]; omega)
              rw [hlive] at hLAEp
              have hLFacts := factsInv_advanceBasis_no_renew {
                basis_id := rb.basis_id, basis_epoch := rb.basis_epoch, facts := rb.facts,
                next_basis_id := working.basis_id, renewed_facts := []
              } m₁.genuinelyValid rfl (by dsimp only; rw [hRbEp]; exact hEpLo) (by dsimp only; rw [hRbEp]; omega)
                (by dsimp only; rw [hRbBid, hRbEp, hRbFacts]; exact hFacts)
              rw [hlive] at hLFacts
              rw [satAdd_one_eq (by omega) (by omega)]
              have hEpGe : cur.basis_epoch ≤ liveAdv.basis_epoch := by
                have := hLAEp.1; rw [hRbEp] at this; exact this
              dsimp only [MachineInv]
              refine ⟨⟨by omega, by omega, hLFacts, by rw [hRbLed]; exact hLed, ?_⟩, hEpGe, by omega⟩
              intro w' hw'
              rcases hWorkers w' hw' with ⟨h1, h2, h3⟩
              exact ⟨h1, by omega, fun irev hir => by have := h3 irev hir; omega⟩
        have hAbGoal : ∀ out : FenceApplyOutput, out.abort_state = some abortState →
            MachineInv { record := out.abort_state, workers := m₁.workers, genuinelyValid := m₁.genuinelyValid } ∧
            (∀ s₁ s₂, m₁.record = some s₁ → out.abort_state = some s₂ →
              s₁.basis_epoch ≤ s₂.basis_epoch ∧ s₁.revision ≤ s₂.revision) := by
          intro out hOut
          rw [hOut]
          refine ⟨hAbortInv.1, fun s1 s2 h1 h2 => ?_⟩
          rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
          exact ⟨hAbortInv.2.1, hAbortInv.2.2⟩
        apply hAbGoal
        by_cases hc1 : (fenceInp.drift_policy == .AbortOnDrift &&
            ((syncAdv.changed ||
                working.basis_id != (if fenceInp.projected_basis_id.isSome = true then ps.basis_id else fenceInp.captured_basis_id)) ||
              working.basis_epoch != (if fenceInp.projected_basis_id.isSome = true then ps.basis_epoch else fenceInp.captured_basis_epoch))) = true
        · simp only [hc1, ↓reduceIte]
        · simp only [hc1, Bool.false_eq_true, ↓reduceIte]
          by_cases hc2 : (!fenceInp.allowed_phases.contains working.phase) = true
          · simp only [hc2, ↓reduceIte]
          · simp only [hc2, Bool.false_eq_true, ↓reduceIte]
            cases fenceInp.required_facts.find? (fun r => !(activeFactNames {
              basis_id := working.basis_id, basis_epoch := working.basis_epoch, facts := working.facts
            }).contains r) <;> rfl
  | fence_commit cur preSync working w fenceInp commitInp
      hRec hW hEx hCapBid hCapEp hIfp hPre hRev hReady hPreSt hWorkSt
      hWirePre hWireWork hWireCapBid hWireCapEp hWireProj hWireDrift hComm hEpHi hRevHi =>
    unfold MachineInv at hInv
    rw [hRec] at hInv
    rcases hInv with ⟨hEpLo, hRevLo, hFacts, hLed, hWorkers⟩
    rcases hWorkers w hW with ⟨hWCapLo, hWCapLe, _⟩
    generalize hrb : fenceRollbackBase fenceInp cur = rb
    have hRbProps := fenceRollbackBase_props fenceInp cur hRevLo (by omega)
    rw [hrb] at hRbProps
    rcases hRbProps with ⟨hRbBid, hRbEp, hRbFacts, hRbLed, hRbRevLo, hRbRevHi⟩
    -- 1. Extract preSync and working invariants from `evaluateFenceApply`
    have hFence :
        preSync = fencePreSync fenceInp rb ∧
        cur.basis_epoch ≤ preSync.basis_epoch ∧
        preSync.basis_epoch ≤ cur.basis_epoch + 1 ∧
        cur.revision ≤ preSync.revision ∧
        preSync.revision ≤ cur.revision + 2 ∧
        preSync.basis_epoch ≤ working.basis_epoch ∧
        working.basis_epoch ≤ cur.basis_epoch + 2 ∧
        preSync.revision ≤ working.revision ∧
        working.revision ≤ cur.revision + 3 ∧
        (working.basis_id = preSync.basis_id → working.basis_epoch = preSync.basis_epoch) ∧
        (working.basis_id ≠ preSync.basis_id → working.basis_epoch = preSync.basis_epoch + 1) ∧
        working.ledger = cur.ledger ∧
        FactsInv (gvAfterPreSync fenceInp rb m₁.genuinelyValid) preSync.basis_id preSync.basis_epoch preSync.facts ∧
        FactsInv (gvAfterPreSync fenceInp rb m₁.genuinelyValid) working.basis_id working.basis_epoch working.facts := by
      unfold evaluateFenceApply at hReady hPreSt hWorkSt
      rw [hEx] at hReady hPreSt hWorkSt
      dsimp only at hReady hPreSt hWorkSt
      rw [hrb] at hReady hPreSt hWorkSt
      cases hlk : (lookupLedger { ledger := cur.ledger, commit_key := fenceInp.commit_key, step_name := fenceInp.step_name }).status with
      | Replay => simp [hlk] at hReady
      | OpMismatch => simp [hlk] at hReady
      | Absent =>
        simp only [hlk] at hReady hPreSt hWorkSt
        by_cases hEarly : (fenceInp.drift_policy == .AbortOnDrift &&
            (rb.basis_id != fenceInp.captured_basis_id || rb.basis_epoch != fenceInp.captured_basis_epoch)) = true
        · simp [hEarly] at hReady
        · simp only [hEarly, Bool.false_eq_true, ↓reduceIte] at hReady hPreSt hWorkSt
          let ps := fencePreSync fenceInp rb
          have hPs :
              cur.basis_epoch ≤ ps.basis_epoch ∧
              ps.basis_epoch ≤ cur.basis_epoch + 1 ∧
              cur.revision ≤ ps.revision ∧
              ps.revision ≤ cur.revision + 2 ∧
              ps.ledger = cur.ledger ∧
              FactsInv (gvAfterPreSync fenceInp rb m₁.genuinelyValid) ps.basis_id ps.basis_epoch ps.facts := by
            unfold ps fencePreSync gvAfterPreSync
            cases hProj : fenceInp.projected_basis_id with
            | none =>
              dsimp only
              refine ⟨by omega, by omega, hRbRevLo, by omega, hRbLed, ?_⟩
              rw [hRbBid, hRbEp, hRbFacts]; exact hFacts
            | some projBid =>
              dsimp only
              let pArg : AdvanceBasisInput := {
                basis_id := rb.basis_id, basis_epoch := rb.basis_epoch, facts := rb.facts,
                next_basis_id := projBid, renewed_facts := fenceInp.projected_renewed_facts
              }
              have hpLo : 0 ≤ pArg.basis_epoch := by dsimp only [pArg]; omega
              have hpHi : pArg.basis_epoch < maxInt53 := by dsimp only [pArg]; omega
              have hPAEp := advanceBasis_epoch_ge pArg hpLo hpHi
              have hPFacts1 := factsInv_advanceBasis pArg m₁.genuinelyValid hpLo hpHi
                (by dsimp only [pArg]; rw [hRbBid, hRbEp, hRbFacts]; exact hFacts)
              have hPFacts2 := factsInv_stampFactSlots {
                facts := (advanceBasis pArg).facts
                set_facts := fenceInp.projected_set_facts
                stamp_mode := .Next
                target_basis_id := (advanceBasis pArg).basis_id
                target_basis_epoch := (advanceBasis pArg).basis_epoch
                live_basis_id := (advanceBasis pArg).basis_id
                live_basis_epoch := (advanceBasis pArg).basis_epoch
              } _ (Int.le_refl _) hPFacts1
              rw [satAdd_one_eq (by omega) (by omega)]
              have hP1 : cur.basis_epoch ≤ (advanceBasis pArg).basis_epoch := by
                have := hPAEp.1; dsimp only [pArg] at this ⊢; omega
              have hP2 : (advanceBasis pArg).basis_epoch ≤ cur.basis_epoch + 1 := by
                have := hPAEp.2.1; dsimp only [pArg] at this ⊢; omega
              exact ⟨hP1, hP2, by omega, by omega, hRbLed, hPFacts2⟩
          rcases hPs with ⟨hPsEp1, hPsEp2, hPsRev1, hPsRev2, hPsLed, hPsFacts⟩
          generalize hps : fencePreSync fenceInp rb = ps' at hReady hPreSt hWorkSt
          have hPsEq' : ps' = ps := by rw [← hps]
          subst hPsEq'
          generalize hsync : advanceBasis {
            basis_id := ps.basis_id, basis_epoch := ps.basis_epoch, facts := ps.facts,
            next_basis_id := fenceInp.observed_basis_id.getD ps.basis_id, renewed_facts := []
          } = syncAdv at hReady hPreSt hWorkSt
          have hSAEp := advanceBasis_epoch_ge {
            basis_id := ps.basis_id, basis_epoch := ps.basis_epoch, facts := ps.facts,
            next_basis_id := fenceInp.observed_basis_id.getD ps.basis_id, renewed_facts := []
          } (by dsimp only; omega) (by dsimp only; omega)
          rw [hsync] at hSAEp
          dsimp only at hSAEp
          have hSyncFacts := factsInv_advanceBasis_no_renew {
            basis_id := ps.basis_id, basis_epoch := ps.basis_epoch, facts := ps.facts,
            next_basis_id := fenceInp.observed_basis_id.getD ps.basis_id, renewed_facts := []
          } (gvAfterPreSync fenceInp rb m₁.genuinelyValid) rfl (by dsimp only; omega) (by dsimp only; omega) hPsFacts
          rw [hsync] at hSyncFacts
          dsimp only at hSyncFacts
          rcases fenceApply_ready_elim _ _ _ _ _ _ _ (by intro h; cases h) (by intro h; cases h) (fun _ h => by cases h) hReady
            with ⟨hPostF, hPhF, hMissN⟩
          simp only [hPostF, hPhF, hMissN, Bool.false_eq_true, ↓reduceIte] at hPreSt hWorkSt
          injection hPreSt with hPreEq
          injection hWorkSt with hWorkEq
          subst hPreEq; subst hWorkEq
          refine ⟨rfl, hPsEp1, hPsEp2, hPsRev1, hPsRev2, ?_, ?_, ?_, ?_, ?_, ?_, ?_, hPsFacts, ?_⟩
          · cases hsc : syncAdv.changed
            · simp only [Bool.false_eq_true, ↓reduceIte]; exact Int.le_refl _
            · simp only [↓reduceIte]; exact hSAEp.1
          · cases hsc : syncAdv.changed
            · simp only [Bool.false_eq_true, ↓reduceIte]; omega
            · simp only [↓reduceIte]; have := hSAEp.2.1; omega
          · cases hsc : syncAdv.changed
            · simp only [Bool.false_eq_true, ↓reduceIte]; exact Int.le_refl _
            · simp only [↓reduceIte]; rw [satAdd_one_eq (by omega) (by omega)]; omega
          · cases hsc : syncAdv.changed
            · simp only [Bool.false_eq_true, ↓reduceIte]; omega
            · simp only [↓reduceIte]; rw [satAdd_one_eq (by omega) (by omega)]; omega
          · cases hsc : syncAdv.changed with
            | false => intro _; simp only [Bool.false_eq_true, ↓reduceIte]
            | true =>
              intro hEqId
              exfalso
              simp only [↓reduceIte] at hEqId
              rw [← hsync] at hsc hEqId
              unfold advanceBasis at hsc hEqId
              cases hId : (fenceInp.observed_basis_id.getD ps.basis_id == ps.basis_id) with
              | true => simp [hId] at hsc
              | false =>
                simp [hId] at hEqId
                have hBeq : (fenceInp.observed_basis_id.getD ps.basis_id == ps.basis_id) = true := beq_iff_eq.mpr hEqId
                rw [hBeq] at hId; cases hId
          · cases hsc : syncAdv.changed with
            | false => intro hNeId; simp only [Bool.false_eq_true, ↓reduceIte] at hNeId; exact False.elim (hNeId rfl)
            | true =>
              intro _
              simp only [↓reduceIte]
              exact hSAEp.2.2.1 hsc
          · cases hsc : syncAdv.changed <;> simp [hPsLed]
          · cases hsc : syncAdv.changed with
            | false => simp only [Bool.false_eq_true, ↓reduceIte]; exact hPsFacts
            | true => simp only [↓reduceIte]; exact hSyncFacts
    rcases hFence with ⟨hPreDef, hPsEp1, hPsEp2, hPsRev1, hPsRev2, hWkEp1, hWkEp2, hWkRev1, hWkRev2,
      hWkSameId, hWkDiffId, hWkLed, hPsFacts, hWkFacts⟩
    -- 2. Propagate invariants through `evaluateCommitApply`
    unfold evaluateCommitApply at hComm ⊢
    rw [hWirePre, hWireWork] at hComm ⊢
    cases hlk : (lookupLedger { ledger := working.ledger, commit_key := commitInp.commit_key, step_name := commitInp.step_name }).status with
    | Replay => simp [hlk] at hComm
    | OpMismatch => simp [hlk] at hComm
    | Absent =>
      simp only [hlk] at hComm ⊢
      cases hmo : (consumeObls { open_obls := working.open_obls, consume_obls := commitInp.consume_obls }).missing_obl with
      | some m => simp [hmo] at hComm
      | none =>
        simp only [hmo] at hComm ⊢
        dsimp only [MachineInv, gvAfterCommit]
        suffices hBody : ∀ (resolvedBid : String) (hasNext : Bool),
            let usePreSync : Bool :=
              hasNext &&
                preSync.basis_id == commitInp.captured_basis_id &&
                preSync.basis_epoch == commitInp.captured_basis_epoch &&
                (working.basis_id == resolvedBid || working.basis_id == preSync.basis_id)
            let originState := if usePreSync then preSync else working
            let adv := advanceBasis {
              basis_id := originState.basis_id
              basis_epoch := originState.basis_epoch
              facts := originState.facts
              next_basis_id := resolvedBid
              renewed_facts := commitInp.renewed_facts
            }
            let postAdvEpoch : Int :=
              if adv.basis_epoch ≥ working.basis_epoch then adv.basis_epoch else working.basis_epoch
            let basisAdv : Bool := adv.changed || commitInp.projected_basis_changed || commitInp.drifted
            let rev := revokeFacts {
              basis_id := resolvedBid
              basis_epoch := postAdvEpoch
              facts := adv.facts.map (fun slot =>
                if slot.origin == .Renewed then { slot with basis_epoch := some postAdvEpoch } else slot)
              basis_already_advanced := basisAdv
              revoke_specs := commitInp.revoke_specs
            }
            let targetBid := match commitInp.stamp_mode with | .Captured => commitInp.captured_basis_id | .Next => resolvedBid
            let targetEp := match commitInp.stamp_mode with | .Captured => commitInp.captured_basis_epoch | .Next => rev.basis_epoch
            let gv2 := gvAdvance originState.basis_id originState.basis_epoch adv.basis_id adv.basis_epoch
              commitInp.renewed_facts adv.changed (gvAfterPreSync fenceInp rb m₁.genuinelyValid)
            let gv3 := gvRevoke resolvedBid postAdvEpoch rev.basis_epoch commitInp.revoke_specs rev.bumped_epoch gv2
            let gv4 := gvStamp commitInp.set_facts commitInp.stamp_mode targetBid targetEp resolvedBid rev.basis_epoch gv3
            let finalFacts := stampFactSlots {
              facts := rev.facts
              set_facts := commitInp.set_facts
              stamp_mode := commitInp.stamp_mode
              target_basis_id := targetBid
              target_basis_epoch := targetEp
              live_basis_id := resolvedBid
              live_basis_epoch := rev.basis_epoch
            }
            let nextLedger := appendLedger {
              ledger := working.ledger, commit_key := commitInp.commit_key,
              step_name := commitInp.step_name, max_entries := commitInp.max_ledger_entries
            }
            (0 ≤ rev.basis_epoch ∧
              0 ≤ satAdd working.revision oneInt ∧
              FactsInv gv4 resolvedBid rev.basis_epoch finalFacts ∧
              LedgerNoConflict nextLedger ∧
              (∀ w' ∈ m₁.workers,
                0 ≤ w'.captured_basis_epoch ∧
                w'.captured_basis_epoch ≤ rev.basis_epoch ∧
                (∀ irev, w'.in_flight_revision = some irev → irev ≤ satAdd working.revision oneInt))) ∧
            (∀ s₁ s₂ : BasisState, m₁.record = some s₁ →
              some ({ revision := satAdd working.revision oneInt
                      phase := match commitInp.next_phase with | none => working.phase | some np => np
                      basis_id := resolvedBid
                      basis_epoch := rev.basis_epoch
                      facts := finalFacts
                      ledger := nextLedger
                      open_obls := commitInp.acquire_obls ++
                        (consumeObls { open_obls := working.open_obls, consume_obls := commitInp.consume_obls }).remaining_obls } : BasisState) = some s₂ →
              s₁.basis_epoch ≤ s₂.basis_epoch ∧ s₁.revision ≤ s₂.revision) by
          cases hnb : commitInp.next_basis_id with
          | none =>
            simp only [Option.isSome_none]
            exact hBody working.basis_id false
          | some nb =>
            simp only [Option.isSome_some]
            exact hBody nb true
        intro resolvedBid hasNext
        dsimp only
        generalize hupdef : (hasNext &&
            preSync.basis_id == commitInp.captured_basis_id &&
            preSync.basis_epoch == commitInp.captured_basis_epoch &&
            (working.basis_id == resolvedBid || working.basis_id == preSync.basis_id)) = usePreSync
        generalize horig : (if usePreSync = true then preSync else working) = originState
        have hOrigin :
            cur.basis_epoch ≤ originState.basis_epoch ∧
            originState.basis_epoch ≤ cur.basis_epoch + 2 ∧
            FactsInv (gvAfterPreSync fenceInp rb m₁.genuinelyValid) originState.basis_id originState.basis_epoch originState.facts := by
          rw [← horig]
          cases usePreSync with
          | true => simp only [↓reduceIte]; exact ⟨hPsEp1, by omega, hPsFacts⟩
          | false => simp only [Bool.false_eq_true, ↓reduceIte]; exact ⟨by omega, hWkEp2, hWkFacts⟩
        rcases hOrigin with ⟨hO1, hO2, hOFacts⟩
        generalize hadv : advanceBasis {
          basis_id := originState.basis_id, basis_epoch := originState.basis_epoch,
          facts := originState.facts, next_basis_id := resolvedBid, renewed_facts := commitInp.renewed_facts
        } = adv
        have hAEp := advanceBasis_epoch_ge {
          basis_id := originState.basis_id, basis_epoch := originState.basis_epoch,
          facts := originState.facts, next_basis_id := resolvedBid, renewed_facts := commitInp.renewed_facts
        } (by dsimp only; omega) (by dsimp only; omega)
        rw [hadv] at hAEp
        dsimp only at hAEp
        have hA1 : originState.basis_epoch ≤ adv.basis_epoch := hAEp.1
        have hA2 : adv.basis_epoch ≤ originState.basis_epoch + 1 := hAEp.2.1
        have hA3 : adv.changed = true → adv.basis_epoch = originState.basis_epoch + 1 := hAEp.2.2.1
        -- Crucial fact: `adv.basis_epoch ≥ working.basis_epoch` ALWAYS holds when `fenceOut` wires `commitInp`!
        have hAdvGeWork : working.basis_epoch ≤ adv.basis_epoch := by
          cases hup : usePreSync with
          | false =>
            have hOrigWk : originState = working := by rw [← horig, hup]; rfl
            rw [hOrigWk] at hA1; exact hA1
          | true =>
            have hOrigPs : originState = preSync := by rw [← horig, hup]; rfl
            have hOr : working.basis_id = resolvedBid ∨ working.basis_id = preSync.basis_id := by
              rw [hup] at hupdef
              simp only [Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq] at hupdef
              exact hupdef.2
            by_cases hSame : working.basis_id = preSync.basis_id
            · have hEqEp := hWkSameId hSame
              rw [hOrigPs] at hA1; omega
            · rcases hOr with hWkRes | hContra
              · have hNeRes : resolvedBid ≠ preSync.basis_id := by rw [← hWkRes]; exact hSame
                have hCh : adv.changed = true := by
                  rw [← hadv]
                  unfold advanceBasis
                  rw [hOrigPs]
                  simp only [beq_false_of_ne hNeRes, Bool.false_eq_true, ↓reduceIte]
                have hAdvEq := hA3 hCh
                have hWkEq := hWkDiffId hSame
                rw [hOrigPs] at hAdvEq; omega
              · exact False.elim (hSame hContra)
        have hPostEq : (if adv.basis_epoch ≥ working.basis_epoch then adv.basis_epoch else working.basis_epoch) =
            adv.basis_epoch := by
          split <;> omega
        have hAdvBid : adv.basis_id = resolvedBid := by
          rw [← hadv]; unfold advanceBasis
          cases hEq : (resolvedBid == originState.basis_id) with
          | true => simp [beq_iff_eq.mp hEq]
          | false => simp
        have hAdvFacts := factsInv_advanceBasis {
          basis_id := originState.basis_id, basis_epoch := originState.basis_epoch,
          facts := originState.facts, next_basis_id := resolvedBid, renewed_facts := commitInp.renewed_facts
        } (gvAfterPreSync fenceInp rb m₁.genuinelyValid) (by dsimp only; omega) (by dsimp only; omega) hOFacts
        rw [hadv] at hAdvFacts
        dsimp only at hAdvFacts
        have hNormFacts : FactsInv
            (gvAdvance originState.basis_id originState.basis_epoch adv.basis_id adv.basis_epoch
              commitInp.renewed_facts adv.changed (gvAfterPreSync fenceInp rb m₁.genuinelyValid))
            resolvedBid adv.basis_epoch
            (adv.facts.map fun slot =>
              if slot.origin == .Renewed then { slot with basis_epoch := some adv.basis_epoch } else slot) := by
          intro slot hMem
          rw [List.mem_map] at hMem
          rcases hMem with ⟨orig, hOrigMem, rfl⟩
          rcases hAdvFacts orig hOrigMem with ⟨hEp, hBound⟩
          have hBound' : orig.bound_to_basis = true →
              (∃ fe, orig.basis_epoch = some fe ∧ fe ≤ adv.basis_epoch) ∧
              (isBoundSlotActive resolvedBid adv.basis_epoch orig = true →
                gvAdvance originState.basis_id originState.basis_epoch adv.basis_id adv.basis_epoch
                  commitInp.renewed_facts adv.changed (gvAfterPreSync fenceInp rb m₁.genuinelyValid)
                  resolvedBid adv.basis_epoch orig.name) := by
            intro hb
            refine ⟨(hBound hb).1, fun hAct => ?_⟩
            have h1 := (hBound hb).2 (by rw [hAdvBid]; exact hAct)
            have h2 : ∀ (P : String → Prop), P adv.basis_id → P resolvedBid := fun P hp => hAdvBid ▸ hp
            exact h2 (fun b => gvAdvance originState.basis_id originState.basis_epoch adv.basis_id adv.basis_epoch
              commitInp.renewed_facts adv.changed (gvAfterPreSync fenceInp rb m₁.genuinelyValid)
              b adv.basis_epoch orig.name) h1
          cases hRen : (orig.origin == .Renewed) with
          | false =>
            simp only [Bool.false_eq_true, ↓reduceIte]
            exact ⟨hEp, hBound'⟩
          | true =>
            have hOrigRenew : orig.basis_epoch = some adv.basis_epoch := by
              rw [← hadv] at hOrigMem ⊢
              unfold advanceBasis at hOrigMem ⊢
              cases hEq : (resolvedBid == originState.basis_id) with
              | true =>
                simp only [hEq, ↓reduceIte, List.mem_map] at hOrigMem
                rcases hOrigMem with ⟨_, _, hEqS⟩
                rw [← hEqS] at hRen; cases hRen
              | false =>
                simp only [hEq, Bool.false_eq_true, ↓reduceIte, List.mem_map] at hOrigMem ⊢
                rcases hOrigMem with ⟨s0, _, hEqS⟩
                cases hb0 : s0.bound_to_basis with
                | false =>
                  simp only [hb0, Bool.not_false, ↓reduceIte] at hEqS
                  rw [← hEqS] at hRen; cases hRen
                | true =>
                  simp only [hb0, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hEqS
                  cases hse0 : s0.basis_epoch <;> (
                    simp only [hse0] at hEqS
                    split at hEqS
                    · rw [← hEqS]
                    · rw [← hEqS] at hRen; cases hRen)
            have hId : ({ orig with basis_epoch := some adv.basis_epoch } : FactSlot) = orig := by
              cases orig; dsimp only at hOrigRenew ⊢; rw [hOrigRenew]
            simp only [↓reduceIte, hId]
            exact ⟨hEp, hBound'⟩
        simp only [hPostEq]
        generalize hrev : revokeFacts {
          basis_id := resolvedBid
          basis_epoch := adv.basis_epoch
          facts := adv.facts.map fun slot =>
            if slot.origin == .Renewed then { slot with basis_epoch := some adv.basis_epoch } else slot
          basis_already_advanced := adv.changed || commitInp.projected_basis_changed || commitInp.drifted
          revoke_specs := commitInp.revoke_specs
        } = rev
        have hRevEpGe := revokeFacts_epoch_ge {
          basis_id := resolvedBid
          basis_epoch := adv.basis_epoch
          facts := adv.facts.map fun slot =>
            if slot.origin == .Renewed then { slot with basis_epoch := some adv.basis_epoch } else slot
          basis_already_advanced := adv.changed || commitInp.projected_basis_changed || commitInp.drifted
          revoke_specs := commitInp.revoke_specs
        } (by dsimp only; omega) (by dsimp only; omega)
        rw [hrev] at hRevEpGe
        dsimp only at hRevEpGe
        have hRevFacts := factsInv_revokeFacts {
          basis_id := resolvedBid
          basis_epoch := adv.basis_epoch
          facts := adv.facts.map fun slot =>
            if slot.origin == .Renewed then { slot with basis_epoch := some adv.basis_epoch } else slot
          basis_already_advanced := adv.changed || commitInp.projected_basis_changed || commitInp.drifted
          revoke_specs := commitInp.revoke_specs
        } (gvAdvance originState.basis_id originState.basis_epoch adv.basis_id adv.basis_epoch
            commitInp.renewed_facts adv.changed (gvAfterPreSync fenceInp rb m₁.genuinelyValid))
          (by dsimp only; omega) (by dsimp only; omega) hNormFacts
        rw [hrev] at hRevFacts
        dsimp only at hRevFacts
        have hLedNext : LedgerNoConflict (appendLedger {
            ledger := working.ledger, commit_key := commitInp.commit_key,
            step_name := commitInp.step_name, max_entries := commitInp.max_ledger_entries }) := by
          apply ledgerNoConflict_appendLedger
          · rw [hWkLed]; exact hLed
          · exact hlk
        have hCommitRev : satAdd working.revision oneInt = working.revision + 1 :=
          satAdd_one_eq (by omega) (by omega)
        simp only [hCommitRev]
        have hStampFinal : FactsInv
            (gvStamp commitInp.set_facts commitInp.stamp_mode
              (match commitInp.stamp_mode with | .Captured => commitInp.captured_basis_id | .Next => resolvedBid)
              (match commitInp.stamp_mode with | .Captured => commitInp.captured_basis_epoch | .Next => rev.basis_epoch)
              resolvedBid rev.basis_epoch
              (gvRevoke resolvedBid adv.basis_epoch rev.basis_epoch commitInp.revoke_specs rev.bumped_epoch
                (gvAdvance originState.basis_id originState.basis_epoch adv.basis_id adv.basis_epoch
                  commitInp.renewed_facts adv.changed (gvAfterPreSync fenceInp rb m₁.genuinelyValid))))
            resolvedBid rev.basis_epoch
            (stampFactSlots {
              facts := rev.facts
              set_facts := commitInp.set_facts
              stamp_mode := commitInp.stamp_mode
              target_basis_id := match commitInp.stamp_mode with | .Captured => commitInp.captured_basis_id | .Next => resolvedBid
              target_basis_epoch := match commitInp.stamp_mode with | .Captured => commitInp.captured_basis_epoch | .Next => rev.basis_epoch
              live_basis_id := resolvedBid
              live_basis_epoch := rev.basis_epoch
            }) := by
          cases hsm : commitInp.stamp_mode with
          | Next =>
            exact factsInv_stampFactSlots {
              facts := rev.facts, set_facts := commitInp.set_facts, stamp_mode := .Next,
              target_basis_id := resolvedBid, target_basis_epoch := rev.basis_epoch,
              live_basis_id := resolvedBid, live_basis_epoch := rev.basis_epoch
            } _ (Int.le_refl _) hRevFacts
          | Captured =>
            exact factsInv_stampFactSlots {
              facts := rev.facts, set_facts := commitInp.set_facts, stamp_mode := .Captured,
              target_basis_id := commitInp.captured_basis_id, target_basis_epoch := commitInp.captured_basis_epoch,
              live_basis_id := resolvedBid, live_basis_epoch := rev.basis_epoch
            } _ (by dsimp only; rw [hWireCapEp]; omega) hRevFacts
        refine ⟨⟨by omega, by omega, hStampFinal, hLedNext, ?_⟩, fun s1 s2 h1 h2 => ?_⟩
        · intro w' hw'
          rcases hWorkers w' hw' with ⟨h1, h2, h3⟩
          exact ⟨h1, by omega, fun irev hir => by have := h3 irev hir; omega⟩
        · rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
          dsimp only; exact ⟨by omega, by omega⟩
  | abandon cur term hRec hRevHi =>
    unfold MachineInv at hInv
    rw [hRec] at hInv
    rcases hInv with ⟨hEpLo, hRevLo, hFacts, hLed, hWorkers⟩
    unfold evaluateAbandon
    dsimp only [MachineInv]
    rw [satAdd_one_eq hRevLo (by omega)]
    refine ⟨⟨hEpLo, by omega, hFacts, hLed, ?_⟩, fun s1 s2 h1 h2 => ?_⟩
    · intro w hw
      rcases hWorkers w hw with ⟨h1, h2, h3⟩
      exact ⟨h1, h2, fun irev hir => by have := h3 irev hir; omega⟩
    · rw [hRec] at h1; injection h1 with h1'; injection h2 with h2'; subst h1'; subst h2'
      dsimp only; exact ⟨Int.le_refl _, by omega⟩

/-- **Theorem 14a (Global Multi-Step Inductive Safety):**
    EVERY reachable state of the real multi-step `BasisKernel` state machine
    satisfies `MachineInv`: non-negative `(basis_epoch, revision)`, no future-epoch
    slots, every active bound fact is genuinely valid at `(basis_id, basis_epoch)`
    (no ABA resurrection and no delayed revocation clobber), every worker's captured
    epoch and lock revision are bounded by live `(basis_epoch, revision)`, and the
    idempotency ledger has zero cross-step key collisions. -/
theorem basisKernel_reachable_inv {m : MachineState}
    (hReach : BasisKernelReachable m) : MachineInv m := by
  induction hReach with
  | refl => rfl
  | step _ hStep ih => exact (basisKernelStep_preserves_inv_and_monotone ih hStep).1

/-- **Theorem 14b (Global Multi-Step Reachability Monotonicity):**
    Across ANY multi-step execution `m₀ →* mₙ` starting from an invariant state,
    `basis_epoch` and `revision` never regress. -/
theorem basisKernel_reachable_monotone {m₀ mₙ : MachineState}
    (hInv₀ : MachineInv m₀) (hReach : BasisKernelReachableFrom m₀ mₙ) :
    MachineInv mₙ ∧
    (∀ s₀ sₙ, m₀.record = some s₀ → mₙ.record = some sₙ →
      s₀.basis_epoch ≤ sₙ.basis_epoch ∧ s₀.revision ≤ sₙ.revision) := by
  induction hReach with
  | refl =>
    refine ⟨hInv₀, fun s0 sn h0 hn => ?_⟩
    rw [h0] at hn; injection hn with hEq; subst hEq
    exact ⟨Int.le_refl _, Int.le_refl _⟩
  | @step m₁ m₂ hPrev hStep ih =>
    rcases ih with ⟨hInv₁, hMon₁⟩
    rcases basisKernelStep_preserves_inv_and_monotone hInv₁ hStep with ⟨hInv₂, hStepMon⟩
    refine ⟨hInv₂, fun s0 s2 h0 h2 => ?_⟩
    cases h1 : m₁.record with
    | some s1 =>
      rcases hMon₁ s0 s1 h0 h1 with ⟨he1, hr1⟩
      rcases hStepMon s1 s2 h1 h2 with ⟨he2, hr2⟩
      exact ⟨Int.le_trans he1 he2, Int.le_trans hr1 hr2⟩
    | none =>
      -- A `some` record never transitions back to `none` in `BasisKernelStep`
      exfalso
      have hNeverNone : ∀ {a b}, BasisKernelReachableFrom a b → a.record.isSome = true → b.record.isSome = true := by
        intro a b hr
        induction hr with
        | refl => intro h; exact h
        | @step x y _ hs ihx =>
          intro ha
          have hx := ihx ha
          cases hs with
          | create _ _ _ _ _ => rfl
          | capture cur inp _ hex _ _ =>
            unfold evaluateCapture; rw [hex]; dsimp only
            cases (lookupLedger { ledger := cur.ledger, commit_key := inp.commit_key, step_name := inp.step_name }).status with
            | Replay => rfl
            | OpMismatch => rfl
            | Absent =>
              dsimp only
              generalize advanceBasis {
                basis_id := cur.basis_id, basis_epoch := cur.basis_epoch, facts := cur.facts,
                next_basis_id := inp.observed_basis_id.getD cur.basis_id, renewed_facts := []
              } = adv
              generalize (if adv.changed = true then
                { cur with revision := satAdd cur.revision oneInt, basis_id := adv.basis_id,
                           basis_epoch := adv.basis_epoch, facts := adv.facts } else cur) = synced
              by_cases h1 : (adv.changed && inp.drift_policy == .AbortOnDrift) = true
              · simp only [h1, ↓reduceIte]; rfl
              · simp only [h1, Bool.false_eq_true, ↓reduceIte]
                by_cases h2 : (!inp.allowed_phases.contains synced.phase) = true
                · simp only [h2, ↓reduceIte]; rfl
                · simp only [h2, Bool.false_eq_true, ↓reduceIte]
                  cases inp.required_facts.find? (fun r => !(activeFactNames {
                    basis_id := synced.basis_id, basis_epoch := synced.basis_epoch, facts := synced.facts
                  }).contains r) with
                  | some _ => rfl
                  | none =>
                    cases inp.in_flight_phase with
                    | none => rfl
                    | some ifp =>
                      by_cases h3 : (ifp != synced.phase) = true
                      · simp only [h3, ↓reduceIte]; rfl
                      · simp only [h3, Bool.false_eq_true, ↓reduceIte]; rfl
          | restore_in_flight cur _ inp _ _ hcur _ _ _ _ _ =>
            unfold evaluateRestoreInFlight; rw [hcur]; dsimp only
            cases inp.in_flight_phase with
            | none => rfl
            | some ifp =>
              cases inp.in_flight_revision with
              | none => rfl
              | some irev =>
                by_cases h1 : (cur.phase == ifp && cur.revision == irev) = true
                · simp only [h1, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
                  cases inp.pre_in_flight_phase <;> rfl
                · simp only [h1, Bool.not_false, ↓reduceIte]; rfl
          | fence_abort cur _ fenceInp _ _ hex _ _ _ _ _ _ _ =>
            unfold evaluateFenceApply; rw [hex]; dsimp only
            cases (lookupLedger { ledger := cur.ledger, commit_key := fenceInp.commit_key, step_name := fenceInp.step_name }).status with
            | Replay => rfl
            | OpMismatch => rfl
            | Absent =>
              dsimp only
              generalize fenceRollbackBase fenceInp cur = rb
              by_cases h1 : (fenceInp.drift_policy == .AbortOnDrift &&
                  (rb.basis_id != fenceInp.captured_basis_id || rb.basis_epoch != fenceInp.captured_basis_epoch)) = true
              · simp only [h1, ↓reduceIte]; rfl
              · simp only [h1, Bool.false_eq_true, ↓reduceIte]
                generalize fencePreSync fenceInp rb = ps
                generalize advanceBasis {
                  basis_id := ps.basis_id, basis_epoch := ps.basis_epoch, facts := ps.facts,
                  next_basis_id := fenceInp.observed_basis_id.getD ps.basis_id, renewed_facts := []
                } = syncAdv
                generalize (if syncAdv.changed = true then
                  { ps with revision := satAdd ps.revision oneInt, basis_id := syncAdv.basis_id,
                            basis_epoch := syncAdv.basis_epoch, facts := syncAdv.facts } else ps) = working
                generalize (if (!fenceInp.projected_basis_id.isSome) = true then working
                  else if (!syncAdv.changed) = true then rb
                  else
                    let liveAdv := advanceBasis {
                      basis_id := rb.basis_id, basis_epoch := rb.basis_epoch, facts := rb.facts,
                      next_basis_id := working.basis_id, renewed_facts := []
                    }
                    { rb with revision := satAdd rb.revision oneInt, basis_id := liveAdv.basis_id,
                              basis_epoch := liveAdv.basis_epoch, facts := liveAdv.facts }) = abortState
                by_cases hc1 : (fenceInp.drift_policy == .AbortOnDrift &&
                    ((syncAdv.changed ||
                        working.basis_id != (if fenceInp.projected_basis_id.isSome = true then ps.basis_id else fenceInp.captured_basis_id)) ||
                      working.basis_epoch != (if fenceInp.projected_basis_id.isSome = true then ps.basis_epoch else fenceInp.captured_basis_epoch))) = true
                · simp only [hc1, ↓reduceIte]; rfl
                · simp only [hc1, Bool.false_eq_true, ↓reduceIte]
                  by_cases hc2 : (!fenceInp.allowed_phases.contains working.phase) = true
                  · simp only [hc2, ↓reduceIte]; rfl
                  · simp only [hc2, Bool.false_eq_true, ↓reduceIte]
                    cases fenceInp.required_facts.find? (fun r => !(activeFactNames {
                      basis_id := working.basis_id, basis_epoch := working.basis_epoch, facts := working.facts
                    }).contains r) <;> rfl
          | fence_commit _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ => rfl
          | abandon _ _ _ _ => rfl
      have hSome := hNeverNone hPrev (by simp [h0])
      simp [h1] at hSome

/-- **Theorem 14c (Global Multi-Step Proof & Fence Soundness):**
    In ANY reachable state `m` with `m.record = some cur`, whenever `evaluateFenceApply`
    returns `ReadyToApply` with `working_state = some ws` (without speculative projection,
    with `cur.basis_epoch + 3 < maxInt53` and `cur.revision + 3 < maxInt53`), EVERY
    bound fact slot matching a required fact `req ∈ fenceInp.required_facts` that is
    active on `ws` is **genuinely valid** under `m.genuinelyValid` at `(ws.basis_id, ws.basis_epoch)`. -/
theorem basisKernel_reachable_fence_sound
    {m : MachineState} {cur ws : BasisState} (fenceInp : FenceApplyInput)
    (hReach : BasisKernelReachable m)
    (hRec : m.record = some cur)
    (hEx : fenceInp.existing = some cur)
    (hNoProj : fenceInp.projected_basis_id = none)
    (hEpHi : cur.basis_epoch + 3 < maxInt53)
    (hRevHi : cur.revision + 3 < maxInt53)
    (hReady : (evaluateFenceApply fenceInp).kind = .ReadyToApply)
    (hWs : (evaluateFenceApply fenceInp).working_state = some ws) :
    ∀ req ∈ fenceInp.required_facts,
      (activeFactNames { basis_id := ws.basis_id, basis_epoch := ws.basis_epoch, facts := ws.facts }).contains req = true ∧
      (∀ slot ∈ ws.facts, slot.name = req → slot.bound_to_basis = true →
        isBoundSlotActive ws.basis_id ws.basis_epoch slot = true →
        m.genuinelyValid ws.basis_id ws.basis_epoch req) := by
  have hInv := basisKernel_reachable_inv hReach
  unfold MachineInv at hInv
  rw [hRec] at hInv
  rcases hInv with ⟨hEpLo, hRevLo, hFacts, _, _⟩
  have hLive := (basisKernel_live_fence_sound fenceInp ws hReady hWs).2.1
  -- Show `FactsInv m.genuinelyValid ws.basis_id ws.basis_epoch ws.facts`
  have hWsFacts : FactsInv m.genuinelyValid ws.basis_id ws.basis_epoch ws.facts := by
    unfold evaluateFenceApply at hReady hWs
    rw [hEx] at hReady hWs
    dsimp only at hReady hWs
    generalize hrb : fenceRollbackBase fenceInp cur = rb at hReady hWs
    have hRbProps := fenceRollbackBase_props fenceInp cur hRevLo (by omega)
    rw [hrb] at hRbProps
    rcases hRbProps with ⟨hRbBid, hRbEp, hRbFacts, _, _, _⟩
    cases hlk : (lookupLedger { ledger := cur.ledger, commit_key := fenceInp.commit_key, step_name := fenceInp.step_name }).status with
    | Replay => simp [hlk] at hReady
    | OpMismatch => simp [hlk] at hReady
    | Absent =>
      simp only [hlk] at hReady hWs
      by_cases hEarly : (fenceInp.drift_policy == .AbortOnDrift &&
          (rb.basis_id != fenceInp.captured_basis_id || rb.basis_epoch != fenceInp.captured_basis_epoch)) = true
      · simp [hEarly] at hReady
      · simp only [hEarly, Bool.false_eq_true, ↓reduceIte, fencePreSync, hNoProj, Option.isSome_none] at hReady hWs
        generalize hsync : advanceBasis {
          basis_id := rb.basis_id, basis_epoch := rb.basis_epoch, facts := rb.facts,
          next_basis_id := fenceInp.observed_basis_id.getD rb.basis_id, renewed_facts := []
        } = syncAdv at hReady hWs
        have hAdvFacts := factsInv_advanceBasis_no_renew {
          basis_id := rb.basis_id, basis_epoch := rb.basis_epoch, facts := rb.facts,
          next_basis_id := fenceInp.observed_basis_id.getD rb.basis_id, renewed_facts := []
        } m.genuinelyValid rfl (by dsimp only; rw [hRbEp]; omega) (by dsimp only; rw [hRbEp]; omega)
          (by dsimp only; rw [hRbBid, hRbEp, hRbFacts]; exact hFacts)
        rw [hsync] at hAdvFacts
        rcases fenceApply_ready_elim _ _ _ _ _ _ _ (by intro h; cases h) (by intro h; cases h) (fun _ h => by cases h) hReady
          with ⟨hPostF, hPhF, hMissN⟩
        simp only [hPostF, hPhF, hMissN, Bool.false_eq_true, ↓reduceIte] at hWs
        injection hWs with hEq
        subst hEq
        cases hsc : syncAdv.changed with
        | false => simp only [Bool.false_eq_true, ↓reduceIte, hRbBid, hRbEp, hRbFacts]; exact hFacts
        | true => simp only [↓reduceIte]; exact hAdvFacts
  intro req hReqMem
  refine ⟨hLive req hReqMem, ?_⟩
  intro slot hSlotMem hName hBound hAct
  rw [← hName]
  exact ((hWsFacts slot hSlotMem).2 hBound).2 hAct

/-- **Theorem 14d (Global Multi-Step Abandonment Permanently Fences All Prior Workers):**
    When `BasisKernelStep.abandon` transitions a reachable state `m₁` to `m₂`, then in
    EVERY subsequent reachable state `m₃` (`m₂ →* m₃`) with `m₃.record = some s₃`,
    NO worker `w ∈ m₁.workers` captured before abandonment can EVER restore an
    `in_flight_phase` (`(evaluateRestoreInFlight ...).restored = false`). -/
theorem basisKernel_reachable_abandon_permanently_fences_prior_workers
    {m₁ m₂ m₃ : MachineState} {cur s₃ : BasisState} {term : String}
    (hReach₁ : BasisKernelReachable m₁)
    (hRec₁ : m₁.record = some cur)
    (hRevHi : cur.revision + 1 < maxInt53)
    (hStepAb : m₂ = {
      record := (evaluateAbandon { current := some cur, terminal_phase := term }).next_state
      workers := m₁.workers
      genuinelyValid := m₁.genuinelyValid
    })
    (hReach₃ : BasisKernelReachableFrom m₂ m₃)
    (hRec₃ : m₃.record = some s₃)
    (w : InFlightWorker) (hW : w ∈ m₁.workers)
    (obsBid : Option String) :
    (evaluateRestoreInFlight {
      current := some s₃
      in_flight_phase := w.in_flight_phase
      pre_in_flight_phase := w.pre_in_flight_phase
      in_flight_revision := w.in_flight_revision
      observed_basis_id := obsBid
    }).restored = false := by
  have hInv₁ := basisKernel_reachable_inv hReach₁
  have hAbStep : BasisKernelStep m₁ m₂ := by
    rw [hStepAb]
    exact BasisKernelStep.abandon m₁ cur term hRec₁ hRevHi
  have hInv₂ := (basisKernelStep_preserves_inv_and_monotone hInv₁ hAbStep).1
  have hMon₃ := (basisKernel_reachable_monotone hInv₂ hReach₃).2
  unfold MachineInv at hInv₁
  rw [hRec₁] at hInv₁
  rcases hInv₁ with ⟨_, hRevLo, _, _, hWorkers⟩
  rcases hWorkers w hW with ⟨_, _, hWRev⟩
  have hAbRec : m₂.record = some { cur with revision := cur.revision + 1, phase := term, open_obls := [] } := by
    rw [hStepAb]
    simp [evaluateAbandon, satAdd_one_eq hRevLo (by omega)]
  have hS3Rev : cur.revision + 1 ≤ s₃.revision := (hMon₃ _ s₃ hAbRec hRec₃).2
  unfold evaluateRestoreInFlight
  dsimp only
  cases hIfp : w.in_flight_phase with
  | none => simp
  | some ifp =>
    cases hIrev : w.in_flight_revision with
    | none => simp
    | some irev =>
      have hLt : irev < s₃.revision := by have := hWRev irev hIrev; omega
      have hNe : (s₃.revision == irev) = false := beq_false_of_ne (by omega)
      simp [hNe]

/-! ## 5. Kernel Axiom Hygiene Audit (`BasisKernel` Module + 13 Universal IR Proofs + 10 Single-Step + 4 Multi-Step Theorems) -/

run_meta do
  let allowed : List Lean.Name := [``propext, ``Classical.choice, ``Quot.sound]
  let theorems : Array Lean.Name := #[
    -- Static KernelIR module validity
    ``TypedEndpoints.Kernels.BasisKernelIR.basisModule_valid,
    -- Universal IR-to-spec equivalence (all 13 exported functions)
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_active_fact_names,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_lookup_ledger,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_append_ledger,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_advance_basis,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_revoke_facts,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_stamp_fact_slots,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_plan_renewal_candidates,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_evaluate_create,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_evaluate_capture,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_evaluate_restore_in_flight,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_evaluate_fence_apply,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_evaluate_commit_apply,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_evaluate_abandon,
    -- BasisEngineFixed + ContractCore.Protocol refinement & hardening (Theorems 13a–13j)
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_advance_basis_monotonic_and_no_aba,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_refines_basisEngineFixed_nat_epoch,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_revoke_bound_bumps_epoch_and_blocks_captured_stamp,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_live_fence_sound,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_refines_contractCore_ledger,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_refines_contractCore_abandon,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_inFlightRevision_no_clobber,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_speculative_abort_isolation,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_singleUse_cannot_spend_twice,
    ``TypedEndpoints.Kernels.BasisKernelProofs.eval_fence_then_commit_revoke_bumps_epoch,
    -- Multi-step inductive reachability & global safety (Theorems 14a–14d)
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_reachable_inv,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_reachable_monotone,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_reachable_fence_sound,
    ``TypedEndpoints.Kernels.BasisKernelProofs.basisKernel_reachable_abandon_permanently_fences_prior_workers
  ]
  let env ← Lean.getEnv
  for name in theorems do
    unless env.contains name do
      throwError "missing BasisKernel headline theorem in axiom audit: {name}"
    let axioms ← Lean.collectAxioms name
    for ax in axioms do
      unless allowed.contains ax do
        throwError "NON-STANDARD AXIOM in {name}: {ax}"
  Lean.logInfo m!"BasisKernel axiom audit PASSED across all {theorems.size} theorems (basisModule_valid + 13 universal IR equivalence + Theorems 13a–13j + 14a–14d; propext / Classical.choice / Quot.sound only)."

end TypedEndpoints.Kernels.BasisKernelProofs
