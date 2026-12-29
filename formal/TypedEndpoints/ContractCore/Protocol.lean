/-! # ContractCore.Protocol — 2-Party Label-Dependent Protocol Automaton, Linear Obligations & Idempotent Ledger

Pure computable Lean 4 formalization of the idealized atomic behavioral core:
- Unifies stateless HTTP endpoints (`Phase = Unit`, `Obl = Empty`), SSE streams,
  pagination, OAuth linear protocols (`singleUse`, `revoking`, `onAbandon`),
  and server split-phase workflows (`compensate`) into ONE 2-party automaton.
- Separates unrestricted (`un`) observable phases/receipts (indexing legal next
  operations per Niu–Spivak Remark 4.20 & Thiemann–Vasconcelos LDST) from
  linear (`lin`) obligations that cannot be replayed or silently leaked.
- Includes an **Idempotent Commit Ledger** (fixing the post-commit retry conflict
  gap in `src/protocol/server.ts`), proving:
  - **Theorem 8a (`singleUse_cannot_spend_twice`):** A consumed linear obligation
    cannot be spent twice without explicit re-acquisition.
  - **Theorem 8b (`idempotent_retry_exact_replay`):** Retrying an already-committed
    `CommitKey` replays the exact original `Receipt` and leaves `(phase, openObls, ledger)`
    bit-for-bit unchanged.
  - **Theorem 8c (`abandon_drains_all_obligations`):** Executing the teardown
    discharge reaches a cleanly closed state (`openObls = []`).
-/

namespace TypedEndpoints.ContractCore

/-- One step specification in a 2-party protocol automaton. -/
structure StepSpec (Phase Op Receipt Obl : Type) where
  op : Op
  fromPhases : List Phase
  toPhase : Phase
  /-- Linear obligations required and consumed atomically by this step (`singleUse`). -/
  consumes : List Obl := []
  /-- Linear obligations newly opened by this step (must be consumed or compensated). -/
  acquires : List Obl := []
  /-- Deterministic receipt emitted on commit. -/
  receipt : Phase → Receipt

/-- Idealized atomic state of one correlated protocol session.
    Ledger entries are keyed by `(CommitKey × Op)` so a different operation
    cannot hijack an earlier operation's idempotency key! -/
structure ProtoState (Phase Op CommitKey Receipt Obl : Type) where
  phase : Phase
  openObls : List Obl
  ledger : List ((CommitKey × Op) × Receipt)
  deriving DecidableEq, Repr, BEq

inductive ProtoErr where
  | invalidPhase
  | missingObligation
  | idempotencyKeyOpMismatch
  deriving DecidableEq, Repr, BEq

/-- Remove the first occurrence of `x` from `xs`; returns `none` if absent (linear spend!). -/
def spendOne {α : Type} [BEq α] (x : α) : List α → Option (List α)
  | [] => none
  | y :: rest =>
    if y == x then some rest
    else (spendOne x rest).map (y :: ·)

/-- Spend every linear obligation in `req` (each must be present with sufficient multiplicity). -/
def spendAll {α : Type} [BEq α] : List α → List α → Option (List α)
  | [], pool => some pool
  | r :: rs, pool =>
    match spendOne r pool with
    | none => none
    | some pool' => spendAll rs pool'

/-- Execute a protocol step with an idempotency key `key`:
    - If `(key, step.op)` is already in `st.ledger`, replay the committed receipt
      verbatim without mutating `phase`, `openObls`, or `ledger`!
    - If `key` was previously committed under a DIFFERENT operation `op' ≠ step.op`,
      fail closed with `ProtoErr.idempotencyKeyOpMismatch`!
    - Otherwise verify `st.phase ∈ step.fromPhases`, linearly spend `step.consumes`,
      add `step.acquires`, advance to `step.toPhase`, and record `((key, step.op), receipt)`. -/
def execStep {Phase Op CommitKey Receipt Obl : Type}
    [BEq Phase] [BEq Op] [BEq CommitKey] [BEq Obl]
    (step : StepSpec Phase Op Receipt Obl)
    (key : CommitKey)
    (st : ProtoState Phase Op CommitKey Receipt Obl) :
    Except ProtoErr (Receipt × ProtoState Phase Op CommitKey Receipt Obl) :=
  match st.ledger.find? (fun p => p.1.1 == key) with
  | some ((_, savedOp), savedReceipt) =>
    if savedOp == step.op then
      .ok (savedReceipt, st)
    else
      .error .idempotencyKeyOpMismatch
  | none =>
    if !(step.fromPhases.any (· == st.phase)) then
      .error .invalidPhase
    else
      match spendAll step.consumes st.openObls with
      | none => .error .missingObligation
      | some remaining =>
        let r := step.receipt st.phase
        let st' : ProtoState Phase Op CommitKey Receipt Obl := {
          phase := step.toPhase
          openObls := step.acquires ++ remaining
          ledger := ((key, step.op), r) :: st.ledger
        }
        .ok (r, st')

/-- Explicit teardown / `onAbandon` / split-phase compensation handler discharging
    all open linear obligations cleanly. -/
def abandonAll {Phase Op CommitKey Receipt Obl : Type}
    (terminalPhase : Phase)
    (st : ProtoState Phase Op CommitKey Receipt Obl) :
    ProtoState Phase Op CommitKey Receipt Obl × List Obl :=
  ({ st with phase := terminalPhase, openObls := [] }, st.openObls)

/-- Predicate: a session has zero leaked linear obligations. -/
def isCleanlyClosed {Phase Op CommitKey Receipt Obl : Type}
    (st : ProtoState Phase Op CommitKey Receipt Obl) : Prop :=
  st.openObls = []

/-- Helper: `spendOne` strictly reduces the list length by 1. -/
private theorem spendOne_length {α : Type} [BEq α] {x : α} {xs ys : List α}
    (h : spendOne x xs = some ys) : ys.length + 1 = xs.length := by
  induction xs generalizing ys with
  | nil => simp [spendOne] at h
  | cons z rest ih =>
    simp only [spendOne] at h
    cases hzx : (z == x) with
    | true =>
      simp [hzx] at h
      subst h
      simp
    | false =>
      simp [hzx] at h
      cases hsp : spendOne x rest with
      | none => simp [hsp] at h
      | some rest' =>
        simp [hsp] at h
        subst h
        have := ih hsp
        simp [List.length_cons]
        omega

/-- Helper: if `x` is not in `xs`, `spendOne x xs = none`. -/
private theorem spendOne_none_of_not_mem {α : Type} [BEq α] [LawfulBEq α]
    {x : α} {xs : List α} (h : x ∉ xs) : spendOne x xs = none := by
  induction xs with
  | nil => rfl
  | cons z rest ih =>
    simp only [List.mem_cons, not_or] at h
    simp only [spendOne]
    have hneq : (z == x) = false := beq_false_of_ne (Ne.symm h.1)
    simp [hneq, ih h.2]

/-- Theorem 8a (Single-Use Linear Obligation Non-Replay):
    If a pool contains a single copy `[o]` of a linear obligation `o` (e.g. an OAuth
    authorization code or single-use reservation), spending `[o]` yields `[]`, and
    any second attempt to spend `[o]` fails with `none` (`ProtoErr.missingObligation`)! -/
theorem singleUse_cannot_spend_twice {α : Type} [BEq α] [LawfulBEq α] (o : α) :
    spendAll [o] [o] = some [] ∧ spendAll [o] [] = none := by
  simp [spendAll, spendOne]

/-- Theorem 8b (Idempotent Commit Replay — Scoped to `(key, op)`):
    Once `execStep` commits `((key, step.op), r)` producing `st'`, retrying with
    the same `(key, step.op)` replays the EXACT receipt `r` and leaves `st'`
    unchanged — while reusing `key` on a DIFFERENT operation `otherStep.op ≠ step.op`
    fails closed with `ProtoErr.idempotencyKeyOpMismatch`! -/
theorem idempotent_retry_exact_replay {Phase Op CommitKey Receipt Obl : Type}
    [BEq Phase] [BEq Op] [LawfulBEq Op] [BEq CommitKey] [LawfulBEq CommitKey] [BEq Obl]
    (step retryStep : StepSpec Phase Op Receipt Obl)
    (key : CommitKey)
    (st st' : ProtoState Phase Op CommitKey Receipt Obl)
    (r : Receipt)
    (hSameOp : retryStep.op = step.op)
    (hfresh : st.ledger.find? (fun p => p.1.1 == key) = none)
    (hcommit : execStep step key st = .ok (r, st')) :
    execStep retryStep key st' = .ok (r, st') := by
  unfold execStep at hcommit
  simp only [hfresh] at hcommit
  split at hcommit
  · cases hcommit
  · cases hsp : spendAll step.consumes st.openObls with
    | none => simp [hsp] at hcommit
    | some rem =>
      simp [hsp] at hcommit
      rcases hcommit with ⟨hr, hst'⟩
      subst hr; subst hst'
      unfold execStep
      simp [List.find?, hSameOp]

theorem idempotent_key_wrong_op_rejected {Phase Op CommitKey Receipt Obl : Type}
    [BEq Phase] [BEq Op] [LawfulBEq Op] [BEq CommitKey] [LawfulBEq CommitKey] [BEq Obl]
    (step otherStep : StepSpec Phase Op Receipt Obl)
    (key : CommitKey)
    (st st' : ProtoState Phase Op CommitKey Receipt Obl)
    (r : Receipt)
    (hDiffOp : step.op ≠ otherStep.op)
    (hfresh : st.ledger.find? (fun p => p.1.1 == key) = none)
    (hcommit : execStep step key st = .ok (r, st')) :
    execStep otherStep key st' = .error .idempotencyKeyOpMismatch := by
  unfold execStep at hcommit
  simp only [hfresh] at hcommit
  split at hcommit
  · cases hcommit
  · cases hsp : spendAll step.consumes st.openObls with
    | none => simp [hsp] at hcommit
    | some rem =>
      simp [hsp] at hcommit
      rcases hcommit with ⟨hr, hst'⟩
      subst hr; subst hst'
      unfold execStep
      have hne : (step.op == otherStep.op) = false := beq_false_of_ne hDiffOp
      simp [List.find?, hne]

/-- Theorem 8c (Deterministic Teardown / Abandonment):
    Calling `abandonAll` from ANY reachable protocol state discharges every open
    obligation (`isCleanlyClosed`) and returns the exact list of obligations
    handed to cleanup/compensation handlers. -/
theorem abandonAll_cleanly_closes {Phase Op CommitKey Receipt Obl : Type}
    (terminalPhase : Phase)
    (st : ProtoState Phase Op CommitKey Receipt Obl) :
    isCleanlyClosed (abandonAll terminalPhase st).1 ∧
    (abandonAll terminalPhase st).2 = st.openObls := by
  exact ⟨rfl, rfl⟩

end TypedEndpoints.ContractCore
