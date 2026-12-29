import TypedEndpoints.WireCore.Canonizer

/-! # ContractCore.Trust — Unified Authority Witnesses & Flow-Limited 3-Stage Pipeline

Pure computable Lean 4 formalization of `src/core/policy.ts` + `src/protocol/server.ts`
`TransitionProof` + the non-interference insights of FLAFOL (Hirsch et al., 2020):

1. **Unified Unforgeable `Witness`:**
   `Witness Principal Key Epoch Fact` has a `private mk` constructor — ONLY
   mintable inside this trust boundary module:
   - Static endpoint `Capability` (`policy.ts`): `epoch = none`.
   - Concurrent server `TransitionProof` (`server.ts`): `epoch = some liveEpoch`.
2. **Effectful 3-Stage Pipeline (`Auth → Parse/Endorse → Authorize`):**
   Tracks an explicit observable event log (`ReqEvent`) proving not only output
   equality, but **Zero Body-Read Prefix Non-Interference** (an unauthenticated
   caller triggers ZERO `readBodyChunk` or `parseBody` events regardless of raw
   payload content or schema-bomb structure!).
3. **Stage-3 Existence-Oracle Boundary (FLAFOL §2.1):**
   Proves non-interference for unified refusal (`403`/`404` independent of
   private resource existence) AND gives a machine-checked counterexample when
   leaky `403` vs `404` reveals private resource existence!
-/

namespace TypedEndpoints.ContractCore

open TypedEndpoints.WireCore

/-- Unforgeable authority witness unifying `Capability` (`epoch = none`) and
    `TransitionProof` (`epoch = some liveEpoch`). Constructible ONLY via the
    boundary mint functions in this module (`private mk`). -/
structure Witness (Principal Key Epoch Fact : Type) where
  private mk ::
  principal : Principal
  key : Key
  epoch : Option Epoch
  facts : List Fact
  deriving DecidableEq, Repr, BEq

/-- Mint a static Stage-1/Stage-3 endpoint capability (`policy.ts`). -/
def mintCapability {P K E F : Type} (p : P) (k : K) (facts : List F) : Witness P K E F :=
  ⟨p, k, none, facts⟩

/-- Mint a basis-epoch-bound `TransitionProof` (`server.ts`) ONLY when live
    preconditions hold (`hLive` proof obligation). -/
def mintTransitionProof {P K E F : Type}
    (p : P) (k : K) (liveEpoch : E) (facts : List F)
    (liveHolds : E → List F → Prop) (_hLive : liveHolds liveEpoch facts) :
    Witness P K E F :=
  ⟨p, k, some liveEpoch, facts⟩

/-- Observable execution trace events for an HTTP/RPC request handler. -/
inductive ReqEvent where
  | readHeader
  | authChecked (ok : Bool)
  | readBodyChunk
  | parseBody (ok : Bool)
  | authzChecked (ok : Bool)
  | handlerInvoked
  deriving DecidableEq, Repr, BEq

/-- Raw untrusted incoming request (`headers` + `rawBody`). -/
structure RawRequest (Headers RawBody : Type) where
  headers : Headers
  rawBody : RawBody
  deriving DecidableEq, Repr, BEq

/-- Observable HTTP/RPC wire response. -/
structure WireResponse where
  status : Nat
  body : WireVal
  deriving Repr, BEq

/-- 3-stage pipeline configuration (`Auth → Parse/Endorse → Authorize → Handler`). -/
structure PipelineSpec (Headers RawBody P K E F Store : Type) where
  authenticate : Headers → Except WireResponse (Witness P K E F)
  parseBody : RawBody → Except WireResponse WireVal
  authorize : Witness P K E F → WireVal → Store → Except WireResponse (Witness P K E F)
  handle : Witness P K E F → WireVal → Store → WireResponse

/-- Execute the 3-stage pipeline, returning both the observable response and
    the exact ordered list of `ReqEvent`s executed. -/
def runPipeline {H B P K E F S : Type}
    (spec : PipelineSpec H B P K E F S)
    (req : RawRequest H B)
    (store : S) : WireResponse × List ReqEvent :=
  let ev1 := [ReqEvent.readHeader]
  match spec.authenticate req.headers with
  | .error refusal =>
    (refusal, ev1 ++ [.authChecked false])
  | .ok baseWitness =>
    let ev2 := ev1 ++ [.authChecked true, .readBodyChunk]
    match spec.parseBody req.rawBody with
    | .error parseErr =>
      (parseErr, ev2 ++ [.parseBody false])
    | .ok endorsedVal =>
      let ev3 := ev2 ++ [.parseBody true]
      match spec.authorize baseWitness endorsedVal store with
      | .error authzRefusal =>
        (authzRefusal, ev3 ++ [.authzChecked false])
      | .ok scopedWitness =>
        let resp := spec.handle scopedWitness endorsedVal store
        (resp, ev3 ++ [.authzChecked true, .handlerInvoked])

/-- Theorem 6a (Zero Body-Read Prefix Non-Interference):
    Whenever Stage 1 (`authenticate`) refuses a caller:
    1. Changing `rawBody` arbitrarily (valid JSON, invalid schema, malformed bomb)
       produces the EXACT same response AND exact same trace events.
    2. Neither `.readBodyChunk` nor `.parseBody _` EVER occurs in the trace! -/
theorem stage1_zero_body_read_noninterference {H B P K E F S : Type}
    (spec : PipelineSpec H B P K E F S)
    (headers : H) (body₁ body₂ : B) (store : S)
    (refusal : WireResponse)
    (href : spec.authenticate headers = .error refusal) :
    runPipeline spec ⟨headers, body₁⟩ store = runPipeline spec ⟨headers, body₂⟩ store ∧
    ReqEvent.readBodyChunk ∉ (runPipeline spec ⟨headers, body₁⟩ store).2 ∧
    (∀ b, ReqEvent.parseBody b ∉ (runPipeline spec ⟨headers, body₁⟩ store).2) := by
  simp [runPipeline, href]

/-- Theorem 6b (Endorsement Guarantee — FLAFOL §2.2):
    `authorize` and `handle` are ONLY invoked after `parseBody` succeeded
    (`.parseBody true` precedes `.authzChecked _` and `.handlerInvoked`). -/
theorem handler_only_after_endorsement {H B P K E F S : Type}
    (spec : PipelineSpec H B P K E F S)
    (req : RawRequest H B) (store : S)
    (hInv : ReqEvent.handlerInvoked ∈ (runPipeline spec req store).2) :
    ReqEvent.authChecked true ∈ (runPipeline spec req store).2 ∧
    ReqEvent.parseBody true ∈ (runPipeline spec req store).2 ∧
    ReqEvent.authzChecked true ∈ (runPipeline spec req store).2 := by
  unfold runPipeline at hInv ⊢
  cases ha : spec.authenticate req.headers with
  | error r => simp [ha] at hInv
  | ok w1 =>
    simp only [ha] at hInv ⊢
    cases hp : spec.parseBody req.rawBody with
    | error pe => simp [hp] at hInv
    | ok v =>
      simp only [hp] at hInv ⊢
      cases hz : spec.authorize w1 v store with
      | error ae => simp [hz] at hInv
      | ok w2 => simp

/-! ## Stage-3 Resource Existence-Oracle Boundary (FLAFOL §2.1) -/

/-- Minimal private-resource store: resource may not exist, or exist owned by `owner`. -/
inductive ResourceEntry where
  | missing
  | ownedBy (owner : String) (secret : String)
  deriving DecidableEq, Repr, BEq

/-- Leaky Stage-3 policy: returns `404` if missing, `403` if owned by someone else! -/
def leakyStage3 (caller : String) (entry : ResourceEntry) : WireResponse :=
  match entry with
  | .missing => { status := 404, body := .str "not_found" }
  | .ownedBy owner secret =>
    if caller == owner then { status := 200, body := .str secret }
    else { status := 403, body := .str "forbidden" }

/-- Non-interfering Stage-3 policy: collapses unauthorized & missing into identical `404`. -/
def nonInterferingStage3 (caller : String) (entry : ResourceEntry) : WireResponse :=
  match entry with
  | .ownedBy owner secret =>
    if caller == owner then { status := 200, body := .str secret }
    else { status := 404, body := .str "not_found" }
  | .missing => { status := 404, body := .str "not_found" }

/-- Theorem 6c (Existence-Oracle Non-Interference):
    For any caller `c ≠ owner`, `nonInterferingStage3` produces bit-identical
    responses whether Bob's private resource exists or not! -/
theorem stage3_unified_refusal_noninterference (caller owner secret : String)
    (hne : caller ≠ owner) :
    nonInterferingStage3 caller (.ownedBy owner secret) =
    nonInterferingStage3 caller .missing := by
  have hbeq : (caller == owner) = false := beq_false_of_ne hne
  simp [nonInterferingStage3, hbeq]

/-- Theorem 6d (Machine-Checked Existence-Oracle Counterexample):
    `leakyStage3` leaks whether Bob's private resource exists to Alice (`403 ≠ 404`). -/
theorem stage3_leaky_403_404_counterexample :
    (leakyStage3 "alice" (.ownedBy "bob" "private-photo")).status ≠
    (leakyStage3 "alice" .missing).status := by
  decide

end TypedEndpoints.ContractCore
