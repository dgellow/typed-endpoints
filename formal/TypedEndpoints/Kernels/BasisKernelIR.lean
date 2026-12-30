import TypedEndpoints.KernelIR.Syntax
import TypedEndpoints.KernelIR.Check

/-! # Kernels.BasisKernelIR — Verified `KernelIR` Module for `ServerProtocol`

Concrete first-order `KernelIR.KModule` encoding the 12 pure functions of
`BasisKernelSpec`. Statically verified at compile time by `basisModule_valid`
(`checkModule basisModule = .ok () := by decide`) and emitted directly to
TypeScript, Rust, and Python.
-/

namespace TypedEndpoints.Kernels.BasisKernelIR

open TypedEndpoints.KernelIR

@[simp] abbrev f (target : KExpr) (name : String) : KExpr := .field target name
@[simp] abbrev v (name : String) : KExpr := .var name
@[simp] abbrev c (name : String) : KExpr := .constRef name

@[simp] abbrev isSlotActiveExpr (basisIdExpr basisEpochExpr slotExpr : KExpr) : KExpr :=
  .bin .or
    (.unary .not (f slotExpr "bound_to_basis"))
    (.bin .and
      (.bin .eq (f slotExpr "basis_id") basisIdExpr)
      (.matchOption (f slotExpr "basis_epoch") (.litBool true) "fe"
        (.bin .eq (v "fe") basisEpochExpr)))

@[simp] abbrev isBoundSlotActiveExpr (basisIdExpr basisEpochExpr slotExpr : KExpr) : KExpr :=
  .bin .and
    (f slotExpr "bound_to_basis")
    (.bin .and
      (.bin .eq (f slotExpr "basis_id") basisIdExpr)
      (.matchOption (f slotExpr "basis_epoch") (.litBool true) "fe"
        (.bin .eq (v "fe") basisEpochExpr)))

def basisConsts : List KConstDecl := [
  { name := "INITIAL_REVISION", doc := "Initial entity revision assigned on create.", ty := .int, val := .litInt 1 },
  { name := "INITIAL_EPOCH", doc := "Initial monotonic basis epoch assigned on create.", ty := .int, val := .litInt 1 },
  { name := "ZERO", doc := "Zero integer constant.", ty := .int, val := .litInt 0 },
  { name := "ONE", doc := "Unit integer step constant.", ty := .int, val := .litInt 1 }
]

def basisEnums : List KEnumDecl := [
  { name := "StampMode", doc := "Target basis selection for newly stamped facts.", variants := ["Captured", "Next"] },
  { name := "FactOrigin", doc := "Provenance tag describing how the host reconstructs an opaque fact payload.", variants := ["KeepExisting", "Renewed", "SetCaptured", "SetNext"] },
  { name := "DriftPolicy", doc := "Whether out-of-band external basis drift aborts a transition.", variants := ["AllowDrift", "AbortOnDrift"] },
  { name := "RenewalOrigin", doc := "Record snapshot from which allowed facts are renewed.", variants := ["PreSync", "Working"] },
  { name := "LedgerLookupStatus", doc := "Outcome of checking an idempotency key against the commit ledger.", variants := ["Absent", "Replay", "OpMismatch"] },
  {
    name := "CreateDecisionKind"
    doc := "Outcome tag returned by create transition evaluation."
    variants := [
      "CommitCreate", "ReplayLedger", "ConflictExists",
      "ConflictIdempotencyMismatch", "ConflictMintedBasisMismatch", "Refused"
    ]
  },
  {
    name := "CaptureDecisionKind"
    doc := "Outcome tag returned by Stage 1 capture evaluation."
    variants := [
      "Proceed", "ReplayLedger", "MissingEntity", "ConflictIdempotencyMismatch",
      "ConflictBasisChanged", "ConflictInvalidPhase", "MissingFact"
    ]
  },
  {
    name := "FenceDecisionKind"
    doc := "Outcome tag returned by Stage 3 pre-apply fence evaluation."
    variants := [
      "ReadyToApply", "ReplayAndCompensate", "MissingEntity",
      "ConflictIdempotencyMismatch", "ConflictBasisChanged",
      "ConflictInvalidPhase", "MissingFact"
    ]
  },
  {
    name := "CommitDecisionKind"
    doc := "Outcome tag returned by Stage 3 post-apply commit evaluation."
    variants := ["Committed", "ReplayAndCompensate", "ConflictIdempotencyMismatch", "MissingObligation"]
  }
]

def basisStructs : List KStructDecl := [
  {
    name := "FactSlot"
    doc := "Metadata for one stored protocol fact slot."
    fields := [
      { name := "name", doc := "Fact slot identifier.", ty := .string },
      { name := "bound_to_basis", doc := "Whether this fact is invalidated on basis change.", ty := .bool },
      { name := "basis_id", doc := "Basis identifier on which this fact was stamped.", ty := .string },
      { name := "basis_epoch", doc := "Monotonic basis epoch when stamped, or null for legacy records.", ty := .option .int },
      { name := "origin", doc := "Payload reconstruction origin for the host shell.", ty := .enum "FactOrigin" }
    ]
  },
  {
    name := "FactSpecInput"
    doc := "Minimal fact specification metadata passed into kernel operations."
    fields := [
      { name := "name", doc := "Fact slot identifier.", ty := .string },
      { name := "bound_to_basis", doc := "Whether this fact is bound to the entity basis.", ty := .bool }
    ]
  },
  {
    name := "LedgerEntry"
    doc := "Committed idempotency entry binding a commit key to its operation name."
    fields := [
      { name := "commit_key", doc := "Caller-supplied idempotency key.", ty := .string },
      { name := "step_name", doc := "Transition step name committed under this key.", ty := .string }
    ]
  },
  {
    name := "BasisState"
    doc := "Pure kernel projection of a durable server protocol record."
    fields := [
      { name := "revision", doc := "Strictly increasing persisted record revision.", ty := .int },
      { name := "phase", doc := "Current protocol phase name.", ty := .string },
      { name := "basis_id", doc := "Current basis content identifier.", ty := .string },
      { name := "basis_epoch", doc := "Strictly monotonic basis epoch.", ty := .int },
      { name := "facts", doc := "Stored fact slots on the record.", ty := .list (.struct "FactSlot") },
      { name := "ledger", doc := "Newest-first idempotent commit ledger.", ty := .list (.struct "LedgerEntry") },
      { name := "open_obls", doc := "Undischarged linear obligation tokens.", ty := .list .string }
    ]
  },
  {
    name := "ActiveFactsInput"
    doc := "Input for computing active fact names on a basis and epoch."
    fields := [
      { name := "basis_id", doc := "Live basis identifier.", ty := .string },
      { name := "basis_epoch", doc := "Live monotonic basis epoch.", ty := .int },
      { name := "facts", doc := "Stored fact slots.", ty := .list (.struct "FactSlot") }
    ]
  },
  {
    name := "LookupLedgerInput"
    doc := "Input for looking up an idempotency key in the commit ledger."
    fields := [
      { name := "ledger", doc := "Newest-first commit ledger.", ty := .list (.struct "LedgerEntry") },
      { name := "commit_key", doc := "Optional caller-supplied idempotency key.", ty := .option .string },
      { name := "step_name", doc := "Expected transition step name.", ty := .string }
    ]
  },
  {
    name := "LookupLedgerOutput"
    doc := "Result of an idempotency ledger lookup."
    fields := [
      { name := "status", doc := "Absent, exact replay, or operation mismatch.", ty := .enum "LedgerLookupStatus" },
      { name := "matched_step", doc := "Step name recorded in the matched ledger entry.", ty := .option .string }
    ]
  },
  {
    name := "AppendLedgerInput"
    doc := "Input for recording a newly committed idempotency key."
    fields := [
      { name := "ledger", doc := "Existing newest-first commit ledger.", ty := .list (.struct "LedgerEntry") },
      { name := "commit_key", doc := "Optional caller-supplied idempotency key.", ty := .option .string },
      { name := "step_name", doc := "Transition step name being committed.", ty := .string },
      { name := "max_entries", doc := "Optional maximum number of ledger entries to retain.", ty := .option .int }
    ]
  },
  {
    name := "AdvanceBasisInput"
    doc := "Input for advancing an entity basis and pruning non-renewed bound facts."
    fields := [
      { name := "basis_id", doc := "Current basis identifier.", ty := .string },
      { name := "basis_epoch", doc := "Current monotonic basis epoch.", ty := .int },
      { name := "facts", doc := "Stored fact slots before basis advance.", ty := .list (.struct "FactSlot") },
      { name := "next_basis_id", doc := "Target basis identifier.", ty := .string },
      { name := "renewed_facts", doc := "Names of facts approved for renewal by the host.", ty := .list .string }
    ]
  },
  {
    name := "AdvanceBasisOutput"
    doc := "Result of advancing a basis and updating its fact slots."
    fields := [
      { name := "basis_id", doc := "Resulting basis identifier.", ty := .string },
      { name := "basis_epoch", doc := "Resulting monotonic basis epoch.", ty := .int },
      { name := "facts", doc := "Surviving and renewed fact slots.", ty := .list (.struct "FactSlot") },
      { name := "changed", doc := "Whether the basis identifier changed.", ty := .bool }
    ]
  },
  {
    name := "RevokeFactsInput"
    doc := "Input for revoking facts and bumping basis epoch on bound revocations."
    fields := [
      { name := "basis_id", doc := "Current basis identifier.", ty := .string },
      { name := "basis_epoch", doc := "Current monotonic basis epoch.", ty := .int },
      { name := "facts", doc := "Stored fact slots before revocation.", ty := .list (.struct "FactSlot") },
      { name := "basis_already_advanced", doc := "Whether this commit already advanced the basis epoch.", ty := .bool },
      { name := "revoke_specs", doc := "Specifications of facts being revoked.", ty := .list (.struct "FactSpecInput") }
    ]
  },
  {
    name := "RevokeFactsOutput"
    doc := "Result of applying fact revocations."
    fields := [
      { name := "basis_epoch", doc := "Resulting monotonic basis epoch.", ty := .int },
      { name := "facts", doc := "Remaining fact slots after revocation and epoch migration.", ty := .list (.struct "FactSlot") },
      { name := "bumped_epoch", doc := "Whether revocation bumped the basis epoch.", ty := .bool }
    ]
  },
  {
    name := "StampFactsInput"
    doc := "Input for stamping newly produced facts with captured or next epoch fencing."
    fields := [
      { name := "facts", doc := "Existing fact slots before stamping.", ty := .list (.struct "FactSlot") },
      { name := "set_facts", doc := "Fact specifications being stamped.", ty := .list (.struct "FactSpecInput") },
      { name := "stamp_mode", doc := "Whether to stamp on captured or next basis.", ty := .enum "StampMode" },
      { name := "target_basis_id", doc := "Basis identifier to stamp onto the facts.", ty := .string },
      { name := "target_basis_epoch", doc := "Basis epoch to stamp onto the facts.", ty := .int },
      { name := "live_basis_id", doc := "Final committed basis identifier.", ty := .string },
      { name := "live_basis_epoch", doc := "Final committed basis epoch.", ty := .int }
    ]
  },
  {
    name := "PlanRenewalInput"
    doc := "Input for selecting renewal origin and eligible bound facts."
    fields := [
      { name := "pre_sync_basis_id", doc := "Pre-sync working basis identifier.", ty := .string },
      { name := "pre_sync_basis_epoch", doc := "Pre-sync working basis epoch.", ty := .int },
      { name := "pre_sync_facts", doc := "Pre-sync working fact slots.", ty := .list (.struct "FactSlot") },
      { name := "working_basis_id", doc := "Post-sync working basis identifier.", ty := .string },
      { name := "working_basis_epoch", doc := "Post-sync working basis epoch.", ty := .int },
      { name := "working_facts", doc := "Post-sync working fact slots.", ty := .list (.struct "FactSlot") },
      { name := "captured_basis_id", doc := "Stage 1 captured basis identifier.", ty := .string },
      { name := "captured_basis_epoch", doc := "Stage 1 captured basis epoch.", ty := .int },
      { name := "has_next_basis", doc := "Whether mutation supplied an explicit next basis.", ty := .bool },
      { name := "next_basis_id", doc := "Resolved target basis identifier.", ty := .string },
      { name := "allow_fact_renewal", doc := "Fact names permitted to renew during this commit.", ty := .list .string }
    ]
  },
  {
    name := "PlanRenewalOutput"
    doc := "Selected renewal origin and active eligible fact names."
    fields := [
      { name := "origin", doc := "Whether renewals read from pre-sync or post-sync state.", ty := .enum "RenewalOrigin" },
      { name := "eligible_facts", doc := "Active bound fact names eligible for host renewal callback.", ty := .list .string }
    ]
  },
  {
    name := "CreateEvalInput"
    doc := "Input for evaluating an entity creation transition."
    fields := [
      { name := "existing", doc := "Existing record in store, if any.", ty := .option (.struct "BasisState") },
      { name := "step_name", doc := "Create transition step name.", ty := .string },
      { name := "commit_key", doc := "Optional caller-supplied idempotency key.", ty := .option .string },
      { name := "max_ledger_entries", doc := "Optional bounded ledger capacity.", ty := .option .int },
      { name := "when_refusal", doc := "Guard refusal message if creation was refused.", ty := .option .string },
      { name := "created_phase", doc := "Initial phase of the new record.", ty := .string },
      { name := "created_basis_id", doc := "Initial basis identifier of the new record.", ty := .string },
      { name := "minted_basis_id", doc := "Basis identifier used when minting a create proof, if any.", ty := .option .string },
      { name := "initial_facts", doc := "Fact specs stamped on creation.", ty := .list (.struct "FactSpecInput") },
      { name := "initial_open_obls", doc := "Initial linear obligation tokens opened on creation.", ty := .list .string }
    ]
  },
  {
    name := "CreateEvalOutput"
    doc := "Outcome of evaluating an entity creation transition."
    fields := [
      { name := "kind", doc := "Creation decision tag.", ty := .enum "CreateDecisionKind" },
      { name := "next_state", doc := "State to persist or existing state on conflict.", ty := .option (.struct "BasisState") },
      { name := "matched_step", doc := "Previously committed step name on ledger match.", ty := .option .string }
    ]
  },
  {
    name := "CaptureEvalInput"
    doc := "Input for evaluating Stage 1 capture of an existing-record transition."
    fields := [
      { name := "existing", doc := "Current stored record, if any.", ty := .option (.struct "BasisState") },
      { name := "step_name", doc := "Transition step name.", ty := .string },
      { name := "commit_key", doc := "Optional caller-supplied idempotency key.", ty := .option .string },
      { name := "observed_basis_id", doc := "Live basis identifier observed out-of-band, if any.", ty := .option .string },
      { name := "drift_policy", doc := "Policy governing external basis drift.", ty := .enum "DriftPolicy" },
      { name := "allowed_phases", doc := "Phases in which this transition may run.", ty := .list .string },
      { name := "required_facts", doc := "Fact names required to be active.", ty := .list .string },
      { name := "in_flight_phase", doc := "Optional intermediate lock phase during Stage 2 effect.", ty := .option .string }
    ]
  },
  {
    name := "CaptureEvalOutput"
    doc := "Outcome of Stage 1 capture evaluation."
    fields := [
      { name := "kind", doc := "Capture decision tag.", ty := .enum "CaptureDecisionKind" },
      { name := "persisted_state", doc := "Record state to persist on exit from Stage 1.", ty := .option (.struct "BasisState") },
      { name := "captured_state", doc := "Synced pre-lock record snapshot.", ty := .option (.struct "BasisState") },
      { name := "entered_in_flight", doc := "Whether Stage 1 transitioned into `in_flight_phase`.", ty := .bool },
      { name := "pre_in_flight_phase", doc := "Phase recorded prior to entering `in_flight_phase`.", ty := .option .string },
      { name := "in_flight_revision", doc := "Revision token fencing `in_flight_phase` ownership.", ty := .option .int },
      { name := "missing_fact", doc := "First missing required fact name, if any.", ty := .option .string },
      { name := "missing_fact_stale_basis", doc := "Earlier basis id of a stale missing fact, if any.", ty := .option .string },
      { name := "matched_step", doc := "Previously committed step name on ledger match.", ty := .option .string },
      { name := "drifted", doc := "Whether live-basis observation detected drift.", ty := .bool }
    ]
  },
  {
    name := "RestoreInFlightInput"
    doc := "Input for revision-fenced rollback of `in_flight_phase` after Stage 2 failure."
    fields := [
      { name := "current", doc := "Current stored record, if any.", ty := .option (.struct "BasisState") },
      { name := "in_flight_phase", doc := "In-flight lock phase expected on current record.", ty := .option .string },
      { name := "pre_in_flight_phase", doc := "Phase to restore if this worker still owns the lock.", ty := .option .string },
      { name := "in_flight_revision", doc := "Revision token owned by this worker.", ty := .option .int },
      { name := "observed_basis_id", doc := "Live basis identifier observed during rollback, if any.", ty := .option .string }
    ]
  },
  {
    name := "RestoreInFlightOutput"
    doc := "Outcome of revision-fenced `in_flight_phase` rollback."
    fields := [
      { name := "next_state", doc := "Record state to persist after rollback check.", ty := .option (.struct "BasisState") },
      { name := "restored", doc := "Whether this worker still owned the lock and restored phase.", ty := .bool },
      { name := "drifted", doc := "Whether live observation drifted during rollback.", ty := .bool }
    ]
  },
  {
    name := "FenceApplyInput"
    doc := "Input for evaluating the Stage 3 pre-apply live fence."
    fields := [
      { name := "existing", doc := "Current stored record at Stage 3 entry, if any.", ty := .option (.struct "BasisState") },
      { name := "step_name", doc := "Transition step name.", ty := .string },
      { name := "commit_key", doc := "Optional caller-supplied idempotency key.", ty := .option .string },
      { name := "captured_basis_id", doc := "Basis identifier captured in Stage 1.", ty := .string },
      { name := "captured_basis_epoch", doc := "Basis epoch captured in Stage 1.", ty := .int },
      { name := "in_flight_phase", doc := "In-flight lock phase expected if locked.", ty := .option .string },
      { name := "pre_in_flight_phase", doc := "Phase to restore on lock release.", ty := .option .string },
      { name := "in_flight_revision", doc := "Revision token fencing lock ownership.", ty := .option .int },
      { name := "drift_policy", doc := "Policy governing external basis drift.", ty := .enum "DriftPolicy" },
      { name := "allowed_phases", doc := "Phases allowed at the live commit fence.", ty := .list .string },
      { name := "required_facts", doc := "Fact names required to be active at the live fence.", ty := .list .string },
      { name := "projected_basis_id", doc := "Speculative basis identifier from `rebasedBasisFromEffect`, if any.", ty := .option .string },
      { name := "projected_renewed_facts", doc := "Facts approved for renewal during speculative projection.", ty := .list .string },
      { name := "projected_set_facts", doc := "Speculative facts stamped by `rebasedBasisFromEffect`.", ty := .list (.struct "FactSpecInput") },
      { name := "observed_basis_id", doc := "Live basis identifier observed in Stage 3, if any.", ty := .option .string }
    ]
  },
  {
    name := "FenceApplyOutput"
    doc := "Outcome of Stage 3 pre-apply live fence evaluation."
    fields := [
      { name := "kind", doc := "Fence decision tag.", ty := .enum "FenceDecisionKind" },
      { name := "working_state", doc := "Live post-sync working state for apply.", ty := .option (.struct "BasisState") },
      { name := "pre_sync_state", doc := "Pre-sync working state retained for renewal origin.", ty := .option (.struct "BasisState") },
      { name := "abort_state", doc := "Speculation-free record state to persist on Stage 3 abort.", ty := .option (.struct "BasisState") },
      { name := "drifted", doc := "Whether live observation drifted during Stage 3.", ty := .bool },
      { name := "did_speculative_projection", doc := "Whether `rebasedBasisFromEffect` supplied a speculative projection.", ty := .bool },
      { name := "projected_basis_changed", doc := "Whether speculative projection changed `basis_id` and bumped `basis_epoch`.", ty := .bool },
      { name := "missing_fact", doc := "First missing required fact at the live fence, if any.", ty := .option .string },
      { name := "missing_fact_stale_basis", doc := "Earlier basis id of a stale missing fact, if any.", ty := .option .string },
      { name := "matched_step", doc := "Previously committed step name on ledger collision.", ty := .option .string }
    ]
  },
  {
    name := "CommitApplyInput"
    doc := "Input for computing the committed Stage 3 record state after apply."
    fields := [
      { name := "pre_sync_state", doc := "Pre-sync working state retained for renewal origin.", ty := .struct "BasisState" },
      { name := "working_state", doc := "Post-sync working state verified by the live fence.", ty := .struct "BasisState" },
      { name := "captured_basis_id", doc := "Basis identifier captured in Stage 1.", ty := .string },
      { name := "captured_basis_epoch", doc := "Basis epoch captured in Stage 1.", ty := .int },
      { name := "projected_basis_changed", doc := "Whether Stage 3 speculative projection changed `basis_id` and bumped `basis_epoch`.", ty := .bool },
      { name := "drifted", doc := "Whether live observation drifted prior to commit.", ty := .bool },
      { name := "step_name", doc := "Transition step name.", ty := .string },
      { name := "commit_key", doc := "Optional caller-supplied idempotency key.", ty := .option .string },
      { name := "max_ledger_entries", doc := "Optional bounded ledger capacity.", ty := .option .int },
      { name := "next_phase", doc := "Optional target phase from apply mutation.", ty := .option .string },
      { name := "next_basis_id", doc := "Optional target basis identifier from apply mutation.", ty := .option .string },
      { name := "renewed_facts", doc := "Facts approved for renewal by the host callback.", ty := .list .string },
      { name := "revoke_specs", doc := "Fact specifications revoked by apply mutation.", ty := .list (.struct "FactSpecInput") },
      { name := "set_facts", doc := "Fact specifications established by apply mutation.", ty := .list (.struct "FactSpecInput") },
      { name := "stamp_mode", doc := "Whether newly set facts stamp on captured or next basis.", ty := .enum "StampMode" },
      { name := "consume_obls", doc := "Linear obligation tokens consumed by this transition.", ty := .list .string },
      { name := "acquire_obls", doc := "Linear obligation tokens acquired by this transition.", ty := .list .string }
    ]
  },
  {
    name := "CommitApplyOutput"
    doc := "Outcome of Stage 3 post-apply commit computation."
    fields := [
      { name := "kind", doc := "Commit decision tag.", ty := .enum "CommitDecisionKind" },
      { name := "committed_state", doc := "Resulting durable protocol state.", ty := .struct "BasisState" },
      { name := "renewal_origin", doc := "Snapshot used as renewal origin during basis advance.", ty := .enum "RenewalOrigin" },
      { name := "matched_step", doc := "Previously committed step name on ledger collision.", ty := .option .string },
      { name := "missing_obl", doc := "First required linear obligation token missing during commit, if any.", ty := .option .string }
    ]
  },
  {
    name := "AbandonEvalInput"
    doc := "Input for abandoning a protocol entity and draining obligations."
    fields := [
      { name := "current", doc := "Current stored record, if any.", ty := .option (.struct "BasisState") },
      { name := "terminal_phase", doc := "Terminal phase entered upon abandonment.", ty := .string }
    ]
  },
  {
    name := "AbandonEvalOutput"
    doc := "Outcome of protocol abandonment."
    fields := [
      { name := "next_state", doc := "Updated record state with empty open obligations.", ty := .option (.struct "BasisState") },
      { name := "discharged_obls", doc := "Linear obligation tokens drained for teardown handlers.", ty := .list .string },
      { name := "abandoned", doc := "Whether an existing record was transitioned to `terminal_phase`.", ty := .bool }
    ]
  },
  {
    name := "CaptureAbsentInput"
    doc := "Internal input for evaluating Stage 1 capture after ledger miss."
    isPublic := false
    fields := [
      { name := "req", doc := "Outer capture evaluation input.", ty := .struct "CaptureEvalInput" },
      { name := "cur", doc := "Existing stored record.", ty := .struct "BasisState" }
    ]
  },
  {
    name := "CaptureFactsInput"
    doc := "Internal input for verifying required facts and lock entry during capture."
    isPublic := false
    fields := [
      { name := "req", doc := "Outer capture evaluation input.", ty := .struct "CaptureEvalInput" },
      { name := "synced", doc := "Post-observation record snapshot.", ty := .struct "BasisState" },
      { name := "drifted", doc := "Whether live observation drifted.", ty := .bool }
    ]
  },
  {
    name := "FenceRollbackInput"
    doc := "Internal input for revision-fenced lock rollback before fence checks."
    isPublic := false
    fields := [
      { name := "req", doc := "Outer fence apply input.", ty := .struct "FenceApplyInput" },
      { name := "cur", doc := "Existing stored record at Stage 3 entry.", ty := .struct "BasisState" }
    ]
  },
  {
    name := "FencePreSyncInput"
    doc := "Internal input for computing speculative projection state before live sync."
    isPublic := false
    fields := [
      { name := "req", doc := "Outer fence apply input.", ty := .struct "FenceApplyInput" },
      { name := "rollback_base", doc := "Lock-released record base before projection.", ty := .struct "BasisState" }
    ]
  },
  {
    name := "FenceAbortInput"
    doc := "Internal input for computing speculation-free abort state on fence failure."
    isPublic := false
    fields := [
      { name := "rollback_base", doc := "Lock-released record base prior to projection.", ty := .struct "BasisState" },
      { name := "working", doc := "Post-sync working state.", ty := .struct "BasisState" },
      { name := "did_proj", doc := "Whether speculative projection ran.", ty := .bool },
      { name := "drifted", doc := "Whether live observation drifted.", ty := .bool }
    ]
  },
  {
    name := "FencePostSyncInput"
    doc := "Internal input for checking drift, phase, and facts after live sync."
    isPublic := false
    fields := [
      { name := "req", doc := "Outer fence apply input.", ty := .struct "FenceApplyInput" },
      { name := "pre_sync", doc := "Pre-sync working state.", ty := .struct "BasisState" },
      { name := "working", doc := "Post-sync working state.", ty := .struct "BasisState" },
      { name := "abort_state", doc := "Speculation-free state persisted on abort.", ty := .struct "BasisState" },
      { name := "expected_bid", doc := "Expected basis identifier under abort-on-drift.", ty := .string },
      { name := "expected_epoch", doc := "Expected basis epoch under abort-on-drift.", ty := .int },
      { name := "did_proj", doc := "Whether speculative projection ran.", ty := .bool },
      { name := "proj_changed", doc := "Whether speculative projection changed `basis_id`.", ty := .bool },
      { name := "drifted", doc := "Whether live observation drifted.", ty := .bool }
    ]
  },
  {
    name := "FenceAbsentInput"
    doc := "Internal input for evaluating Stage 3 live fence after ledger miss."
    isPublic := false
    fields := [
      { name := "req", doc := "Outer fence apply input.", ty := .struct "FenceApplyInput" },
      { name := "rollback_base", doc := "Lock-released record base.", ty := .struct "BasisState" }
    ]
  },
  {
    name := "CommitFactsInput"
    doc := "Internal input for advancing basis, revoking, and stamping commit facts."
    isPublic := false
    fields := [
      { name := "req", doc := "Outer commit apply input.", ty := .struct "CommitApplyInput" },
      { name := "origin_state", doc := "Selected renewal origin record snapshot.", ty := .struct "BasisState" },
      { name := "resolved_basis_id", doc := "Resolved target basis identifier.", ty := .string }
    ]
  },
  {
    name := "CommitFactsOutput"
    doc := "Internal output carrying final epoch and fact slots for commit state."
    isPublic := false
    fields := [
      { name := "basis_epoch", doc := "Final monotonic basis epoch.", ty := .int },
      { name := "facts", doc := "Final stamped fact slots.", ty := .list (.struct "FactSlot") }
    ]
  },
  {
    name := "ConsumeOblsInput"
    doc := "Internal input for consuming linear obligation tokens."
    isPublic := false
    fields := [
      { name := "open_obls", doc := "Currently open obligation tokens.", ty := .list .string },
      { name := "consume_obls", doc := "Obligation tokens required to be consumed.", ty := .list .string }
    ]
  },
  {
    name := "ConsumeOblsOutput"
    doc := "Internal output of fail-closed linear obligation consumption."
    isPublic := false
    fields := [
      { name := "remaining_obls", doc := "Remaining open obligation tokens.", ty := .list .string },
      { name := "missing_obl", doc := "First requested token absent from `open_obls`, if any.", ty := .option .string }
    ]
  }
]

/-! ### Verified Function Bodies (Topological Order) -/

def fnActiveFactNames : KFnDecl := {
  name := "active_fact_names"
  doc := "Return names of all fact slots active on the given basis and epoch."
  paramStruct := "ActiveFactsInput"
  retTy := .list .string
  body :=
    .listMap
      (.listFilter (f (v "inp") "facts") "slot"
        (isSlotActiveExpr (f (v "inp") "basis_id") (f (v "inp") "basis_epoch") (v "slot")))
      "active_slot"
      (f (v "active_slot") "name")
}

def fnLookupLedger : KFnDecl := {
  name := "lookup_ledger"
  doc := "Look up an optional idempotency key in the commit ledger."
  paramStruct := "LookupLedgerInput"
  retTy := .struct "LookupLedgerOutput"
  body :=
    .matchOption (f (v "inp") "commit_key")
      (.structLit "LookupLedgerOutput" [
        ("status", .enumLit "LedgerLookupStatus" "Absent"),
        ("matched_step", .none .string)
      ])
      "key"
      (.matchOption
        (.listFind (f (v "inp") "ledger") "entry"
          (.bin .eq (f (v "entry") "commit_key") (v "key")))
        (.structLit "LookupLedgerOutput" [
          ("status", .enumLit "LedgerLookupStatus" "Absent"),
          ("matched_step", .none .string)
        ])
        "matched"
        (.ifThenElse
          (.bin .eq (f (v "matched") "step_name") (f (v "inp") "step_name"))
          (.structLit "LookupLedgerOutput" [
            ("status", .enumLit "LedgerLookupStatus" "Replay"),
            ("matched_step", .some (f (v "matched") "step_name"))
          ])
          (.structLit "LookupLedgerOutput" [
            ("status", .enumLit "LedgerLookupStatus" "OpMismatch"),
            ("matched_step", .some (f (v "matched") "step_name"))
          ])))
}

def fnAppendLedger : KFnDecl := {
  name := "append_ledger"
  doc := "Prepend an idempotency entry and enforce optional `max_entries` cap."
  paramStruct := "AppendLedgerInput"
  retTy := .list (.struct "LedgerEntry")
  body :=
    .matchOption (f (v "inp") "commit_key")
      (f (v "inp") "ledger")
      "key"
      (.letIn "new_entry"
        (.structLit "LedgerEntry" [
          ("commit_key", v "key"),
          ("step_name", f (v "inp") "step_name")
        ])
        (.letIn "updated"
          (.listConcat
            (.listPush (.listEmpty (.struct "LedgerEntry")) (v "new_entry"))
            (f (v "inp") "ledger"))
          (.matchOption (f (v "inp") "max_entries")
            (v "updated")
            "limit"
            (.ifThenElse
              (.bin .le (v "limit") (c "ZERO"))
              (.listEmpty (.struct "LedgerEntry"))
              (.listFold (v "updated") (.listEmpty (.struct "LedgerEntry")) "acc" "item"
                (.ifThenElse
                  (.bin .lt (.listLen (v "acc")) (v "limit"))
                  (.listPush (v "acc") (v "item"))
                  (v "acc")))))))
}

def fnAdvanceBasis : KFnDecl := {
  name := "advance_basis"
  doc := "Advance basis, bump `basis_epoch`, renew approved active bound facts, and retain non-renewed bound facts fenced to an earlier epoch."
  paramStruct := "AdvanceBasisInput"
  retTy := .struct "AdvanceBasisOutput"
  body :=
    .ifThenElse
      (.bin .eq (f (v "inp") "next_basis_id") (f (v "inp") "basis_id"))
      (.letIn "same_facts"
        (.listMap (f (v "inp") "facts") "slot"
          (.structUpdate "FactSlot" (v "slot") [
            ("origin", .enumLit "FactOrigin" "KeepExisting")
          ]))
        (.structLit "AdvanceBasisOutput" [
          ("basis_id", f (v "inp") "basis_id"),
          ("basis_epoch", f (v "inp") "basis_epoch"),
          ("facts", v "same_facts"),
          ("changed", .litBool false)
        ]))
      (.letIn "next_epoch"
        (.bin .add (f (v "inp") "basis_epoch") (c "ONE"))
        (.letIn "updated"
          (.listMap (f (v "inp") "facts") "slot"
            (.ifThenElse
              (.unary .not (f (v "slot") "bound_to_basis"))
              (.structUpdate "FactSlot" (v "slot") [
                ("origin", .enumLit "FactOrigin" "KeepExisting")
              ])
              (.ifThenElse
                (.bin .and
                  (.bin .and
                    (.bin .eq (f (v "slot") "basis_id") (f (v "inp") "basis_id"))
                    (.matchOption (f (v "slot") "basis_epoch") (.litBool true) "fe"
                      (.bin .eq (v "fe") (f (v "inp") "basis_epoch"))))
                  (.listContains (f (v "inp") "renewed_facts") (f (v "slot") "name")))
                (.structLit "FactSlot" [
                  ("name", f (v "slot") "name"),
                  ("bound_to_basis", .litBool true),
                  ("basis_id", f (v "inp") "next_basis_id"),
                  ("basis_epoch", .some (v "next_epoch")),
                  ("origin", .enumLit "FactOrigin" "Renewed")
                ])
                (.letIn "fenced_epoch"
                  (.matchOption (f (v "slot") "basis_epoch") (f (v "inp") "basis_epoch") "sfe"
                    (.bin .min (v "sfe") (f (v "inp") "basis_epoch")))
                  (.structLit "FactSlot" [
                    ("name", f (v "slot") "name"),
                    ("bound_to_basis", .litBool true),
                    ("basis_id", f (v "slot") "basis_id"),
                    ("basis_epoch", .some (v "fenced_epoch")),
                    ("origin", .enumLit "FactOrigin" "KeepExisting")
                  ])))))
          (.structLit "AdvanceBasisOutput" [
            ("basis_id", f (v "inp") "next_basis_id"),
            ("basis_epoch", v "next_epoch"),
            ("facts", v "updated"),
            ("changed", .litBool true)
          ])))
}

def fnRevokeFacts : KFnDecl := {
  name := "revoke_facts"
  doc := "Remove revoked facts and bump `basis_epoch` if any bound fact is revoked."
  paramStruct := "RevokeFactsInput"
  retTy := .struct "RevokeFactsOutput"
  body :=
    .ifThenElse
      (.bin .eq (.listLen (f (v "inp") "revoke_specs")) (c "ZERO"))
      (.structLit "RevokeFactsOutput" [
        ("basis_epoch", f (v "inp") "basis_epoch"),
        ("facts", f (v "inp") "facts"),
        ("bumped_epoch", .litBool false)
      ])
      (.letIn "revoke_names"
        (.listMap (f (v "inp") "revoke_specs") "rspec" (f (v "rspec") "name"))
        (.letIn "filtered"
          (.listFilter (f (v "inp") "facts") "slot"
            (.unary .not (.listContains (v "revoke_names") (f (v "slot") "name"))))
          (.letIn "revoked_bound"
            (.listAny (f (v "inp") "revoke_specs") "bspec" (f (v "bspec") "bound_to_basis"))
            (.ifThenElse
              (.bin .or (.unary .not (v "revoked_bound")) (f (v "inp") "basis_already_advanced"))
              (.structLit "RevokeFactsOutput" [
                ("basis_epoch", f (v "inp") "basis_epoch"),
                ("facts", v "filtered"),
                ("bumped_epoch", .litBool false)
              ])
              (.letIn "next_epoch"
                (.bin .add (f (v "inp") "basis_epoch") (c "ONE"))
                (.letIn "migrated"
                  (.listMap (v "filtered") "mslot"
                    (.ifThenElse
                      (isBoundSlotActiveExpr (f (v "inp") "basis_id") (f (v "inp") "basis_epoch") (v "mslot"))
                      (.structUpdate "FactSlot" (v "mslot") [
                        ("basis_epoch", .some (v "next_epoch"))
                      ])
                      (v "mslot")))
                  (.structLit "RevokeFactsOutput" [
                    ("basis_epoch", v "next_epoch"),
                    ("facts", v "migrated"),
                    ("bumped_epoch", .litBool true)
                  ])))))))
}

def fnStampFactSlots : KFnDecl := {
  name := "stamp_fact_slots"
  doc := "Stamp fact slots while dropping stale bound facts from older bases."
  paramStruct := "StampFactsInput"
  retTy := .list (.struct "FactSlot")
  body :=
    .letIn "target_origin"
      (.matchEnum "StampMode" (f (v "inp") "stamp_mode") [
        ("Captured", .enumLit "FactOrigin" "SetCaptured"),
        ("Next", .enumLit "FactOrigin" "SetNext")
      ])
      (.letIn "stale_captured"
        (.bin .and
          (.bin .eq (f (v "inp") "stamp_mode") (.enumLit "StampMode" "Captured"))
          (.bin .or
            (.bin .ne (f (v "inp") "target_basis_id") (f (v "inp") "live_basis_id"))
            (.bin .ne (f (v "inp") "target_basis_epoch") (f (v "inp") "live_basis_epoch"))))
        (.listFold (f (v "inp") "set_facts") (f (v "inp") "facts") "acc" "spec"
          (.ifThenElse
            (.bin .and (f (v "spec") "bound_to_basis") (v "stale_captured"))
            (v "acc")
            (.letIn "pruned"
              (.listFilter (v "acc") "existing_slot"
                (.bin .ne (f (v "existing_slot") "name") (f (v "spec") "name")))
              (.listPush (v "pruned")
                (.structLit "FactSlot" [
                  ("name", f (v "spec") "name"),
                  ("bound_to_basis", f (v "spec") "bound_to_basis"),
                  ("basis_id", f (v "inp") "target_basis_id"),
                  ("basis_epoch", .some (f (v "inp") "target_basis_epoch")),
                  ("origin", v "target_origin")
                ]))))))
}

def fnPlanRenewalCandidates : KFnDecl := {
  name := "plan_renewal_candidates"
  doc := "Select renewal origin snapshot and list eligible active bound facts."
  paramStruct := "PlanRenewalInput"
  retTy := .struct "PlanRenewalOutput"
  body :=
    .letIn "use_pre_sync"
      (.bin .and
        (f (v "inp") "has_next_basis")
        (.bin .and
          (.bin .eq (f (v "inp") "pre_sync_basis_id") (f (v "inp") "captured_basis_id"))
          (.bin .and
            (.bin .eq (f (v "inp") "pre_sync_basis_epoch") (f (v "inp") "captured_basis_epoch"))
            (.bin .or
              (.bin .eq (f (v "inp") "working_basis_id") (f (v "inp") "next_basis_id"))
              (.bin .eq (f (v "inp") "working_basis_id") (f (v "inp") "pre_sync_basis_id"))))))
      (.letIn "origin"
        (.ifThenElse (v "use_pre_sync")
          (.enumLit "RenewalOrigin" "PreSync")
          (.enumLit "RenewalOrigin" "Working"))
        (.letIn "origin_basis_id"
          (.ifThenElse (v "use_pre_sync") (f (v "inp") "pre_sync_basis_id") (f (v "inp") "working_basis_id"))
          (.letIn "origin_basis_epoch"
            (.ifThenElse (v "use_pre_sync") (f (v "inp") "pre_sync_basis_epoch") (f (v "inp") "working_basis_epoch"))
            (.letIn "origin_facts"
              (.ifThenElse (v "use_pre_sync") (f (v "inp") "pre_sync_facts") (f (v "inp") "working_facts"))
              (.ifThenElse
                (.bin .eq (f (v "inp") "next_basis_id") (v "origin_basis_id"))
                (.structLit "PlanRenewalOutput" [
                  ("origin", v "origin"),
                  ("eligible_facts", .listEmpty .string)
                ])
                (.letIn "eligible"
                  (.listMap
                    (.listFilter (v "origin_facts") "slot"
                      (.bin .and
                        (isBoundSlotActiveExpr (v "origin_basis_id") (v "origin_basis_epoch") (v "slot"))
                        (.listContains (f (v "inp") "allow_fact_renewal") (f (v "slot") "name"))))
                    "elig_slot"
                    (f (v "elig_slot") "name"))
                  (.structLit "PlanRenewalOutput" [
                    ("origin", v "origin"),
                    ("eligible_facts", v "eligible")
                  ])))))))
}

def fnEvaluateCreate : KFnDecl := {
  name := "evaluate_create"
  doc := "Evaluate entity creation with idempotency and minted-basis fencing."
  paramStruct := "CreateEvalInput"
  retTy := .struct "CreateEvalOutput"
  body :=
    .matchOption (f (v "inp") "existing")
      (.matchOption (f (v "inp") "when_refusal")
        (.letIn "minted_mismatch"
          (.matchOption (f (v "inp") "minted_basis_id")
            (.litBool false)
            "mid"
            (.bin .ne (v "mid") (f (v "inp") "created_basis_id")))
          (.ifThenElse (v "minted_mismatch")
            (.structLit "CreateEvalOutput" [
              ("kind", .enumLit "CreateDecisionKind" "ConflictMintedBasisMismatch"),
              ("next_state", .none (.struct "BasisState")),
              ("matched_step", .none .string)
            ])
            (.letIn "initial_fact_slots"
              (.listMap (f (v "inp") "initial_facts") "spec"
                (.structLit "FactSlot" [
                  ("name", f (v "spec") "name"),
                  ("bound_to_basis", f (v "spec") "bound_to_basis"),
                  ("basis_id", f (v "inp") "created_basis_id"),
                  ("basis_epoch", .some (c "INITIAL_EPOCH")),
                  ("origin", .enumLit "FactOrigin" "SetNext")
                ]))
              (.letIn "next_ledger"
                (.call "append_ledger"
                  (.structLit "AppendLedgerInput" [
                    ("ledger", .listEmpty (.struct "LedgerEntry")),
                    ("commit_key", f (v "inp") "commit_key"),
                    ("step_name", f (v "inp") "step_name"),
                    ("max_entries", f (v "inp") "max_ledger_entries")
                  ]))
                (.letIn "created_state"
                  (.structLit "BasisState" [
                    ("revision", c "INITIAL_REVISION"),
                    ("phase", f (v "inp") "created_phase"),
                    ("basis_id", f (v "inp") "created_basis_id"),
                    ("basis_epoch", c "INITIAL_EPOCH"),
                    ("facts", v "initial_fact_slots"),
                    ("ledger", v "next_ledger"),
                    ("open_obls", f (v "inp") "initial_open_obls")
                  ])
                  (.structLit "CreateEvalOutput" [
                    ("kind", .enumLit "CreateDecisionKind" "CommitCreate"),
                    ("next_state", .some (v "created_state")),
                    ("matched_step", .none .string)
                  ]))))))
        "refusal"
        (.structLit "CreateEvalOutput" [
          ("kind", .enumLit "CreateDecisionKind" "Refused"),
          ("next_state", .none (.struct "BasisState")),
          ("matched_step", .none .string)
        ]))
      "cur"
      (.letIn "lk"
        (.call "lookup_ledger"
          (.structLit "LookupLedgerInput" [
            ("ledger", f (v "cur") "ledger"),
            ("commit_key", f (v "inp") "commit_key"),
            ("step_name", f (v "inp") "step_name")
          ]))
        (.matchEnum "LedgerLookupStatus" (f (v "lk") "status") [
          ("Replay",
            .structLit "CreateEvalOutput" [
              ("kind", .enumLit "CreateDecisionKind" "ReplayLedger"),
              ("next_state", .some (v "cur")),
              ("matched_step", f (v "lk") "matched_step")
            ]),
          ("OpMismatch",
            .structLit "CreateEvalOutput" [
              ("kind", .enumLit "CreateDecisionKind" "ConflictIdempotencyMismatch"),
              ("next_state", .some (v "cur")),
              ("matched_step", f (v "lk") "matched_step")
            ]),
          ("Absent",
            .structLit "CreateEvalOutput" [
              ("kind", .enumLit "CreateDecisionKind" "ConflictExists"),
              ("next_state", .some (v "cur")),
              ("matched_step", .none .string)
            ])
        ]))
}

@[simp] abbrev mkCaptureOut
    (kind : String)
    (persisted captured : KExpr)
    (entered : KExpr)
    (prePhase inFlightRev missing staleBasis matchedStep drifted : KExpr) : KExpr :=
  .structLit "CaptureEvalOutput" [
    ("kind", .enumLit "CaptureDecisionKind" kind),
    ("persisted_state", persisted),
    ("captured_state", captured),
    ("entered_in_flight", entered),
    ("pre_in_flight_phase", prePhase),
    ("in_flight_revision", inFlightRev),
    ("missing_fact", missing),
    ("missing_fact_stale_basis", staleBasis),
    ("matched_step", matchedStep),
    ("drifted", drifted)
  ]

def fnEvaluateCaptureFacts : KFnDecl := {
  name := "evaluate_capture_facts"
  doc := "Verify required facts and compute optional in-flight lock during capture."
  isPublic := false
  paramStruct := "CaptureFactsInput"
  retTy := .struct "CaptureEvalOutput"
  body :=
    .letIn "active_names"
      (.call "active_fact_names"
        (.structLit "ActiveFactsInput" [
          ("basis_id", f (f (v "inp") "synced") "basis_id"),
          ("basis_epoch", f (f (v "inp") "synced") "basis_epoch"),
          ("facts", f (f (v "inp") "synced") "facts")
        ]))
      (.matchOption
        (.listFind (f (f (v "inp") "req") "required_facts") "req_name"
          (.unary .not (.listContains (v "active_names") (v "req_name"))))
        (.matchOption (f (f (v "inp") "req") "in_flight_phase")
          (mkCaptureOut "Proceed"
            (.some (f (v "inp") "synced")) (.some (f (v "inp") "synced"))
            (.litBool false) (.none .string) (.none .int)
            (.none .string) (.none .string) (.none .string) (f (v "inp") "drifted"))
          "ifp"
          (.ifThenElse
            (.bin .ne (v "ifp") (f (f (v "inp") "synced") "phase"))
            (.letIn "next_rev"
              (.bin .add (f (f (v "inp") "synced") "revision") (c "ONE"))
              (.letIn "locked_state"
                (.structUpdate "BasisState" (f (v "inp") "synced") [
                  ("revision", v "next_rev"),
                  ("phase", v "ifp")
                ])
                (mkCaptureOut "Proceed"
                  (.some (v "locked_state")) (.some (f (v "inp") "synced"))
                  (.litBool true) (.some (f (f (v "inp") "synced") "phase")) (.some (v "next_rev"))
                  (.none .string) (.none .string) (.none .string) (f (v "inp") "drifted"))))
            (mkCaptureOut "Proceed"
              (.some (f (v "inp") "synced")) (.some (f (v "inp") "synced"))
              (.litBool false) (.none .string) (.none .int)
              (.none .string) (.none .string) (.none .string) (f (v "inp") "drifted"))))
        "missing"
        (.letIn "stale_basis"
          (.matchOption
            (.listFind (f (f (v "inp") "synced") "facts") "stale_slot"
              (.bin .eq (f (v "stale_slot") "name") (v "missing")))
            (.none .string)
            "found_slot"
            (.some (f (v "found_slot") "basis_id")))
          (mkCaptureOut "MissingFact"
            (.some (f (v "inp") "synced")) (.some (f (v "inp") "synced"))
            (.litBool false) (.none .string) (.none .int)
            (.some (v "missing")) (v "stale_basis") (.none .string) (f (v "inp") "drifted"))))
}

def fnEvaluateCaptureAbsent : KFnDecl := {
  name := "evaluate_capture_absent"
  doc := "Evaluate Stage 1 basis sync, drift policy, and phase guard on ledger miss."
  isPublic := false
  paramStruct := "CaptureAbsentInput"
  retTy := .struct "CaptureEvalOutput"
  body :=
    .letIn "obs_bid"
      (.matchOption (f (f (v "inp") "req") "observed_basis_id") (f (f (v "inp") "cur") "basis_id") "ob" (v "ob"))
      (.letIn "adv"
        (.call "advance_basis"
          (.structLit "AdvanceBasisInput" [
            ("basis_id", f (f (v "inp") "cur") "basis_id"),
            ("basis_epoch", f (f (v "inp") "cur") "basis_epoch"),
            ("facts", f (f (v "inp") "cur") "facts"),
            ("next_basis_id", v "obs_bid"),
            ("renewed_facts", .listEmpty .string)
          ]))
        (.letIn "drifted" (f (v "adv") "changed")
          (.letIn "synced"
            (.ifThenElse (v "drifted")
              (.structUpdate "BasisState" (f (v "inp") "cur") [
                ("revision", .bin .add (f (f (v "inp") "cur") "revision") (c "ONE")),
                ("basis_id", f (v "adv") "basis_id"),
                ("basis_epoch", f (v "adv") "basis_epoch"),
                ("facts", f (v "adv") "facts")
              ])
              (f (v "inp") "cur"))
            (.ifThenElse
              (.bin .and (v "drifted")
                (.bin .eq (f (f (v "inp") "req") "drift_policy") (.enumLit "DriftPolicy" "AbortOnDrift")))
              (mkCaptureOut "ConflictBasisChanged"
                (.some (v "synced")) (.some (v "synced"))
                (.litBool false) (.none .string) (.none .int)
                (.none .string) (.none .string) (.none .string) (.litBool true))
              (.ifThenElse
                (.unary .not (.listContains (f (f (v "inp") "req") "allowed_phases") (f (v "synced") "phase")))
                (mkCaptureOut "ConflictInvalidPhase"
                  (.some (v "synced")) (.some (v "synced"))
                  (.litBool false) (.none .string) (.none .int)
                  (.none .string) (.none .string) (.none .string) (v "drifted"))
                (.call "evaluate_capture_facts"
                  (.structLit "CaptureFactsInput" [
                    ("req", f (v "inp") "req"),
                    ("synced", v "synced"),
                    ("drifted", v "drifted")
                  ])))))))
}

def fnEvaluateCapture : KFnDecl := {
  name := "evaluate_capture"
  doc := "Evaluate Stage 1 capture guards, idempotency, drift, and lock entry."
  paramStruct := "CaptureEvalInput"
  retTy := .struct "CaptureEvalOutput"
  body :=
    .matchOption (f (v "inp") "existing")
      (mkCaptureOut "MissingEntity"
        (.none (.struct "BasisState")) (.none (.struct "BasisState"))
        (.litBool false) (.none .string) (.none .int)
        (.none .string) (.none .string) (.none .string) (.litBool false))
      "cur"
      (.letIn "lk"
        (.call "lookup_ledger"
          (.structLit "LookupLedgerInput" [
            ("ledger", f (v "cur") "ledger"),
            ("commit_key", f (v "inp") "commit_key"),
            ("step_name", f (v "inp") "step_name")
          ]))
        (.matchEnum "LedgerLookupStatus" (f (v "lk") "status") [
          ("Replay",
            mkCaptureOut "ReplayLedger"
              (.some (v "cur")) (.some (v "cur"))
              (.litBool false) (.none .string) (.none .int)
              (.none .string) (.none .string) (f (v "lk") "matched_step") (.litBool false)),
          ("OpMismatch",
            mkCaptureOut "ConflictIdempotencyMismatch"
              (.some (v "cur")) (.some (v "cur"))
              (.litBool false) (.none .string) (.none .int)
              (.none .string) (.none .string) (f (v "lk") "matched_step") (.litBool false)),
          ("Absent",
            .call "evaluate_capture_absent"
              (.structLit "CaptureAbsentInput" [
                ("req", v "inp"),
                ("cur", v "cur")
              ]))
        ]))
}

def fnEvaluateRestoreInFlight : KFnDecl := {
  name := "evaluate_restore_in_flight"
  doc := "Restore `pre_in_flight_phase` only when `in_flight_revision` still matches."
  paramStruct := "RestoreInFlightInput"
  retTy := .struct "RestoreInFlightOutput"
  body :=
    .matchOption (f (v "inp") "current")
      (.structLit "RestoreInFlightOutput" [
        ("next_state", .none (.struct "BasisState")),
        ("restored", .litBool false),
        ("drifted", .litBool false)
      ])
      "cur"
      (.letIn "owns_lock"
        (.matchOption (f (v "inp") "in_flight_phase")
          (.litBool false)
          "ifp"
          (.matchOption (f (v "inp") "in_flight_revision")
            (.litBool false)
            "irev"
            (.bin .and
              (.bin .eq (f (v "cur") "phase") (v "ifp"))
              (.bin .eq (f (v "cur") "revision") (v "irev")))))
        (.ifThenElse (.unary .not (v "owns_lock"))
          (.structLit "RestoreInFlightOutput" [
            ("next_state", .some (v "cur")),
            ("restored", .litBool false),
            ("drifted", .litBool false)
          ])
          (.matchOption (f (v "inp") "pre_in_flight_phase")
            (.structLit "RestoreInFlightOutput" [
              ("next_state", .some (v "cur")),
              ("restored", .litBool false),
              ("drifted", .litBool false)
            ])
            "pre_phase"
            (.letIn "obs_bid"
              (.matchOption (f (v "inp") "observed_basis_id") (f (v "cur") "basis_id") "ob" (v "ob"))
              (.letIn "adv"
                (.call "advance_basis"
                  (.structLit "AdvanceBasisInput" [
                    ("basis_id", f (v "cur") "basis_id"),
                    ("basis_epoch", f (v "cur") "basis_epoch"),
                    ("facts", f (v "cur") "facts"),
                    ("next_basis_id", v "obs_bid"),
                    ("renewed_facts", .listEmpty .string)
                  ]))
                (.letIn "synced"
                  (.ifThenElse (f (v "adv") "changed")
                    (.structUpdate "BasisState" (v "cur") [
                      ("revision", .bin .add (f (v "cur") "revision") (c "ONE")),
                      ("basis_id", f (v "adv") "basis_id"),
                      ("basis_epoch", f (v "adv") "basis_epoch"),
                      ("facts", f (v "adv") "facts")
                    ])
                    (v "cur"))
                  (.letIn "restored_state"
                    (.structUpdate "BasisState" (v "synced") [
                      ("revision", .bin .add (f (v "synced") "revision") (c "ONE")),
                      ("phase", v "pre_phase")
                    ])
                    (.structLit "RestoreInFlightOutput" [
                      ("next_state", .some (v "restored_state")),
                      ("restored", .litBool true),
                      ("drifted", f (v "adv") "changed")
                    ]))))))))
}

@[simp] abbrev mkFenceOut
    (kind : String)
    (working preSync abortState : KExpr)
    (drifted didProj projChanged : KExpr)
    (missing staleBasis matchedStep : KExpr) : KExpr :=
  .structLit "FenceApplyOutput" [
    ("kind", .enumLit "FenceDecisionKind" kind),
    ("working_state", working),
    ("pre_sync_state", preSync),
    ("abort_state", abortState),
    ("drifted", drifted),
    ("did_speculative_projection", didProj),
    ("projected_basis_changed", projChanged),
    ("missing_fact", missing),
    ("missing_fact_stale_basis", staleBasis),
    ("matched_step", matchedStep)
  ]

def fnFenceRollbackBase : KFnDecl := {
  name := "fence_rollback_base"
  doc := "Release the in-flight lock when this worker still owns its revision."
  isPublic := false
  paramStruct := "FenceRollbackInput"
  retTy := .struct "BasisState"
  body :=
    .letIn "owns_lock"
      (.matchOption (f (f (v "inp") "req") "in_flight_phase")
        (.litBool false)
        "ifp"
        (.matchOption (f (f (v "inp") "req") "in_flight_revision")
          (.litBool false)
          "irev"
          (.bin .and
            (.bin .eq (f (f (v "inp") "cur") "phase") (v "ifp"))
            (.bin .eq (f (f (v "inp") "cur") "revision") (v "irev")))))
      (.ifThenElse (v "owns_lock")
        (.matchOption (f (f (v "inp") "req") "pre_in_flight_phase")
          (f (v "inp") "cur")
          "pre_phase"
          (.structUpdate "BasisState" (f (v "inp") "cur") [
            ("revision", .bin .add (f (f (v "inp") "cur") "revision") (c "ONE")),
            ("phase", v "pre_phase")
          ]))
        (f (v "inp") "cur"))
}

def fnFencePreSync : KFnDecl := {
  name := "fence_pre_sync"
  doc := "Apply optional speculative projection before observing live basis state."
  isPublic := false
  paramStruct := "FencePreSyncInput"
  retTy := .struct "BasisState"
  body :=
    .matchOption (f (f (v "inp") "req") "projected_basis_id")
      (f (v "inp") "rollback_base")
      "proj_bid"
      (.letIn "proj_adv"
        (.call "advance_basis"
          (.structLit "AdvanceBasisInput" [
            ("basis_id", f (f (v "inp") "rollback_base") "basis_id"),
            ("basis_epoch", f (f (v "inp") "rollback_base") "basis_epoch"),
            ("facts", f (f (v "inp") "rollback_base") "facts"),
            ("next_basis_id", v "proj_bid"),
            ("renewed_facts", f (f (v "inp") "req") "projected_renewed_facts")
          ]))
        (.letIn "proj_facts"
          (.call "stamp_fact_slots"
            (.structLit "StampFactsInput" [
              ("facts", f (v "proj_adv") "facts"),
              ("set_facts", f (f (v "inp") "req") "projected_set_facts"),
              ("stamp_mode", .enumLit "StampMode" "Next"),
              ("target_basis_id", f (v "proj_adv") "basis_id"),
              ("target_basis_epoch", f (v "proj_adv") "basis_epoch"),
              ("live_basis_id", f (v "proj_adv") "basis_id"),
              ("live_basis_epoch", f (v "proj_adv") "basis_epoch")
            ]))
          (.structUpdate "BasisState" (f (v "inp") "rollback_base") [
            ("revision", .bin .add (f (f (v "inp") "rollback_base") "revision") (c "ONE")),
            ("basis_id", f (v "proj_adv") "basis_id"),
            ("basis_epoch", f (v "proj_adv") "basis_epoch"),
            ("facts", v "proj_facts")
          ])))
}

def fnFenceAbortState : KFnDecl := {
  name := "fence_abort_state"
  doc := "Compute speculation-free abort state while preserving genuine live drift."
  isPublic := false
  paramStruct := "FenceAbortInput"
  retTy := .struct "BasisState"
  body :=
    .ifThenElse (.unary .not (f (v "inp") "did_proj"))
      (f (v "inp") "working")
      (.ifThenElse (.unary .not (f (v "inp") "drifted"))
        (f (v "inp") "rollback_base")
        (.letIn "live_adv"
          (.call "advance_basis"
            (.structLit "AdvanceBasisInput" [
              ("basis_id", f (f (v "inp") "rollback_base") "basis_id"),
              ("basis_epoch", f (f (v "inp") "rollback_base") "basis_epoch"),
              ("facts", f (f (v "inp") "rollback_base") "facts"),
              ("next_basis_id", f (f (v "inp") "working") "basis_id"),
              ("renewed_facts", .listEmpty .string)
            ]))
          (.structUpdate "BasisState" (f (v "inp") "rollback_base") [
            ("revision", .bin .add (f (f (v "inp") "rollback_base") "revision") (c "ONE")),
            ("basis_id", f (v "live_adv") "basis_id"),
            ("basis_epoch", f (v "live_adv") "basis_epoch"),
            ("facts", f (v "live_adv") "facts")
          ])))
}

def fnFencePostSync : KFnDecl := {
  name := "fence_post_sync"
  doc := "Check drift policy, allowed phases, and required facts at live fence."
  isPublic := false
  paramStruct := "FencePostSyncInput"
  retTy := .struct "FenceApplyOutput"
  body :=
    .ifThenElse
      (.bin .and
        (.bin .eq (f (f (v "inp") "req") "drift_policy") (.enumLit "DriftPolicy" "AbortOnDrift"))
        (.bin .or (f (v "inp") "drifted")
          (.bin .or
            (.bin .ne (f (f (v "inp") "working") "basis_id") (f (v "inp") "expected_bid"))
            (.bin .ne (f (f (v "inp") "working") "basis_epoch") (f (v "inp") "expected_epoch")))))
      (mkFenceOut "ConflictBasisChanged"
        (.some (f (v "inp") "working")) (.some (f (v "inp") "pre_sync")) (.some (f (v "inp") "abort_state"))
        (f (v "inp") "drifted") (f (v "inp") "did_proj") (f (v "inp") "proj_changed")
        (.none .string) (.none .string) (.none .string))
      (.ifThenElse
        (.unary .not (.listContains (f (f (v "inp") "req") "allowed_phases") (f (f (v "inp") "working") "phase")))
        (mkFenceOut "ConflictInvalidPhase"
          (.some (f (v "inp") "working")) (.some (f (v "inp") "pre_sync")) (.some (f (v "inp") "abort_state"))
          (f (v "inp") "drifted") (f (v "inp") "did_proj") (f (v "inp") "proj_changed")
          (.none .string) (.none .string) (.none .string))
        (.letIn "active_names"
          (.call "active_fact_names"
            (.structLit "ActiveFactsInput" [
              ("basis_id", f (f (v "inp") "working") "basis_id"),
              ("basis_epoch", f (f (v "inp") "working") "basis_epoch"),
              ("facts", f (f (v "inp") "working") "facts")
            ]))
          (.matchOption
            (.listFind (f (f (v "inp") "req") "required_facts") "req_name"
              (.unary .not (.listContains (v "active_names") (v "req_name"))))
            (mkFenceOut "ReadyToApply"
              (.some (f (v "inp") "working")) (.some (f (v "inp") "pre_sync")) (.some (f (v "inp") "abort_state"))
              (f (v "inp") "drifted") (f (v "inp") "did_proj") (f (v "inp") "proj_changed")
              (.none .string) (.none .string) (.none .string))
            "missing"
            (.letIn "stale_basis"
              (.matchOption
                (.listFind (f (f (v "inp") "working") "facts") "stale_slot"
                  (.bin .eq (f (v "stale_slot") "name") (v "missing")))
                (.none .string)
                "found_slot"
                (.some (f (v "found_slot") "basis_id")))
              (mkFenceOut "MissingFact"
                (.some (f (v "inp") "working")) (.some (f (v "inp") "pre_sync")) (.some (f (v "inp") "abort_state"))
                (f (v "inp") "drifted") (f (v "inp") "did_proj") (f (v "inp") "proj_changed")
                (.some (v "missing")) (v "stale_basis") (.none .string))))))
}

def fnFenceAbsent : KFnDecl := {
  name := "fence_absent"
  doc := "Evaluate Stage 3 projection, observation sync, and post-sync guards."
  isPublic := false
  paramStruct := "FenceAbsentInput"
  retTy := .struct "FenceApplyOutput"
  body :=
    .letIn "store_drifted"
      (.bin .or
        (.bin .ne (f (f (v "inp") "rollback_base") "basis_id") (f (f (v "inp") "req") "captured_basis_id"))
        (.bin .ne (f (f (v "inp") "rollback_base") "basis_epoch") (f (f (v "inp") "req") "captured_basis_epoch")))
      (.ifThenElse
        (.bin .and
          (.bin .eq (f (f (v "inp") "req") "drift_policy") (.enumLit "DriftPolicy" "AbortOnDrift"))
          (v "store_drifted"))
        (mkFenceOut "ConflictBasisChanged"
          (.some (f (v "inp") "rollback_base")) (.some (f (v "inp") "rollback_base")) (.some (f (v "inp") "rollback_base"))
          (.litBool true) (.litBool false) (.litBool false)
          (.none .string) (.none .string) (.none .string))
        (.letIn "did_proj"
          (.matchOption (f (f (v "inp") "req") "projected_basis_id") (.litBool false) "pb_flag" (.litBool true))
          (.letIn "pre_sync"
            (.call "fence_pre_sync"
              (.structLit "FencePreSyncInput" [
                ("req", f (v "inp") "req"),
                ("rollback_base", f (v "inp") "rollback_base")
              ]))
            (.letIn "proj_changed"
              (.bin .and (v "did_proj")
                (.bin .ne (f (v "pre_sync") "basis_id") (f (f (v "inp") "rollback_base") "basis_id")))
              (.letIn "expected_bid"
                (.ifThenElse (v "did_proj") (f (v "pre_sync") "basis_id") (f (f (v "inp") "req") "captured_basis_id"))
                (.letIn "expected_epoch"
                  (.ifThenElse (v "did_proj") (f (v "pre_sync") "basis_epoch") (f (f (v "inp") "req") "captured_basis_epoch"))
                  (.letIn "obs_bid"
                    (.matchOption (f (f (v "inp") "req") "observed_basis_id") (f (v "pre_sync") "basis_id") "ob" (v "ob"))
                    (.letIn "sync_adv"
                      (.call "advance_basis"
                        (.structLit "AdvanceBasisInput" [
                          ("basis_id", f (v "pre_sync") "basis_id"),
                          ("basis_epoch", f (v "pre_sync") "basis_epoch"),
                          ("facts", f (v "pre_sync") "facts"),
                          ("next_basis_id", v "obs_bid"),
                          ("renewed_facts", .listEmpty .string)
                        ]))
                      (.letIn "drifted" (f (v "sync_adv") "changed")
                        (.letIn "working"
                          (.ifThenElse (v "drifted")
                            (.structUpdate "BasisState" (v "pre_sync") [
                              ("revision", .bin .add (f (v "pre_sync") "revision") (c "ONE")),
                              ("basis_id", f (v "sync_adv") "basis_id"),
                              ("basis_epoch", f (v "sync_adv") "basis_epoch"),
                              ("facts", f (v "sync_adv") "facts")
                            ])
                            (v "pre_sync"))
                          (.letIn "abort_state"
                            (.call "fence_abort_state"
                              (.structLit "FenceAbortInput" [
                                ("rollback_base", f (v "inp") "rollback_base"),
                                ("working", v "working"),
                                ("did_proj", v "did_proj"),
                                ("drifted", v "drifted")
                              ]))
                            (.call "fence_post_sync"
                              (.structLit "FencePostSyncInput" [
                                ("req", f (v "inp") "req"),
                                ("pre_sync", v "pre_sync"),
                                ("working", v "working"),
                                ("abort_state", v "abort_state"),
                                ("expected_bid", v "expected_bid"),
                                ("expected_epoch", v "expected_epoch"),
                                ("did_proj", v "did_proj"),
                                ("proj_changed", v "proj_changed"),
                                ("drifted", v "drifted")
                              ])))))))))))))
}

def fnEvaluateFenceApply : KFnDecl := {
  name := "evaluate_fence_apply"
  doc := "Evaluate Stage 3 live commit fence with speculation-isolated rollback."
  paramStruct := "FenceApplyInput"
  retTy := .struct "FenceApplyOutput"
  body :=
    .matchOption (f (v "inp") "existing")
      (mkFenceOut "MissingEntity"
        (.none (.struct "BasisState")) (.none (.struct "BasisState")) (.none (.struct "BasisState"))
        (.litBool false) (.litBool false) (.litBool false)
        (.none .string) (.none .string) (.none .string))
      "cur"
      (.letIn "rollback_base"
        (.call "fence_rollback_base"
          (.structLit "FenceRollbackInput" [
            ("req", v "inp"),
            ("cur", v "cur")
          ]))
        (.letIn "lk"
          (.call "lookup_ledger"
            (.structLit "LookupLedgerInput" [
              ("ledger", f (v "cur") "ledger"),
              ("commit_key", f (v "inp") "commit_key"),
              ("step_name", f (v "inp") "step_name")
            ]))
          (.matchEnum "LedgerLookupStatus" (f (v "lk") "status") [
            ("Replay",
              mkFenceOut "ReplayAndCompensate"
                (.some (v "cur")) (.some (v "cur")) (.some (v "cur"))
                (.litBool false) (.litBool false) (.litBool false)
                (.none .string) (.none .string) (f (v "lk") "matched_step")),
            ("OpMismatch",
              mkFenceOut "ConflictIdempotencyMismatch"
                (.some (v "rollback_base")) (.some (v "rollback_base")) (.some (v "rollback_base"))
                (.litBool false) (.litBool false) (.litBool false)
                (.none .string) (.none .string) (f (v "lk") "matched_step")),
            ("Absent",
              .call "fence_absent"
                (.structLit "FenceAbsentInput" [
                  ("req", v "inp"),
                  ("rollback_base", v "rollback_base")
                ]))
          ])))
}

def fnCommitBuildFacts : KFnDecl := {
  name := "commit_build_facts"
  doc := "Advance basis, revoke invalidated facts, and stamp new commit facts."
  isPublic := false
  paramStruct := "CommitFactsInput"
  retTy := .struct "CommitFactsOutput"
  body :=
    .letIn "adv"
      (.call "advance_basis"
        (.structLit "AdvanceBasisInput" [
          ("basis_id", f (f (v "inp") "origin_state") "basis_id"),
          ("basis_epoch", f (f (v "inp") "origin_state") "basis_epoch"),
          ("facts", f (f (v "inp") "origin_state") "facts"),
          ("next_basis_id", f (v "inp") "resolved_basis_id"),
          ("renewed_facts", f (f (v "inp") "req") "renewed_facts")
        ]))
      (.letIn "basis_advanced"
        (.bin .or (f (v "adv") "changed")
          (.bin .or (f (f (v "inp") "req") "projected_basis_changed") (f (f (v "inp") "req") "drifted")))
        (.letIn "post_adv_epoch"
          (.bin .max (f (v "adv") "basis_epoch") (f (f (f (v "inp") "req") "working_state") "basis_epoch"))
          (.letIn "norm_facts"
            (.listMap (f (v "adv") "facts") "nslot"
              (.ifThenElse
                (.bin .eq (f (v "nslot") "origin") (.enumLit "FactOrigin" "Renewed"))
                (.structUpdate "FactSlot" (v "nslot") [
                  ("basis_epoch", .some (v "post_adv_epoch"))
                ])
                (v "nslot")))
            (.letIn "rev"
              (.call "revoke_facts"
                (.structLit "RevokeFactsInput" [
                  ("basis_id", f (v "inp") "resolved_basis_id"),
                  ("basis_epoch", v "post_adv_epoch"),
                  ("facts", v "norm_facts"),
                  ("basis_already_advanced", v "basis_advanced"),
                  ("revoke_specs", f (f (v "inp") "req") "revoke_specs")
                ]))
              (.letIn "target_bid"
                (.matchEnum "StampMode" (f (f (v "inp") "req") "stamp_mode") [
                  ("Captured", f (f (v "inp") "req") "captured_basis_id"),
                  ("Next", f (v "inp") "resolved_basis_id")
                ])
                (.letIn "target_epoch"
                  (.matchEnum "StampMode" (f (f (v "inp") "req") "stamp_mode") [
                    ("Captured", f (f (v "inp") "req") "captured_basis_epoch"),
                    ("Next", f (v "rev") "basis_epoch")
                  ])
                  (.letIn "final_facts"
                    (.call "stamp_fact_slots"
                      (.structLit "StampFactsInput" [
                        ("facts", f (v "rev") "facts"),
                        ("set_facts", f (f (v "inp") "req") "set_facts"),
                        ("stamp_mode", f (f (v "inp") "req") "stamp_mode"),
                        ("target_basis_id", v "target_bid"),
                        ("target_basis_epoch", v "target_epoch"),
                        ("live_basis_id", f (v "inp") "resolved_basis_id"),
                        ("live_basis_epoch", f (v "rev") "basis_epoch")
                      ]))
                    (.structLit "CommitFactsOutput" [
                      ("basis_epoch", f (v "rev") "basis_epoch"),
                      ("facts", v "final_facts")
                    ]))))))))
}

def fnConsumeObls : KFnDecl := {
  name := "consume_obls"
  doc := "Consume linear obligation tokens, failing closed on the first absent token."
  isPublic := false
  paramStruct := "ConsumeOblsInput"
  retTy := .struct "ConsumeOblsOutput"
  body :=
    .listFold (f (v "inp") "consume_obls")
      (.structLit "ConsumeOblsOutput" [
        ("remaining_obls", f (v "inp") "open_obls"),
        ("missing_obl", .none .string)
      ])
      "obl_acc" "obl"
      (.matchOption (f (v "obl_acc") "missing_obl")
        (.ifThenElse
          (.listContains (f (v "obl_acc") "remaining_obls") (v "obl"))
          (.structLit "ConsumeOblsOutput" [
            ("remaining_obls",
              .listRemoveFirstWhere (f (v "obl_acc") "remaining_obls") "cur_obl"
                (.bin .eq (v "cur_obl") (v "obl"))),
            ("missing_obl", .none .string)
          ])
          (.structLit "ConsumeOblsOutput" [
            ("remaining_obls", f (v "obl_acc") "remaining_obls"),
            ("missing_obl", .some (v "obl"))
          ]))
        "already_missing"
        (v "obl_acc"))
}

def fnCommitApplyAbsent : KFnDecl := {
  name := "commit_apply_absent"
  doc := "Compute final committed state after verifying the idempotency key is absent."
  isPublic := false
  paramStruct := "CommitApplyInput"
  retTy := .struct "CommitApplyOutput"
  body :=
    .letIn "obl_res"
      (.call "consume_obls"
        (.structLit "ConsumeOblsInput" [
          ("open_obls", f (f (v "inp") "working_state") "open_obls"),
          ("consume_obls", f (v "inp") "consume_obls")
        ]))
      (.matchOption (f (v "obl_res") "missing_obl")
        (.letIn "resolved_phase"
          (.matchOption (f (v "inp") "next_phase") (f (f (v "inp") "working_state") "phase") "np" (v "np"))
          (.letIn "has_next_basis"
            (.matchOption (f (v "inp") "next_basis_id") (.litBool false) "nb_flag" (.litBool true))
            (.letIn "resolved_basis_id"
              (.matchOption (f (v "inp") "next_basis_id") (f (f (v "inp") "working_state") "basis_id") "nb" (v "nb"))
              (.letIn "use_pre_sync"
                (.bin .and (v "has_next_basis")
                  (.bin .and
                    (.bin .eq (f (f (v "inp") "pre_sync_state") "basis_id") (f (v "inp") "captured_basis_id"))
                    (.bin .and
                      (.bin .eq (f (f (v "inp") "pre_sync_state") "basis_epoch") (f (v "inp") "captured_basis_epoch"))
                      (.bin .or
                        (.bin .eq (f (f (v "inp") "working_state") "basis_id") (v "resolved_basis_id"))
                        (.bin .eq (f (f (v "inp") "working_state") "basis_id") (f (f (v "inp") "pre_sync_state") "basis_id"))))))
                (.letIn "origin_kind"
                  (.ifThenElse (v "use_pre_sync")
                    (.enumLit "RenewalOrigin" "PreSync")
                    (.enumLit "RenewalOrigin" "Working"))
                  (.letIn "origin_state"
                    (.ifThenElse (v "use_pre_sync") (f (v "inp") "pre_sync_state") (f (v "inp") "working_state"))
                    (.letIn "fact_out"
                      (.call "commit_build_facts"
                        (.structLit "CommitFactsInput" [
                          ("req", v "inp"),
                          ("origin_state", v "origin_state"),
                          ("resolved_basis_id", v "resolved_basis_id")
                        ]))
                      (.letIn "next_obls"
                        (.listConcat (f (v "inp") "acquire_obls") (f (v "obl_res") "remaining_obls"))
                        (.letIn "next_ledger"
                          (.call "append_ledger"
                            (.structLit "AppendLedgerInput" [
                              ("ledger", f (f (v "inp") "working_state") "ledger"),
                              ("commit_key", f (v "inp") "commit_key"),
                              ("step_name", f (v "inp") "step_name"),
                              ("max_entries", f (v "inp") "max_ledger_entries")
                            ]))
                          (.letIn "committed"
                            (.structLit "BasisState" [
                              ("revision", .bin .add (f (f (v "inp") "working_state") "revision") (c "ONE")),
                              ("phase", v "resolved_phase"),
                              ("basis_id", v "resolved_basis_id"),
                              ("basis_epoch", f (v "fact_out") "basis_epoch"),
                              ("facts", f (v "fact_out") "facts"),
                              ("ledger", v "next_ledger"),
                              ("open_obls", v "next_obls")
                            ])
                            (.structLit "CommitApplyOutput" [
                              ("kind", .enumLit "CommitDecisionKind" "Committed"),
                              ("committed_state", v "committed"),
                              ("renewal_origin", v "origin_kind"),
                              ("matched_step", .none .string),
                              ("missing_obl", .none .string)
                            ])))))))))))
        "missing"
        (.structLit "CommitApplyOutput" [
          ("kind", .enumLit "CommitDecisionKind" "MissingObligation"),
          ("committed_state", f (v "inp") "working_state"),
          ("renewal_origin", .enumLit "RenewalOrigin" "Working"),
          ("matched_step", .none .string),
          ("missing_obl", .some (v "missing"))
        ]))
}

def fnEvaluateCommitApply : KFnDecl := {
  name := "evaluate_commit_apply"
  doc := "Compute final committed state with renewals, revocations, obls, and ledger."
  paramStruct := "CommitApplyInput"
  retTy := .struct "CommitApplyOutput"
  body :=
    .letIn "lk"
      (.call "lookup_ledger"
        (.structLit "LookupLedgerInput" [
          ("ledger", f (f (v "inp") "working_state") "ledger"),
          ("commit_key", f (v "inp") "commit_key"),
          ("step_name", f (v "inp") "step_name")
        ]))
      (.matchEnum "LedgerLookupStatus" (f (v "lk") "status") [
        ("Replay",
          .structLit "CommitApplyOutput" [
            ("kind", .enumLit "CommitDecisionKind" "ReplayAndCompensate"),
            ("committed_state", f (v "inp") "working_state"),
            ("renewal_origin", .enumLit "RenewalOrigin" "Working"),
            ("matched_step", f (v "lk") "matched_step"),
            ("missing_obl", .none .string)
          ]),
        ("OpMismatch",
          .structLit "CommitApplyOutput" [
            ("kind", .enumLit "CommitDecisionKind" "ConflictIdempotencyMismatch"),
            ("committed_state", f (v "inp") "working_state"),
            ("renewal_origin", .enumLit "RenewalOrigin" "Working"),
            ("matched_step", f (v "lk") "matched_step"),
            ("missing_obl", .none .string)
          ]),
        ("Absent",
          .call "commit_apply_absent" (v "inp"))
      ])
}

def fnEvaluateAbandon : KFnDecl := {
  name := "evaluate_abandon"
  doc := "Abandon an entity, draining open obligations and bumping revision."
  paramStruct := "AbandonEvalInput"
  retTy := .struct "AbandonEvalOutput"
  body :=
    .matchOption (f (v "inp") "current")
      (.structLit "AbandonEvalOutput" [
        ("next_state", .none (.struct "BasisState")),
        ("discharged_obls", .listEmpty .string),
        ("abandoned", .litBool false)
      ])
      "cur"
      (.letIn "abandoned_state"
        (.structUpdate "BasisState" (v "cur") [
          ("revision", .bin .add (f (v "cur") "revision") (c "ONE")),
          ("phase", f (v "inp") "terminal_phase"),
          ("open_obls", .listEmpty .string)
        ])
        (.structLit "AbandonEvalOutput" [
          ("next_state", .some (v "abandoned_state")),
          ("discharged_obls", f (v "cur") "open_obls"),
          ("abandoned", .litBool true)
        ]))
}

def basisModule : KModule := {
  name := "basis_kernel"
  doc := "Verified basis-fenced concurrent server protocol kernel."
  consts := basisConsts
  enums := basisEnums
  structs := basisStructs
  fns := [
    fnActiveFactNames,
    fnLookupLedger,
    fnAppendLedger,
    fnAdvanceBasis,
    fnRevokeFacts,
    fnStampFactSlots,
    fnPlanRenewalCandidates,
    fnEvaluateCreate,
    fnEvaluateCaptureFacts,
    fnEvaluateCaptureAbsent,
    fnEvaluateCapture,
    fnEvaluateRestoreInFlight,
    fnFenceRollbackBase,
    fnFencePreSync,
    fnFenceAbortState,
    fnFencePostSync,
    fnFenceAbsent,
    fnEvaluateFenceApply,
    fnCommitBuildFacts,
    fnConsumeObls,
    fnCommitApplyAbsent,
    fnEvaluateCommitApply,
    fnEvaluateAbandon
  ]
}

private def basisEnumNames : List String := basisEnums.reverse.map (·.name)
private def basisStructNames : List String := basisStructs.reverse.map (·.name)

private def fnsPrefix (n : Nat) : List KFnDecl :=
  (basisModule.fns.take n).reverse

section StaticCheck
set_option maxRecDepth 4096

private theorem basisModule_header_ok :
    checkModuleHeader basisModule = .ok (basisEnumNames, basisStructNames) := rfl

private theorem check_fn0 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 0) fnActiveFactNames = .ok () := rfl
private theorem check_fn1 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 1) fnLookupLedger = .ok () := rfl
private theorem check_fn2 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 2) fnAppendLedger = .ok () := rfl
private theorem check_fn3 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 3) fnAdvanceBasis = .ok () := rfl
private theorem check_fn4 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 4) fnRevokeFacts = .ok () := rfl
private theorem check_fn5 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 5) fnStampFactSlots = .ok () := rfl
private theorem check_fn6 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 6) fnPlanRenewalCandidates = .ok () := rfl
private theorem check_fn7 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 7) fnEvaluateCreate = .ok () := rfl
private theorem check_fn8 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 8) fnEvaluateCaptureFacts = .ok () := rfl
private theorem check_fn9 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 9) fnEvaluateCaptureAbsent = .ok () := rfl
private theorem check_fn10 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 10) fnEvaluateCapture = .ok () := rfl
private theorem check_fn11 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 11) fnEvaluateRestoreInFlight = .ok () := rfl
private theorem check_fn12 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 12) fnFenceRollbackBase = .ok () := rfl
private theorem check_fn13 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 13) fnFencePreSync = .ok () := rfl
private theorem check_fn14 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 14) fnFenceAbortState = .ok () := rfl
private theorem check_fn15 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 15) fnFencePostSync = .ok () := rfl
private theorem check_fn16 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 16) fnFenceAbsent = .ok () := rfl
private theorem check_fn17 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 17) fnEvaluateFenceApply = .ok () := rfl
private theorem check_fn18 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 18) fnCommitBuildFacts = .ok () := rfl
private theorem check_fn19 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 19) fnConsumeObls = .ok () := rfl
private theorem check_fn20 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 20) fnCommitApplyAbsent = .ok () := rfl
private theorem check_fn21 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 21) fnEvaluateCommitApply = .ok () := rfl
private theorem check_fn22 : checkOneFn basisModule basisEnumNames basisStructNames (fnsPrefix 22) fnEvaluateAbandon = .ok () := rfl

end StaticCheck

private theorem checkFnList_step (m : KModule) (es ss : List String) (acc : List KFnDecl)
    (fn : KFnDecl) (rest : List KFnDecl)
    (h1 : checkOneFn m es ss acc fn = .ok ())
    (h2 : checkFnList m es ss (fn :: acc) rest = .ok ()) :
    checkFnList m es ss acc (fn :: rest) = .ok () := by
  simp [checkFnList, h1, h2]

/-- Compile-time static verification that `basisModule` satisfies every `KernelIR.Check` invariant. -/
theorem basisModule_valid : checkModule basisModule = .ok () := by
  unfold checkModule
  rw [basisModule_header_ok]
  change checkFnList basisModule basisEnumNames basisStructNames (fnsPrefix 0) [
    fnActiveFactNames, fnLookupLedger, fnAppendLedger, fnAdvanceBasis, fnRevokeFacts,
    fnStampFactSlots, fnPlanRenewalCandidates, fnEvaluateCreate, fnEvaluateCaptureFacts,
    fnEvaluateCaptureAbsent, fnEvaluateCapture, fnEvaluateRestoreInFlight, fnFenceRollbackBase,
    fnFencePreSync, fnFenceAbortState, fnFencePostSync, fnFenceAbsent, fnEvaluateFenceApply,
    fnCommitBuildFacts, fnConsumeObls, fnCommitApplyAbsent, fnEvaluateCommitApply, fnEvaluateAbandon
  ] = .ok ()
  refine checkFnList_step _ _ _ _ _ _ check_fn0 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn1 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn2 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn3 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn4 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn5 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn6 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn7 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn8 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn9 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn10 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn11 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn12 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn13 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn14 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn15 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn16 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn17 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn18 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn19 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn20 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn21 ?_
  exact checkFnList_step _ _ _ _ _ _ check_fn22 rfl

end TypedEndpoints.Kernels.BasisKernelIR
