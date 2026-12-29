import Veil
import TypedEndpoints.WireCore.Ty
import TypedEndpoints.WireCore.Canonizer
import TypedEndpoints.WireCore.QueryEvolution
import TypedEndpoints.ContractCore.Trust
import TypedEndpoints.ContractCore.ResourceLens
import TypedEndpoints.ContractCore.Protocol
import TypedEndpoints.EngineCore.BasisEngineFixed
import TypedEndpoints.EngineCore.DuplexFixed

/-! # EngineCore.Refinement — Theorem 12 (`EngineCore ⊑ ContractCore`)

Connects BOTH kernel-certified concurrent state machines in `EngineCore`
(`BasisEngineFixed` AND `DuplexFixed`) to the idealized pure algebraic
`ContractCore` via **unbounded reachability refinement theorems**:

- **Theorem 12a (`basisEngine_refines_witness_and_obligations`):**
  Consumes `BasisEngineFixed.ic3_safe` to lift EVERY reachable state's minted
  `TransitionProof` into an unforgeable `ContractCore.Witness` (via `private mk`
  `mintTransitionProof`) and prove `ContractCore.isCleanlyClosed` on `Idle`.
- **Theorem 12b (`duplex_reachable_invariants` & `duplex_reachable_refines_channel`):**
  Assembles ALL 12 × 26 = 312 kernel-verified VC theorems from `DuplexFixed`
  via `Veil.RelationalTransitionSystem.invariant_of_inductive` to prove that
  EVERY reachable state of `DuplexFixed.relationalTransitionSystem` satisfies
  `DuplexChannelRefinementOk` (zero false `4005`, zero duplicate delivery,
  monotone watermark, terminal-frame preservation, pre-welcome barrier).

Also performs a **repository-wide axiom hygiene audit** over every headline
theorem across all three cores plus all 312 `DuplexFixed` VCs, failing closed
if anything outside Lean's three standard axioms (`propext`, `Classical.choice`,
`Quot.sound`) ever enters a proof term.
-/

namespace TypedEndpoints.EngineCore

open Veil
open TypedEndpoints.ContractCore

/-! ## Theorem 12a: `BasisEngineFixed ⊑ ContractCore.Trust + ContractCore.Protocol` -/

/-- Abstract `ContractCore.ProtoState` obligation pool for worker `w` in a
    `BasisEngineFixed` state: an uncompensated post-`effect` side effect
    is a live linear obligation `[w]`; once committed or compensated, `[]`. -/
def abstractWorkerProto
    {worker basis epoch fact WorkerPC TransitionKind : Type}
    (st : BasisEngineFixed.State
      (BasisEngineFixed.FieldAbstractType worker basis epoch fact WorkerPC TransitionKind))
    (w : worker) : ProtoState WorkerPC TransitionKind epoch epoch worker :=
  {
    phase := st.w_pc w
    openObls := if st.w_effect_uncompensated w = true then [w] else []
    ledger := []
  }

/-- Ground-truth live-validity predicate connecting `BasisEngineFixed`'s epoch
    model to `ContractCore.mintTransitionProof`. -/
def basisLiveHolds
    {worker basis epoch fact WorkerPC TransitionKind : Type}
    (st : BasisEngineFixed.State
      (BasisEngineFixed.FieldAbstractType worker basis epoch fact WorkerPC TransitionKind))
    (e : epoch) (fs : List fact) : Prop :=
  ∀ f ∈ fs, st.genuinely_valid e f = true

/-- Extract a genuine unforgeable `ContractCore.Witness` (private constructor
    unlocked ONLY via `mintTransitionProof`) from ANY reachable state of
    `BasisEngineFixed` where worker `w` has minted a proof! -/
def extractCertifiedWitness
    (worker basis epoch fact WorkerPC TransitionKind : Type)
    [DecidableEq worker] [Inhabited worker]
    [DecidableEq basis] [Inhabited basis]
    [DecidableEq epoch] [Inhabited epoch]
    [DecidableEq fact] [Inhabited fact]
    [TotalOrder epoch]
    [DecidableEq WorkerPC] [Inhabited WorkerPC] [BasisEngineFixed.WorkerPC_EnumClass WorkerPC]
    [DecidableEq TransitionKind] [Inhabited TransitionKind]
    [BasisEngineFixed.TransitionKind_EnumClass TransitionKind]
    (th : BasisEngineFixed.Theory worker basis epoch fact WorkerPC TransitionKind)
    (st : BasisEngineFixed.State
      (BasisEngineFixed.FieldAbstractType worker basis epoch fact WorkerPC TransitionKind))
    (hReach : (BasisEngineFixed.relationalTransitionSystem
      worker basis epoch fact WorkerPC TransitionKind).reachable th st)
    (w : worker)
    (hMinted : st.proof_minted w = true) :
    Witness worker Unit epoch fact :=
  let hSafe := BasisEngineFixed.ic3_safe
    worker basis epoch fact WorkerPC TransitionKind th st hReach
  let hValid : basisLiveHolds st (st.proof_epoch w) [th.req_fact] := by
    intro f hf
    simp only [List.mem_singleton] at hf
    subst hf
    exact hSafe.1 w hMinted
  mintTransitionProof w () (st.proof_epoch w) [th.req_fact] (basisLiveHolds st) hValid

/-- **Theorem 12a (`basisEngine_refines_witness_and_obligations`):**
    Consumes the kernel-certified `BasisEngineFixed.ic3_safe` theorem directly
    to establish that EVERY reachable state of the concurrent split-phase
    `BasisEngineFixed` refines `ContractCore.Trust` and `ContractCore.Protocol`:
    1. Every minted `TransitionProof` lifts to a genuine `ContractCore.Witness`
       bound to a genuinely valid live epoch (zero ABA / drift / clobber unsoundness).
    2. Every `Idle` worker has zero leaked obligations (`ContractCore.isCleanlyClosed`).
    3. Every ghost commit `(w, e)` matches live ground truth `genuinely_valid e req_fact`. -/
theorem basisEngine_refines_witness_and_obligations
    (worker basis epoch fact WorkerPC TransitionKind : Type)
    [DecidableEq worker] [Inhabited worker]
    [DecidableEq basis] [Inhabited basis]
    [DecidableEq epoch] [Inhabited epoch]
    [DecidableEq fact] [Inhabited fact]
    [TotalOrder epoch]
    [DecidableEq WorkerPC] [Inhabited WorkerPC] [BasisEngineFixed.WorkerPC_EnumClass WorkerPC]
    [DecidableEq TransitionKind] [Inhabited TransitionKind]
    [BasisEngineFixed.TransitionKind_EnumClass TransitionKind]
    (th : BasisEngineFixed.Theory worker basis epoch fact WorkerPC TransitionKind)
    (st : BasisEngineFixed.State
      (BasisEngineFixed.FieldAbstractType worker basis epoch fact WorkerPC TransitionKind))
    (hReach : (BasisEngineFixed.relationalTransitionSystem
      worker basis epoch fact WorkerPC TransitionKind).reachable th st) :
    (∀ w (hm : st.proof_minted w = true),
      (extractCertifiedWitness worker basis epoch fact WorkerPC TransitionKind th st hReach w hm).epoch =
        some (st.proof_epoch w) ∧
      st.genuinely_valid (st.proof_epoch w) th.req_fact = true) ∧
    (∀ w, st.w_pc w = BasisEngineFixed.WorkerPC_EnumClass.Idle →
      isCleanlyClosed (abstractWorkerProto st w)) ∧
    (∀ w e, st.ghost_commit_ok w e = true →
      st.genuinely_valid e th.req_fact = true) := by
  have hSafe := BasisEngineFixed.ic3_safe
    worker basis epoch fact WorkerPC TransitionKind th st hReach
  refine ⟨?_, ?_, ?_⟩
  · intro w hm
    exact ⟨rfl, hSafe.1 w hm⟩
  · intro w hIdle
    have hNotUncomp : ¬(st.w_effect_uncompensated w = true) := hSafe.2.1 w hIdle
    unfold isCleanlyClosed abstractWorkerProto
    simp [hNotUncomp]
  · intro w e hCommit
    exact hSafe.2.2.1 w e hCommit

/-! ## Theorem 12b: Unbounded Reachability Safety & Channel Refinement for `DuplexFixed` -/

/-- Bridge lemma lifting any Veil `#gen_theorems` VC theorem
    (`act.meetsSpecificationIfSuccessfulAssuming assu pre post`) into a
    relational transition preservation proof `act.toTransitionDerived th s s' → post th s'`. -/
private theorem tr_preserves_of_vc {m : Mode} {ρ σ α : Type} [Inhabited α]
    {act : VeilM m ρ σ α} {assu : ρ → Prop} {pre post : SProp ρ σ}
    (hvc : act.meetsSpecificationIfSuccessfulAssuming assu pre post)
    {th : ρ} {s s' : σ} (hass : assu th) (hpre : pre th s)
    (htr : act.toTransitionDerived th s s') :
    post th s' := by
  rw [← VeilM.toTransitionDerived_sound] at htr
  have h : act.toTransition.meetsSpecificationIfSuccessful (fun r st => assu r ∧ pre r st) post := by
    rw [Transition.meetsSpecificationIfSuccessful_eq]
    exact hvc
  exact h th s s' ⟨hass, hpre⟩ htr

/-- Idealized ordered-channel safety predicate required by `ContractCore`:
    zero false `4005`, zero duplicate delivery, monotone delivery watermark,
    terminal-frame preservation under priority eviction, and pre-welcome barrier. -/
def DuplexChannelRefinementOk
    {seq conn Priority ServerConnState StreamStatus : Type}
    [seq_ord : TotalOrder seq]
    [DuplexFixed.StreamStatus_EnumClass StreamStatus]
    (st : DuplexFixed.State
      (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus)) : Prop :=
  st.s_false_4005 = false ∧
  st.s_dup_delivered = false ∧
  (∀ s, st.s_delivered s = true → seq_ord.le s st.s_last_acked) ∧
  (st.c_has_terminal = true →
    st.c_buffered st.c_terminal_seq = true ∨
    st.s_stream_status ≠ DuplexFixed.StreamStatus_EnumClass.Active ∨
    seq_ord.le st.c_terminal_seq st.s_last_acked) ∧
  (∀ c s, (st.wire_frame c s = true ∨ st.wire_sync c = true) → st.conn_welcomed c = true)

/-- Helper elaborator assembling all 26 kernel-verified VC preservation proofs for one
    `DuplexFixed` action or initializer into `DuplexFixed.Invariants`. Passes all 27
    module parameters explicitly (exact syntactic match to `DuplexFixed.relationalTransitionSystem`)
    and synthesizes only action-local `[Decidable ...]` instances via `open Classical`
    so Lean checks all 312 VCs without `whnf` unfolding or `χ_rep` backtracking. -/
local syntax "duplex_apply_26_vcs" "(" ident "," term ("," term)* ")" : tactic
local elab_rules : tactic
  | `(tactic| duplex_apply_26_vcs ($act:ident, $hpreStx:term $[, $args:term]*)) => do
  let actStr := act.getId.toString
  let invs : Array String := #[
    "no_false_4005", "no_dup_delivery", "delivered_bounded_by_acked",
    "terminal_never_lost", "no_live_frame_before_welcome",
    "conn_monotone", "wire_hello_le_conn", "wire_welcome_le_active",
    "conn_welcomed_le_active", "attached_welcomed_implies_conn",
    "wire_welcome_not_welcomed", "wire_welcome_acked_le", "wire_ack_le_last",
    "active_conn_no_fresh_welcome", "welcomed_implies_active_eq",
    "sock_max_le_next", "welcomed_sock_max_eq", "wire_frame_le_sock_max",
    "wire_sync_le_sock_max", "replaying_suffix_complete",
    "live_no_pending_sync", "live_suffix_complete", "active_last_acked_le_next",
    "terminal_prio_protected", "terminal_seq_le_emitted",
    "no_live_wire_on_unwelcomed_active"
  ]
  Lean.Elab.Tactic.withMainContext do
    let lctx ← Lean.getLCtx
    let getVar (n : Lean.Name) : Lean.Elab.Tactic.TacticM Lean.Expr := do
      match lctx.findFromUserName? n with
      | some decl => return decl.toExpr
      | none => throwError "duplex_apply_26_vcs: local variable '{n}' not found"
    let seq ← getVar `seq
    let conn ← getVar `conn
    let prio ← getVar `Priority
    let scs ← getVar `ServerConnState
    let ss ← getVar `StreamStatus
    let hass ← getVar `hass
    let htr ← getVar `htr
    let hpre ← Lean.Elab.Tactic.elabTerm hpreStx none
    let argExprs ← args.mapM fun stx => Lean.Elab.Tactic.elabTerm stx none

    let mkDecEq (ty : Lean.Expr) : Lean.MetaM Lean.Expr := do
      let u ← Lean.Meta.getLevel ty
      Lean.Meta.withLocalDeclD `a ty fun a =>
        Lean.Meta.withLocalDeclD `b ty fun b => do
          let eqProp := Lean.mkApp3 (Lean.mkConst ``Eq [u]) ty a b
          Lean.Meta.mkLambdaFVars #[a, b] (Lean.mkApp (Lean.mkConst ``Classical.propDecidable) eqProp)

    let seqDec ← mkDecEq seq
    let connDec ← mkDecEq conn
    let prioDec ← mkDecEq prio
    let scsDec ← mkDecEq scs
    let ssDec ← mkDecEq ss

    let seqInh ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``Inhabited [Lean.Level.one]) seq)
    let connInh ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``Inhabited [Lean.Level.one]) conn)
    let seqOrd ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``Veil.TotalOrder) seq)
    let connOrd ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``Veil.TotalOrder) conn)
    let prioInh ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``Inhabited [Lean.Level.one]) prio)
    let prioEnum ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``DuplexFixed.Priority_EnumClass) prio)
    let scsInh ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``Inhabited [Lean.Level.one]) scs)
    let scsEnum ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``DuplexFixed.ServerConnState_EnumClass) scs)
    let ssInh ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``Inhabited [Lean.Level.one]) ss)
    let ssEnum ← Lean.Meta.synthInstance (Lean.mkApp (Lean.mkConst ``DuplexFixed.StreamStatus_EnumClass) ss)

    let rho := Lean.mkAppN (Lean.mkConst ``DuplexFixed.Theory) #[seq, conn, prio, scs, ss]
    let chi := Lean.mkAppN (Lean.mkConst ``DuplexFixed.FieldAbstractType) #[seq, conn, prio, scs, ss]
    let sigma := Lean.mkApp (Lean.mkConst ``DuplexFixed.State) chi
    let chiRep ← Lean.Meta.withLocalDeclD `__veil_f (Lean.mkConst ``DuplexFixed.State.Label) fun f =>
      Lean.Meta.mkLambdaFVars #[f]
        (Lean.mkAppN (Lean.mkConst ``DuplexFixed.instAbstractFieldRepresentation)
          #[seq, conn, prio, scs, ss, seqDec, connDec, prioDec, scsDec, ssDec, f])
    let chiLawful := Lean.mkAppN (Lean.mkConst ``DuplexFixed.instLawfulAbstractFieldRepresentation)
      #[seq, conn, prio, scs, ss, seqDec, connDec, prioDec, scsDec, ssDec]
    let subSt := Lean.mkApp (Lean.mkConst ``instIsSubStateOfRefl) sigma
    let subRd := Lean.mkApp (Lean.mkConst ``instIsSubReaderOfRefl) rho

    let modArgs : Array Lean.Expr := #[
      rho, sigma,
      seq, seqDec, seqInh,
      conn, connDec, connInh,
      seqOrd, connOrd,
      prio, prioDec, prioInh, prioEnum,
      scs, scsDec, scsInh, scsEnum,
      ss, ssDec, ssInh, ssEnum,
      chi, chiRep, chiLawful, subSt, subRd
    ]

    let mut proofs : Array Lean.Expr := #[]
    for inv in invs do
      let vcName := Lean.Name.mkStr2 "DuplexFixed" s!"{actStr}_{inv}"
      let mut vcApp := Lean.mkAppN (Lean.mkConst vcName) modArgs
      -- Fill any action-specific `[Decidable ...]` instance binders via the exact
      -- same `open Classical` typeclass synthesis used by `DuplexFixed.NextAct`.
      let mut vcTy ← Lean.Meta.inferType vcApp
      while true do
        match vcTy with
        | .forallE _ dom body .instImplicit =>
          let inst ← Lean.Meta.synthInstance dom
          vcApp := Lean.mkApp vcApp inst
          vcTy := body.instantiate1 inst
        | _ => break
      for arg in argExprs do
        vcApp := Lean.mkApp vcApp arg
      let prf ← Lean.Meta.mkAppM ``tr_preserves_of_vc #[vcApp, hass, hpre, htr]
      proofs := proofs.push prf

    let mut acc := proofs[proofs.size - 1]!
    for i in [1:proofs.size] do
      let p := proofs[proofs.size - 1 - i]!
      acc ← Lean.Meta.mkAppM ``And.intro #[p, acc]
    (← Lean.Elab.Tactic.getMainGoal).assign acc

section DuplexReachability

open Classical

/-- **Unbounded Inductive Reachability Safety of `DuplexFixed`:**
    Combines all 12 × 26 = 312 kernel-verified VC theorems from `DuplexFixed`
    via `Veil.RelationalTransitionSystem.invariant_of_inductive` to prove that
    EVERY reachable state (for unbounded `seq`, unbounded `conn`, and arbitrary
    buffer size `K ≥ 1`) satisfies the full inductive invariant `DuplexFixed.Invariants`. -/
theorem duplex_reachable_invariants
    (seq conn Priority ServerConnState StreamStatus : Type)
    [Inhabited seq] [Inhabited conn]
    [seq_ord : TotalOrder seq] [conn_ord : TotalOrder conn]
    [Inhabited Priority] [DuplexFixed.Priority_EnumClass Priority]
    [Inhabited ServerConnState] [DuplexFixed.ServerConnState_EnumClass ServerConnState]
    [Inhabited StreamStatus] [DuplexFixed.StreamStatus_EnumClass StreamStatus]
    (th : DuplexFixed.Theory seq conn Priority ServerConnState StreamStatus)
    (st : DuplexFixed.State
      (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus))
    (hReach : (DuplexFixed.relationalTransitionSystem
      seq conn Priority ServerConnState StreamStatus).reachable th st) :
    @DuplexFixed.Invariants
      (DuplexFixed.Theory seq conn Priority ServerConnState StreamStatus)
      (DuplexFixed.State
        (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus))
      seq _ _ conn _ _ seq_ord conn_ord Priority _ _ _ ServerConnState _ _ _ StreamStatus _ _ _
      (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus)
      (fun f => DuplexFixed.instAbstractFieldRepresentation seq conn Priority ServerConnState StreamStatus f)
      (DuplexFixed.instLawfulAbstractFieldRepresentation seq conn Priority ServerConnState StreamStatus)
      inferInstance inferInstance th st := by
  have hAll : (DuplexFixed.relationalTransitionSystem
      seq conn Priority ServerConnState StreamStatus).Invariant
      (@DuplexFixed.Invariants
        (DuplexFixed.Theory seq conn Priority ServerConnState StreamStatus)
        (DuplexFixed.State
          (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus))
        seq _ _ conn _ _ seq_ord conn_ord Priority _ _ _ ServerConnState _ _ _ StreamStatus _ _ _
        (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus)
        (fun f => DuplexFixed.instAbstractFieldRepresentation seq conn Priority ServerConnState StreamStatus f)
        (DuplexFixed.instLawfulAbstractFieldRepresentation seq conn Priority ServerConnState StreamStatus)
        inferInstance inferInstance) := by
    apply Veil.RelationalTransitionSystem.invariant_of_inductive
    · intro th0 s0 hass htr
      dsimp only [DuplexFixed.relationalTransitionSystem, DuplexFixed.Init] at htr
      have heq := @DuplexFixed.initializer.ext.derived_eq
        (DuplexFixed.Theory seq conn Priority ServerConnState StreamStatus)
        (DuplexFixed.State
          (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus))
        seq _ _ conn _ _ seq_ord conn_ord Priority _ _ _ ServerConnState _ _ _ StreamStatus _ _ _
        (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus)
        (fun f => DuplexFixed.instAbstractFieldRepresentation seq conn Priority ServerConnState StreamStatus f)
        (DuplexFixed.instLawfulAbstractFieldRepresentation seq conn Priority ServerConnState StreamStatus)
        inferInstance inferInstance
      have htr : (@DuplexFixed.initializer.ext
        (DuplexFixed.Theory seq conn Priority ServerConnState StreamStatus)
        (DuplexFixed.State
          (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus))
        seq _ _ conn _ _ seq_ord conn_ord Priority _ _ _ ServerConnState _ _ _ StreamStatus _ _ _
        (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus)
        (fun f => DuplexFixed.instAbstractFieldRepresentation seq conn Priority ServerConnState StreamStatus f)
        (DuplexFixed.instLawfulAbstractFieldRepresentation seq conn Priority ServerConnState StreamStatus)
        inferInstance inferInstance).toTransitionDerived th0 _ s0 :=
        (congrFun (congrFun (congrFun heq th0) _) s0).mpr htr
      duplex_apply_26_vcs (initializer, trivial)
    · intro th0 s0 lbl s1 hass hpre htr
      dsimp only [DuplexFixed.relationalTransitionSystem, DuplexFixed.Next] at htr
      cases lbl with
      | clientEmit next_s p =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (clientEmit, hpre, next_s, p)
      | clientEvictLow s =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (clientEvictLow, hpre, s)
      | clientConnectAndHello next_c =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (clientConnectAndHello, hpre, next_c)
      | disconnect =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (disconnect, hpre)
      | serverRecvHello c =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (serverRecvHello, hpre, c)
      | clientRecvWelcome c =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (clientRecvWelcome, hpre, c)
      | clientRecvAck c s =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (clientRecvAck, hpre, c, s)
      | serverRecvFrame c s =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (serverRecvFrame, hpre, c, s)
      | serverRecvSync c =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (serverRecvSync, hpre, c)
      | graceExpire =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (graceExpire, hpre)
      | stutter =>
        dsimp only [DuplexFixed.NextAct] at htr
        duplex_apply_26_vcs (stutter, hpre)
  exact hAll th st hReach

/-- **Theorem 12b (`duplex_reachable_refines_channel`):**
    EVERY reachable state of `DuplexFixed.relationalTransitionSystem` refines
    the idealized ordered resumable channel specification `DuplexChannelRefinementOk`
    (zero false `4005`, zero duplicate delivery, monotone watermark, terminal-frame
    preservation, pre-welcome barrier). -/
theorem duplex_reachable_refines_channel
    (seq conn Priority ServerConnState StreamStatus : Type)
    [Inhabited seq] [Inhabited conn]
    [seq_ord : TotalOrder seq] [conn_ord : TotalOrder conn]
    [Inhabited Priority] [DuplexFixed.Priority_EnumClass Priority]
    [Inhabited ServerConnState] [DuplexFixed.ServerConnState_EnumClass ServerConnState]
    [Inhabited StreamStatus] [DuplexFixed.StreamStatus_EnumClass StreamStatus]
    (th : DuplexFixed.Theory seq conn Priority ServerConnState StreamStatus)
    (st : DuplexFixed.State
      (DuplexFixed.FieldAbstractType seq conn Priority ServerConnState StreamStatus))
    (hReach : (DuplexFixed.relationalTransitionSystem
      seq conn Priority ServerConnState StreamStatus).reachable th st) :
    DuplexChannelRefinementOk st := by
  have hInv := duplex_reachable_invariants
    seq conn Priority ServerConnState StreamStatus th st hReach
  rcases hInv with ⟨h4005, hDup, hBound, hTerm, hBar, _⟩
  refine ⟨?_, ?_, ?_, ?_, ?_⟩
  · simpa [DuplexFixed.no_false_4005, DuplexFixed.instAbstractFieldRepresentation,
      instFieldRepresentationIndividual, canonicalFieldRepresentation,
      FieldRepresentation.get, getFrom] using h4005
  · simpa [DuplexFixed.no_dup_delivery, DuplexFixed.instAbstractFieldRepresentation,
      instFieldRepresentationIndividual, canonicalFieldRepresentation,
      FieldRepresentation.get, getFrom] using hDup
  · simpa [DuplexFixed.delivered_bounded_by_acked, DuplexFixed.instAbstractFieldRepresentation,
      instFieldRepresentationIndividual, canonicalFieldRepresentation,
      FieldRepresentation.get, getFrom] using hBound
  · simpa [DuplexFixed.terminal_never_lost, DuplexFixed.instAbstractFieldRepresentation,
      instFieldRepresentationIndividual, canonicalFieldRepresentation,
      FieldRepresentation.get, getFrom] using hTerm
  · simpa [DuplexFixed.no_live_frame_before_welcome, DuplexFixed.instAbstractFieldRepresentation,
      instFieldRepresentationIndividual, canonicalFieldRepresentation,
      FieldRepresentation.get, getFrom] using hBar

end DuplexReachability

/-! ## Repository-Wide Axiom Hygiene Audit (All 3 Cores + Refinement + All 312 Duplex VCs) -/

run_meta do
  let allowed : List Lean.Name := [``propext, ``Classical.choice, ``Quot.sound]
  let headlineTheorems : Array Lean.Name := #[
    -- WireCore (Theorems 1–5)
    ``TypedEndpoints.WireCore.presence_default_preserves_null,
    ``TypedEndpoints.WireCore.presence_default_fires_on_absent,
    ``TypedEndpoints.WireCore.presence_default_preserves_present,
    ``TypedEndpoints.WireCore.safe_widths_roundtrip_exact,
    ``TypedEndpoints.WireCore.unsafeU64_js_corruption_counterexample,
    ``TypedEndpoints.WireCore.wellFoundedLayout_of_rank,
    ``TypedEndpoints.WireCore.checkRankCert_sound,
    ``TypedEndpoints.WireCore.boxAll_directRefs_empty,
    ``TypedEndpoints.WireCore.badCyclicGraph_not_wellFounded,
    ``TypedEndpoints.WireCore.goodBoxedGraph_wellFounded,
    ``TypedEndpoints.WireCore.badCyclicTupleGraph_not_wellFounded,
    ``TypedEndpoints.WireCore.fastEval_matches_refEval,
    ``TypedEndpoints.WireCore.compiledEval_eq_refEval,
    ``TypedEndpoints.WireCore.twoValuedUnion_silent_wrong_branch_counterexample,
    ``TypedEndpoints.WireCore.select_preservation,
    ``TypedEndpoints.WireCore.duplicate_selection_overwrite_bug_and_fix,
    ``TypedEndpoints.WireCore.union_tag_drop_loses_discriminator,
    ``TypedEndpoints.WireCore.safeDowngrade_omitted_field_matches_default,
    ``TypedEndpoints.WireCore.unsafe_omit_dryRun_counterexample,
    -- ContractCore (Theorems 6–8)
    ``TypedEndpoints.ContractCore.stage1_zero_body_read_noninterference,
    ``TypedEndpoints.ContractCore.handler_only_after_endorsement,
    ``TypedEndpoints.ContractCore.stage3_unified_refusal_noninterference,
    ``TypedEndpoints.ContractCore.stage3_leaky_403_404_counterexample,
    ``TypedEndpoints.ContractCore.composeMQL,
    ``TypedEndpoints.ContractCore.effectful_get_breaks_getPut_counterexample,
    ``TypedEndpoints.ContractCore.missing_congruence_breaks_observational_equiv,
    ``TypedEndpoints.ContractCore.mismatched_middle_equiv_breaks_createGet,
    ``TypedEndpoints.ContractCore.patch_delta_violates_putPut_as_expected,
    ``TypedEndpoints.ContractCore.singleUse_cannot_spend_twice,
    ``TypedEndpoints.ContractCore.idempotent_retry_exact_replay,
    ``TypedEndpoints.ContractCore.idempotent_key_wrong_op_rejected,
    ``TypedEndpoints.ContractCore.abandonAll_cleanly_closes,
    -- EngineCore + Reachability Refinement (Theorems 9–12)
    ``BasisEngineFixed.ic3_safe,
    ``DuplexFixed.disconnected_settles_or_reconnects._proof,
    ``TypedEndpoints.EngineCore.basisEngine_refines_witness_and_obligations,
    ``TypedEndpoints.EngineCore.duplex_reachable_invariants,
    ``TypedEndpoints.EngineCore.duplex_reachable_refines_channel
  ]
  let env ← Lean.getEnv
  for name in headlineTheorems do
    unless env.contains name do
      throwError "missing headline theorem in global audit: {name}"
    let axioms ← Lean.collectAxioms name
    for ax in axioms do
      unless allowed.contains ax do
        throwError "NON-STANDARD AXIOM in {name}: {ax}"
  Lean.logInfo m!"Global axiom audit PASSED across all {headlineTheorems.size} headline theorems (transitively covering all 312 DuplexFixed VCs + BasisEngineFixed.ic3_safe; propext / Classical.choice / Quot.sound only)."

end TypedEndpoints.EngineCore
