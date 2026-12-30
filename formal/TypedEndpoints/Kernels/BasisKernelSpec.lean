import TypedEndpoints.KernelIR.Syntax
import TypedEndpoints.KernelIR.EvalLemmas

/-! # Kernels.BasisKernelSpec — Clean Native Lean 4 Specification for `ServerProtocol`

Pure, total, idiomatic Lean 4 specification of the basis-fenced concurrent
server protocol kernel (`src/protocol/server.ts`). Every integer operation uses
saturating `Int53` arithmetic (`satAdd`, `clampInt53`) matching `KernelIR` so
that `BasisKernelProofs.lean` proves:
1. Universal bit-exact IR equivalence against `BasisKernelIR.basisModule`, AND
2. Refinement against `BasisEngineFixed` (instantiated with `epoch := Nat`,
   `init_epoch := 0`) and `ContractCore.Protocol`.
-/

namespace TypedEndpoints.Kernels.BasisKernelSpec

open TypedEndpoints.KernelIR

def initialRevision : Int := 1
def initialEpoch : Int := 1
def zeroInt : Int := 0
def oneInt : Int := 1

inductive StampMode where
  | Captured
  | Next
  deriving DecidableEq, Repr, BEq, Inhabited

inductive FactOrigin where
  | KeepExisting
  | Renewed
  | SetCaptured
  | SetNext
  deriving DecidableEq, Repr, BEq, Inhabited

inductive DriftPolicy where
  | AllowDrift
  | AbortOnDrift
  deriving DecidableEq, Repr, BEq, Inhabited

inductive RenewalOrigin where
  | PreSync
  | Working
  deriving DecidableEq, Repr, BEq, Inhabited

inductive LedgerLookupStatus where
  | Absent
  | Replay
  | OpMismatch
  deriving DecidableEq, Repr, BEq, Inhabited

inductive CreateDecisionKind where
  | CommitCreate
  | ReplayLedger
  | ConflictExists
  | ConflictIdempotencyMismatch
  | ConflictMintedBasisMismatch
  | Refused
  deriving DecidableEq, Repr, BEq, Inhabited

inductive CaptureDecisionKind where
  | Proceed
  | ReplayLedger
  | MissingEntity
  | ConflictIdempotencyMismatch
  | ConflictBasisChanged
  | ConflictInvalidPhase
  | MissingFact
  deriving DecidableEq, Repr, BEq, Inhabited

inductive FenceDecisionKind where
  | ReadyToApply
  | ReplayAndCompensate
  | MissingEntity
  | ConflictIdempotencyMismatch
  | ConflictBasisChanged
  | ConflictInvalidPhase
  | MissingFact
  deriving DecidableEq, Repr, BEq, Inhabited

inductive CommitDecisionKind where
  | Committed
  | ReplayAndCompensate
  | ConflictIdempotencyMismatch
  | MissingObligation
  deriving DecidableEq, Repr, BEq, Inhabited

structure FactSlot where
  name : String
  bound_to_basis : Bool
  basis_id : String
  basis_epoch : Option Int
  origin : FactOrigin
  deriving DecidableEq, Repr, BEq, Inhabited

structure FactSpecInput where
  name : String
  bound_to_basis : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure LedgerEntry where
  commit_key : String
  step_name : String
  deriving DecidableEq, Repr, BEq, Inhabited

structure BasisState where
  revision : Int
  phase : String
  basis_id : String
  basis_epoch : Int
  facts : List FactSlot
  ledger : List LedgerEntry
  open_obls : List String
  deriving DecidableEq, Repr, BEq, Inhabited

structure ActiveFactsInput where
  basis_id : String
  basis_epoch : Int
  facts : List FactSlot
  deriving DecidableEq, Repr, BEq, Inhabited

structure LookupLedgerInput where
  ledger : List LedgerEntry
  commit_key : Option String
  step_name : String
  deriving DecidableEq, Repr, BEq, Inhabited

structure LookupLedgerOutput where
  status : LedgerLookupStatus
  matched_step : Option String
  deriving DecidableEq, Repr, BEq, Inhabited

structure AppendLedgerInput where
  ledger : List LedgerEntry
  commit_key : Option String
  step_name : String
  max_entries : Option Int
  deriving DecidableEq, Repr, BEq, Inhabited

structure AdvanceBasisInput where
  basis_id : String
  basis_epoch : Int
  facts : List FactSlot
  next_basis_id : String
  renewed_facts : List String
  deriving DecidableEq, Repr, BEq, Inhabited

structure AdvanceBasisOutput where
  basis_id : String
  basis_epoch : Int
  facts : List FactSlot
  changed : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure RevokeFactsInput where
  basis_id : String
  basis_epoch : Int
  facts : List FactSlot
  basis_already_advanced : Bool
  revoke_specs : List FactSpecInput
  deriving DecidableEq, Repr, BEq, Inhabited

structure RevokeFactsOutput where
  basis_epoch : Int
  facts : List FactSlot
  bumped_epoch : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure StampFactsInput where
  facts : List FactSlot
  set_facts : List FactSpecInput
  stamp_mode : StampMode
  target_basis_id : String
  target_basis_epoch : Int
  live_basis_id : String
  live_basis_epoch : Int
  deriving DecidableEq, Repr, BEq, Inhabited

structure PlanRenewalInput where
  pre_sync_basis_id : String
  pre_sync_basis_epoch : Int
  pre_sync_facts : List FactSlot
  working_basis_id : String
  working_basis_epoch : Int
  working_facts : List FactSlot
  captured_basis_id : String
  captured_basis_epoch : Int
  has_next_basis : Bool
  next_basis_id : String
  allow_fact_renewal : List String
  deriving DecidableEq, Repr, BEq, Inhabited

structure PlanRenewalOutput where
  origin : RenewalOrigin
  eligible_facts : List String
  deriving DecidableEq, Repr, BEq, Inhabited

structure CreateEvalInput where
  existing : Option BasisState
  step_name : String
  commit_key : Option String
  max_ledger_entries : Option Int
  when_refusal : Option String
  created_phase : String
  created_basis_id : String
  minted_basis_id : Option String
  initial_facts : List FactSpecInput
  initial_open_obls : List String
  deriving DecidableEq, Repr, BEq, Inhabited

structure CreateEvalOutput where
  kind : CreateDecisionKind
  next_state : Option BasisState
  matched_step : Option String
  deriving DecidableEq, Repr, BEq, Inhabited

structure CaptureEvalInput where
  existing : Option BasisState
  step_name : String
  commit_key : Option String
  observed_basis_id : Option String
  drift_policy : DriftPolicy
  allowed_phases : List String
  required_facts : List String
  in_flight_phase : Option String
  deriving DecidableEq, Repr, BEq, Inhabited

structure CaptureEvalOutput where
  kind : CaptureDecisionKind
  persisted_state : Option BasisState
  captured_state : Option BasisState
  entered_in_flight : Bool
  pre_in_flight_phase : Option String
  in_flight_revision : Option Int
  missing_fact : Option String
  missing_fact_stale_basis : Option String
  matched_step : Option String
  drifted : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure RestoreInFlightInput where
  current : Option BasisState
  in_flight_phase : Option String
  pre_in_flight_phase : Option String
  in_flight_revision : Option Int
  observed_basis_id : Option String
  deriving DecidableEq, Repr, BEq, Inhabited

structure RestoreInFlightOutput where
  next_state : Option BasisState
  restored : Bool
  drifted : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure FenceApplyInput where
  existing : Option BasisState
  step_name : String
  commit_key : Option String
  captured_basis_id : String
  captured_basis_epoch : Int
  in_flight_phase : Option String
  pre_in_flight_phase : Option String
  in_flight_revision : Option Int
  drift_policy : DriftPolicy
  allowed_phases : List String
  required_facts : List String
  projected_basis_id : Option String
  projected_renewed_facts : List String
  projected_set_facts : List FactSpecInput
  observed_basis_id : Option String
  deriving DecidableEq, Repr, BEq, Inhabited

structure FenceApplyOutput where
  kind : FenceDecisionKind
  working_state : Option BasisState
  pre_sync_state : Option BasisState
  abort_state : Option BasisState
  drifted : Bool
  did_speculative_projection : Bool
  projected_basis_changed : Bool
  missing_fact : Option String
  missing_fact_stale_basis : Option String
  matched_step : Option String
  deriving DecidableEq, Repr, BEq, Inhabited

structure CommitApplyInput where
  pre_sync_state : BasisState
  working_state : BasisState
  captured_basis_id : String
  captured_basis_epoch : Int
  projected_basis_changed : Bool
  drifted : Bool
  step_name : String
  commit_key : Option String
  max_ledger_entries : Option Int
  next_phase : Option String
  next_basis_id : Option String
  renewed_facts : List String
  revoke_specs : List FactSpecInput
  set_facts : List FactSpecInput
  stamp_mode : StampMode
  consume_obls : List String
  acquire_obls : List String
  deriving DecidableEq, Repr, BEq, Inhabited

structure CommitApplyOutput where
  kind : CommitDecisionKind
  committed_state : BasisState
  renewal_origin : RenewalOrigin
  matched_step : Option String
  missing_obl : Option String
  deriving DecidableEq, Repr, BEq, Inhabited

structure ConsumeOblsInput where
  open_obls : List String
  consume_obls : List String
  deriving DecidableEq, Repr, BEq, Inhabited

structure ConsumeOblsOutput where
  remaining_obls : List String
  missing_obl : Option String
  deriving DecidableEq, Repr, BEq, Inhabited

structure AbandonEvalInput where
  current : Option BasisState
  terminal_phase : String
  deriving DecidableEq, Repr, BEq, Inhabited

structure AbandonEvalOutput where
  next_state : Option BasisState
  discharged_obls : List String
  abandoned : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

/-! ### Pure Kernel Functions -/

def isSlotActive (basisId : String) (basisEpoch : Int) (slot : FactSlot) : Bool :=
  !slot.bound_to_basis ||
    (slot.basis_id == basisId &&
      match slot.basis_epoch with
      | none => true
      | some fe => fe == basisEpoch)

def isBoundSlotActive (basisId : String) (basisEpoch : Int) (slot : FactSlot) : Bool :=
  slot.bound_to_basis &&
    slot.basis_id == basisId &&
    match slot.basis_epoch with
    | none => true
    | some fe => fe == basisEpoch

def activeFactNames (inp : ActiveFactsInput) : List String :=
  (inp.facts.filter (isSlotActive inp.basis_id inp.basis_epoch)).map (·.name)

def lookupLedger (inp : LookupLedgerInput) : LookupLedgerOutput :=
  match inp.commit_key with
  | none => { status := .Absent, matched_step := none }
  | some key =>
    match inp.ledger.find? (fun e => e.commit_key == key) with
    | none => { status := .Absent, matched_step := none }
    | some entry =>
      if entry.step_name == inp.step_name then
        { status := .Replay, matched_step := some entry.step_name }
      else
        { status := .OpMismatch, matched_step := some entry.step_name }

def appendLedger (inp : AppendLedgerInput) : List LedgerEntry :=
  match inp.commit_key with
  | none => inp.ledger
  | some key =>
    let updated : List LedgerEntry := { commit_key := key, step_name := inp.step_name } :: inp.ledger
    match inp.max_entries with
    | none => updated
    | some limit =>
      if limit ≤ zeroInt then []
      else
        updated.foldl
          (fun acc item =>
            if clampInt53 (Int.ofNat acc.length) < limit then acc ++ [item] else acc)
          []

def advanceBasis (inp : AdvanceBasisInput) : AdvanceBasisOutput :=
  if inp.next_basis_id == inp.basis_id then
    let kept := inp.facts.map fun slot =>
      { slot with origin := .KeepExisting }
    {
      basis_id := inp.basis_id
      basis_epoch := inp.basis_epoch
      facts := kept
      changed := false
    }
  else
    let nextEpoch := satAdd inp.basis_epoch oneInt
    let updated := inp.facts.map fun slot =>
      if !slot.bound_to_basis then
        { slot with origin := .KeepExisting }
      else if slot.basis_id == inp.basis_id &&
          (match slot.basis_epoch with
          | none => true
          | some fe => fe == inp.basis_epoch) &&
          inp.renewed_facts.contains slot.name then
        {
          name := slot.name
          bound_to_basis := true
          basis_id := inp.next_basis_id
          basis_epoch := some nextEpoch
          origin := .Renewed
        }
      else
        let fencedEpoch : Int :=
          match slot.basis_epoch with
          | none => inp.basis_epoch
          | some fe => if fe ≤ inp.basis_epoch then fe else inp.basis_epoch
        {
          name := slot.name
          bound_to_basis := true
          basis_id := slot.basis_id
          basis_epoch := some fencedEpoch
          origin := .KeepExisting
        }
    {
      basis_id := inp.next_basis_id
      basis_epoch := nextEpoch
      facts := updated
      changed := true
    }

def revokeFacts (inp : RevokeFactsInput) : RevokeFactsOutput :=
  if clampInt53 (Int.ofNat inp.revoke_specs.length) == zeroInt then
    { basis_epoch := inp.basis_epoch, facts := inp.facts, bumped_epoch := false }
  else
    let revokeNames := inp.revoke_specs.map (·.name)
    let filtered := inp.facts.filter (fun slot => !revokeNames.contains slot.name)
    let revokedBound := inp.revoke_specs.any (·.bound_to_basis)
    if !revokedBound || inp.basis_already_advanced then
      { basis_epoch := inp.basis_epoch, facts := filtered, bumped_epoch := false }
    else
      let nextEpoch := satAdd inp.basis_epoch oneInt
      let migrated := filtered.map fun slot =>
        if isBoundSlotActive inp.basis_id inp.basis_epoch slot then
          { slot with basis_epoch := some nextEpoch }
        else
          slot
      { basis_epoch := nextEpoch, facts := migrated, bumped_epoch := true }

def stampFactSlots (inp : StampFactsInput) : List FactSlot :=
  let targetOrigin : FactOrigin :=
    match inp.stamp_mode with
    | .Captured => .SetCaptured
    | .Next => .SetNext
  let staleCaptured : Bool :=
    (inp.stamp_mode == .Captured) &&
      (inp.target_basis_id != inp.live_basis_id || inp.target_basis_epoch != inp.live_basis_epoch)
  inp.set_facts.foldl
    (fun acc spec =>
      if spec.bound_to_basis && staleCaptured then
        acc
      else
        let pruned := acc.filter (fun slot => slot.name != spec.name)
        pruned ++ [{
          name := spec.name
          bound_to_basis := spec.bound_to_basis
          basis_id := inp.target_basis_id
          basis_epoch := some inp.target_basis_epoch
          origin := targetOrigin
        }])
    inp.facts

def planRenewalCandidates (inp : PlanRenewalInput) : PlanRenewalOutput :=
  let usePreSync : Bool :=
    inp.has_next_basis &&
      inp.pre_sync_basis_id == inp.captured_basis_id &&
      inp.pre_sync_basis_epoch == inp.captured_basis_epoch &&
      (inp.working_basis_id == inp.next_basis_id || inp.working_basis_id == inp.pre_sync_basis_id)
  let origin : RenewalOrigin := if usePreSync then .PreSync else .Working
  let originBasisId := if usePreSync then inp.pre_sync_basis_id else inp.working_basis_id
  let originBasisEpoch := if usePreSync then inp.pre_sync_basis_epoch else inp.working_basis_epoch
  let originFacts := if usePreSync then inp.pre_sync_facts else inp.working_facts
  if inp.next_basis_id == originBasisId then
    { origin := origin, eligible_facts := [] }
  else
    let eligible :=
      (originFacts.filter fun slot =>
        isBoundSlotActive originBasisId originBasisEpoch slot &&
          inp.allow_fact_renewal.contains slot.name).map (·.name)
    { origin := origin, eligible_facts := eligible }

def evaluateCreate (inp : CreateEvalInput) : CreateEvalOutput :=
  match inp.existing with
  | some cur =>
    let lk := lookupLedger {
      ledger := cur.ledger
      commit_key := inp.commit_key
      step_name := inp.step_name
    }
    match lk.status with
    | .Replay => { kind := .ReplayLedger, next_state := some cur, matched_step := lk.matched_step }
    | .OpMismatch => {
        kind := .ConflictIdempotencyMismatch
        next_state := some cur
        matched_step := lk.matched_step
      }
    | .Absent => { kind := .ConflictExists, next_state := some cur, matched_step := none }
  | none =>
    match inp.when_refusal with
    | some _ => { kind := .Refused, next_state := none, matched_step := none }
    | none =>
      let mintedMismatch : Bool :=
        match inp.minted_basis_id with
        | none => false
        | some mid => mid != inp.created_basis_id
      if mintedMismatch then
        { kind := .ConflictMintedBasisMismatch, next_state := none, matched_step := none }
      else
        let initialFactSlots := inp.initial_facts.map fun spec =>
          {
            name := spec.name
            bound_to_basis := spec.bound_to_basis
            basis_id := inp.created_basis_id
            basis_epoch := some initialEpoch
            origin := .SetNext
          }
        let nextLedger := appendLedger {
          ledger := []
          commit_key := inp.commit_key
          step_name := inp.step_name
          max_entries := inp.max_ledger_entries
        }
        let createdState : BasisState := {
          revision := initialRevision
          phase := inp.created_phase
          basis_id := inp.created_basis_id
          basis_epoch := initialEpoch
          facts := initialFactSlots
          ledger := nextLedger
          open_obls := inp.initial_open_obls
        }
        { kind := .CommitCreate, next_state := some createdState, matched_step := none }

def evaluateCapture (inp : CaptureEvalInput) : CaptureEvalOutput :=
  match inp.existing with
  | none => {
      kind := .MissingEntity
      persisted_state := none
      captured_state := none
      entered_in_flight := false
      pre_in_flight_phase := none
      in_flight_revision := none
      missing_fact := none
      missing_fact_stale_basis := none
      matched_step := none
      drifted := false
    }
  | some cur =>
    let lk := lookupLedger {
      ledger := cur.ledger
      commit_key := inp.commit_key
      step_name := inp.step_name
    }
    match lk.status with
    | .Replay => {
        kind := .ReplayLedger
        persisted_state := some cur
        captured_state := some cur
        entered_in_flight := false
        pre_in_flight_phase := none
        in_flight_revision := none
        missing_fact := none
        missing_fact_stale_basis := none
        matched_step := lk.matched_step
        drifted := false
      }
    | .OpMismatch => {
        kind := .ConflictIdempotencyMismatch
        persisted_state := some cur
        captured_state := some cur
        entered_in_flight := false
        pre_in_flight_phase := none
        in_flight_revision := none
        missing_fact := none
        missing_fact_stale_basis := none
        matched_step := lk.matched_step
        drifted := false
      }
    | .Absent =>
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
            facts := adv.facts
          }
        else
          cur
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
        let activeNames := activeFactNames {
          basis_id := synced.basis_id
          basis_epoch := synced.basis_epoch
          facts := synced.facts
        }
        match inp.required_facts.find? (fun r => !activeNames.contains r) with
        | some missing =>
          let staleBasis :=
            (synced.facts.find? (fun slot => slot.name == missing)).map (·.basis_id)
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

def evaluateRestoreInFlight (inp : RestoreInFlightInput) : RestoreInFlightOutput :=
  match inp.current with
  | none => { next_state := none, restored := false, drifted := false }
  | some cur =>
    let ownsLock : Bool :=
      match inp.in_flight_phase with
      | none => false
      | some ifp =>
        match inp.in_flight_revision with
        | none => false
        | some irev => cur.phase == ifp && cur.revision == irev
    if !ownsLock then
      { next_state := some cur, restored := false, drifted := false }
    else
      match inp.pre_in_flight_phase with
      | none => { next_state := some cur, restored := false, drifted := false }
      | some prePhase =>
        let obsBid := inp.observed_basis_id.getD cur.basis_id
        let adv := advanceBasis {
          basis_id := cur.basis_id
          basis_epoch := cur.basis_epoch
          facts := cur.facts
          next_basis_id := obsBid
          renewed_facts := []
        }
        let synced : BasisState :=
          if adv.changed then
            { cur with
              revision := satAdd cur.revision oneInt
              basis_id := adv.basis_id
              basis_epoch := adv.basis_epoch
              facts := adv.facts
            }
          else
            cur
        let restoredState : BasisState := {
          synced with
          revision := satAdd synced.revision oneInt
          phase := prePhase
        }
        { next_state := some restoredState, restored := true, drifted := adv.changed }

def fenceRollbackBase (inp : FenceApplyInput) (cur : BasisState) : BasisState :=
  let ownsLock : Bool :=
    match inp.in_flight_phase with
    | none => false
    | some ifp =>
      match inp.in_flight_revision with
      | none => false
      | some irev => cur.phase == ifp && cur.revision == irev
  if ownsLock then
    match inp.pre_in_flight_phase with
    | none => cur
    | some prePhase => { cur with revision := satAdd cur.revision oneInt, phase := prePhase }
  else
    cur

def fencePreSync (inp : FenceApplyInput) (rollbackBase : BasisState) : BasisState :=
  match inp.projected_basis_id with
  | none => rollbackBase
  | some projBid =>
    let projAdv := advanceBasis {
      basis_id := rollbackBase.basis_id
      basis_epoch := rollbackBase.basis_epoch
      facts := rollbackBase.facts
      next_basis_id := projBid
      renewed_facts := inp.projected_renewed_facts
    }
    let projFacts := stampFactSlots {
      facts := projAdv.facts
      set_facts := inp.projected_set_facts
      stamp_mode := .Next
      target_basis_id := projAdv.basis_id
      target_basis_epoch := projAdv.basis_epoch
      live_basis_id := projAdv.basis_id
      live_basis_epoch := projAdv.basis_epoch
    }
    { rollbackBase with
      revision := satAdd rollbackBase.revision oneInt
      basis_id := projAdv.basis_id
      basis_epoch := projAdv.basis_epoch
      facts := projFacts
    }

def evaluateFenceApply (inp : FenceApplyInput) : FenceApplyOutput :=
  match inp.existing with
  | none => {
      kind := .MissingEntity
      working_state := none
      pre_sync_state := none
      abort_state := none
      drifted := false
      did_speculative_projection := false
      projected_basis_changed := false
      missing_fact := none
      missing_fact_stale_basis := none
      matched_step := none
    }
  | some cur =>
    let rollbackBase := fenceRollbackBase inp cur
    let lk := lookupLedger {
      ledger := cur.ledger
      commit_key := inp.commit_key
      step_name := inp.step_name
    }
    match lk.status with
    | .Replay => {
        kind := .ReplayAndCompensate
        working_state := some cur
        pre_sync_state := some cur
        abort_state := some cur
        drifted := false
        did_speculative_projection := false
        projected_basis_changed := false
        missing_fact := none
        missing_fact_stale_basis := none
        matched_step := lk.matched_step
      }
    | .OpMismatch => {
        kind := .ConflictIdempotencyMismatch
        working_state := some rollbackBase
        pre_sync_state := some rollbackBase
        abort_state := some rollbackBase
        drifted := false
        did_speculative_projection := false
        projected_basis_changed := false
        missing_fact := none
        missing_fact_stale_basis := none
        matched_step := lk.matched_step
      }
    | .Absent =>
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
              facts := syncAdv.facts
            }
          else
            preSync
        let abortState : BasisState :=
          if !didProj then
            working
          else if !drifted then
            rollbackBase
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
              facts := liveAdv.facts
            }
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
            let staleBasis :=
              (working.facts.find? (fun slot => slot.name == missing)).map (·.basis_id)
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
          | none =>
            {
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

def consumeObls (inp : ConsumeOblsInput) : ConsumeOblsOutput :=
  inp.consume_obls.foldl
    (fun acc obl =>
      match acc.missing_obl with
      | some _ => acc
      | none =>
        if acc.remaining_obls.contains obl then
          {
            remaining_obls := listRemoveFirstWhereSpec (fun curObl => curObl == obl) acc.remaining_obls
            missing_obl := none
          }
        else
          {
            remaining_obls := acc.remaining_obls
            missing_obl := some obl
          })
    { remaining_obls := inp.open_obls, missing_obl := none }

def evaluateCommitApply (inp : CommitApplyInput) : CommitApplyOutput :=
  let lk := lookupLedger {
    ledger := inp.working_state.ledger
    commit_key := inp.commit_key
    step_name := inp.step_name
  }
  match lk.status with
  | .Replay => {
      kind := .ReplayAndCompensate
      committed_state := inp.working_state
      renewal_origin := .Working
      matched_step := lk.matched_step
      missing_obl := none
    }
  | .OpMismatch => {
      kind := .ConflictIdempotencyMismatch
      committed_state := inp.working_state
      renewal_origin := .Working
      matched_step := lk.matched_step
      missing_obl := none
    }
  | .Absent =>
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
      let resolvedPhase :=
        match inp.next_phase with
        | none => inp.working_state.phase
        | some np => np
      let hasNextBasis : Bool := inp.next_basis_id.isSome
      let resolvedBasisId :=
        match inp.next_basis_id with
        | none => inp.working_state.basis_id
        | some nb => nb
      let usePreSync : Bool :=
        hasNextBasis &&
          inp.pre_sync_state.basis_id == inp.captured_basis_id &&
          inp.pre_sync_state.basis_epoch == inp.captured_basis_epoch &&
          (inp.working_state.basis_id == resolvedBasisId ||
            inp.working_state.basis_id == inp.pre_sync_state.basis_id)
      let originKind : RenewalOrigin := if usePreSync then .PreSync else .Working
      let originState := if usePreSync then inp.pre_sync_state else inp.working_state
      let adv := advanceBasis {
        basis_id := originState.basis_id
        basis_epoch := originState.basis_epoch
        facts := originState.facts
        next_basis_id := resolvedBasisId
        renewed_facts := inp.renewed_facts
      }
      let basisAdvanced : Bool := adv.changed || inp.projected_basis_changed || inp.drifted
      let postAdvEpoch : Int :=
        if adv.basis_epoch ≥ inp.working_state.basis_epoch then adv.basis_epoch
        else inp.working_state.basis_epoch
      let normalizedAdvFacts := adv.facts.map fun slot =>
        if slot.origin == .Renewed then
          { slot with basis_epoch := some postAdvEpoch }
        else
          slot
      let rev := revokeFacts {
        basis_id := resolvedBasisId
        basis_epoch := postAdvEpoch
        facts := normalizedAdvFacts
        basis_already_advanced := basisAdvanced
        revoke_specs := inp.revoke_specs
      }
      let targetBid :=
        match inp.stamp_mode with
        | .Captured => inp.captured_basis_id
        | .Next => resolvedBasisId
      let targetEpoch :=
        match inp.stamp_mode with
        | .Captured => inp.captured_basis_epoch
        | .Next => rev.basis_epoch
      let finalFacts := stampFactSlots {
        facts := rev.facts
        set_facts := inp.set_facts
        stamp_mode := inp.stamp_mode
        target_basis_id := targetBid
        target_basis_epoch := targetEpoch
        live_basis_id := resolvedBasisId
        live_basis_epoch := rev.basis_epoch
      }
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
        basis_id := resolvedBasisId
        basis_epoch := rev.basis_epoch
        facts := finalFacts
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

def evaluateAbandon (inp : AbandonEvalInput) : AbandonEvalOutput :=
  match inp.current with
  | none => { next_state := none, discharged_obls := [], abandoned := false }
  | some cur =>
    let abandonedState : BasisState := {
      cur with
      revision := satAdd cur.revision oneInt
      phase := inp.terminal_phase
      open_obls := []
    }
    {
      next_state := some abandonedState
      discharged_obls := cur.open_obls
      abandoned := true
    }

end TypedEndpoints.Kernels.BasisKernelSpec
