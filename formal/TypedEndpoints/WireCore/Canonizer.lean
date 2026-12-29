import TypedEndpoints.WireCore.Ty

/-! # WireCore.Canonizer — 3-Valued AOT Fast-Path Parity & Canonizer Round-Trip

Pure computable Lean 4 formalization of `src/core/compile.ts` and Foster–Pilkiewicz–Pierce
(ICFP 2008) Canonizers:

1. **Reference Semantics (`refEval`):** Fuel-bounded recursive validator/canonizer
   filling `.absent` field defaults (never overwriting `.null`) and enforcing
   `IntWidth` bounds and closed/open object rules.
2. **3-Valued Bounded AOT Fast Path (`fastEval`):**
   Models `src/core/compile.ts:47-63`'s two distinct private sentinels
   (`INVALID` vs `BAILOUT`) via `FastResult α := ok α | invalid Err | bailout`.
   Crucially, `union` catches `.invalid` to try the next branch, but **propagates
   `.bailout` immediately without trying subsequent branches**, handing off to
   `refEval` only at the top-level wrapper `compiledEval`.
3. **Theorem 3a (`compiledEval_eq_refEval`):** For every `budget ≤ fuel`,
   `compiledEval budget fuel g ty w = refEval fuel g ty w` (100% semantic parity!).
4. **Theorem 3b (`twoValuedFastPath_wrong_branch_counterexample`):**
   Proves that a naive 2-valued fast path (treating depth-budget overflow as
   `.invalid` inside `union`) silently selects the wrong union branch on deep inputs!
-/

namespace TypedEndpoints.WireCore

/-- Validation error reported by schema parsing. -/
inductive EvalErr where
  | typeMismatch (expected : String)
  | intOutOfBounds (width : IntWidth) (value : Int)
  | strLengthBounds (actual : Nat)
  | missingField (name : String)
  | unexpectedField (name : String)
  | unknownRef (id : String)
  | unionNoMatch
  | depthExceeded
  deriving Repr, BEq

/-- Three-valued fast-path result mirroring `INVALID` vs `BAILOUT` in `src/core/compile.ts`. -/
inductive FastResult (α : Type) where
  | ok (val : α) : FastResult α
  | invalid (err : EvalErr) : FastResult α
  | bailout : FastResult α
  deriving Repr, BEq

/-- Look up a key in a wire object as a 3-state `Presence`. -/
def lookupPresence (entries : List (String × WireVal)) (k : String) : Presence WireVal :=
  match entries.find? (fun p => p.1 == k) with
  | none => .absent
  | some (_, .null) => .null
  | some (_, v) => .present v

/-- Check optional min/max string length bounds. -/
def strBoundsOk (minLen maxLen : Option Nat) (len : Nat) : Bool :=
  let minOk := match minLen with | none => true | some m => decide (m ≤ len)
  let maxOk := match maxLen with | none => true | some m => decide (len ≤ m)
  minOk && maxOk

/- Reference validator/canonizer (authoritative specification semantics). -/
mutual
  def refEval (fuel : Nat) (g : TypeGraph) (ty : Ty) (w : WireVal) : Except EvalErr WireVal :=
    match fuel with
    | 0 => .error .depthExceeded
    | fuel' + 1 =>
      match ty with
      | .any => .ok w
      | .null =>
        match w with
        | .null => .ok .null
        | _ => .error (.typeMismatch "null")
      | .bool =>
        match w with
        | .bool b => .ok (.bool b)
        | _ => .error (.typeMismatch "bool")
      | .int width =>
        match w with
        | .int n =>
          if width.inBounds n then .ok (.int n)
          else .error (.intOutOfBounds width n)
        | _ => .error (.typeMismatch "int")
      | .str minLen maxLen =>
        match w with
        | .str s =>
          if strBoundsOk minLen maxLen s.length then .ok (.str s)
          else .error (.strLengthBounds s.length)
        | _ => .error (.typeMismatch "string")
      | .litStr expected =>
        match w with
        | .str s => if s == expected then .ok (.str s) else .error (.typeMismatch expected)
        | _ => .error (.typeMismatch expected)
      | .array elem =>
        match w with
        | .arr items =>
          match refEvalList fuel' g elem items with
          | .ok out => .ok (.arr out)
          | .error e => .error e
        | _ => .error (.typeMismatch "array")
      | .tuple elems =>
        match w with
        | .arr items =>
          match refEvalTuple fuel' g elems items with
          | .ok out => .ok (.arr out)
          | .error e => .error e
        | _ => .error (.typeMismatch "tuple")
      | .map valTy =>
        match w with
        | .obj entries =>
          match refEvalMap fuel' g valTy entries with
          | .ok out => .ok (.obj out)
          | .error e => .error e
        | _ => .error (.typeMismatch "map")
      | .record fields closed =>
        match w with
        | .obj entries =>
          if closed && !(entries.all fun (k, _) => fields.any fun (fn, _, _) => fn == k) then
            .error (.unexpectedField "unknown")
          else
            match refEvalFields fuel' g fields entries with
            | .ok out => .ok (.obj out)
            | .error e => .error e
        | _ => .error (.typeMismatch "object")
      | .union _ variants =>
        refEvalUnion fuel' g variants w
      | .ref id | .boxedRef id =>
        match g.lookup id with
        | none => .error (.unknownRef id)
        | some target => refEval fuel' g target w

  def refEvalList (fuel : Nat) (g : TypeGraph) (elem : Ty) :
      List WireVal → Except EvalErr (List WireVal)
    | [] => .ok []
    | x :: xs =>
      match refEval fuel g elem x with
      | .error e => .error e
      | .ok vx =>
        match refEvalList fuel g elem xs with
        | .error e => .error e
        | .ok vxs => .ok (vx :: vxs)

  def refEvalTuple (fuel : Nat) (g : TypeGraph) :
      List Ty → List WireVal → Except EvalErr (List WireVal)
    | [], [] => .ok []
    | t :: ts, x :: xs =>
      match refEval fuel g t x with
      | .error e => .error e
      | .ok vx =>
        match refEvalTuple fuel g ts xs with
        | .error e => .error e
        | .ok vxs => .ok (vx :: vxs)
    | _, _ => .error (.typeMismatch "tuple_arity")

  def refEvalMap (fuel : Nat) (g : TypeGraph) (valTy : Ty) :
      List (String × WireVal) → Except EvalErr (List (String × WireVal))
    | [] => .ok []
    | (k, v) :: rest =>
      match refEval fuel g valTy v with
      | .error e => .error e
      | .ok vv =>
        match refEvalMap fuel g valTy rest with
        | .error e => .error e
        | .ok vrest => .ok ((k, vv) :: vrest)

  def refEvalFields (fuel : Nat) (g : TypeGraph) :
      List FieldEntry → List (String × WireVal) → Except EvalErr (List (String × WireVal))
    | [], _ => .ok []
    | (fname, fty, fm) :: rest, entries =>
      let pres := (lookupPresence entries fname).withDefault fm.defaultVal
      let fieldRes : Except EvalErr (Option WireVal) :=
        match pres with
        | .absent =>
          if fm.requiredOnWire then .error (.missingField fname)
          else .ok none
        | .null =>
          if fm.nullable then .ok (some .null)
          else .error (.typeMismatch "non-null")
        | .present v =>
          match refEval fuel g fty v with
          | .ok v' => .ok (some v')
          | .error e => .error e
      match fieldRes with
      | .error e => .error e
      | .ok optV =>
        match refEvalFields fuel g rest entries with
        | .error e => .error e
        | .ok tail =>
          match optV with
          | none => .ok tail
          | some v' => .ok ((fname, v') :: tail)

  def refEvalUnion (fuel : Nat) (g : TypeGraph) :
      List (String × Ty) → WireVal → Except EvalErr WireVal
    | [], _ => .error .unionNoMatch
    | (_, t) :: rest, w =>
      match refEval fuel g t w with
      | .ok v => .ok v
      | .error _ => refEvalUnion fuel g rest w
end

/- 3-valued bounded AOT fast path (`INVALID` vs `BAILOUT`):
   hitting `budget = 0` returns `.bailout` (NEVER `.invalid`), and `fastEvalUnion`
   propagates `.bailout` directly past all remaining union branches! -/
mutual
  def fastEval (budget : Nat) (g : TypeGraph) (ty : Ty) (w : WireVal) : FastResult WireVal :=
    match budget with
    | 0 => .bailout
    | budget' + 1 =>
      match ty with
      | .any => .ok w
      | .null =>
        match w with
        | .null => .ok .null
        | _ => .invalid (.typeMismatch "null")
      | .bool =>
        match w with
        | .bool b => .ok (.bool b)
        | _ => .invalid (.typeMismatch "bool")
      | .int width =>
        match w with
        | .int n =>
          if width.inBounds n then .ok (.int n)
          else .invalid (.intOutOfBounds width n)
        | _ => .invalid (.typeMismatch "int")
      | .str minLen maxLen =>
        match w with
        | .str s =>
          if strBoundsOk minLen maxLen s.length then .ok (.str s)
          else .invalid (.strLengthBounds s.length)
        | _ => .invalid (.typeMismatch "string")
      | .litStr expected =>
        match w with
        | .str s => if s == expected then .ok (.str s) else .invalid (.typeMismatch expected)
        | _ => .invalid (.typeMismatch expected)
      | .array elem =>
        match w with
        | .arr items =>
          match fastEvalList budget' g elem items with
          | .ok out => .ok (.arr out)
          | .invalid e => .invalid e
          | .bailout => .bailout
        | _ => .invalid (.typeMismatch "array")
      | .tuple elems =>
        match w with
        | .arr items =>
          match fastEvalTuple budget' g elems items with
          | .ok out => .ok (.arr out)
          | .invalid e => .invalid e
          | .bailout => .bailout
        | _ => .invalid (.typeMismatch "tuple")
      | .map valTy =>
        match w with
        | .obj entries =>
          match fastEvalMap budget' g valTy entries with
          | .ok out => .ok (.obj out)
          | .invalid e => .invalid e
          | .bailout => .bailout
        | _ => .invalid (.typeMismatch "map")
      | .record fields closed =>
        match w with
        | .obj entries =>
          if closed && !(entries.all fun (k, _) => fields.any fun (fn, _, _) => fn == k) then
            .invalid (.unexpectedField "unknown")
          else
            match fastEvalFields budget' g fields entries with
            | .ok out => .ok (.obj out)
            | .invalid e => .invalid e
            | .bailout => .bailout
        | _ => .invalid (.typeMismatch "object")
      | .union _ variants =>
        fastEvalUnion budget' g variants w
      | .ref id | .boxedRef id =>
        match g.lookup id with
        | none => .invalid (.unknownRef id)
        | some target => fastEval budget' g target w

  def fastEvalList (budget : Nat) (g : TypeGraph) (elem : Ty) :
      List WireVal → FastResult (List WireVal)
    | [] => .ok []
    | x :: xs =>
      match fastEval budget g elem x with
      | .bailout => .bailout
      | .invalid e => .invalid e
      | .ok vx =>
        match fastEvalList budget g elem xs with
        | .bailout => .bailout
        | .invalid e => .invalid e
        | .ok vxs => .ok (vx :: vxs)

  def fastEvalTuple (budget : Nat) (g : TypeGraph) :
      List Ty → List WireVal → FastResult (List WireVal)
    | [], [] => .ok []
    | t :: ts, x :: xs =>
      match fastEval budget g t x with
      | .bailout => .bailout
      | .invalid e => .invalid e
      | .ok vx =>
        match fastEvalTuple budget g ts xs with
        | .bailout => .bailout
        | .invalid e => .invalid e
        | .ok vxs => .ok (vx :: vxs)
    | _, _ => .invalid (.typeMismatch "tuple_arity")

  def fastEvalMap (budget : Nat) (g : TypeGraph) (valTy : Ty) :
      List (String × WireVal) → FastResult (List (String × WireVal))
    | [] => .ok []
    | (k, v) :: rest =>
      match fastEval budget g valTy v with
      | .bailout => .bailout
      | .invalid e => .invalid e
      | .ok vv =>
        match fastEvalMap budget g valTy rest with
        | .bailout => .bailout
        | .invalid e => .invalid e
        | .ok vrest => .ok ((k, vv) :: vrest)

  def fastEvalFields (budget : Nat) (g : TypeGraph) :
      List FieldEntry → List (String × WireVal) → FastResult (List (String × WireVal))
    | [], _ => .ok []
    | (fname, fty, fm) :: rest, entries =>
      let pres := (lookupPresence entries fname).withDefault fm.defaultVal
      let fieldRes : FastResult (Option WireVal) :=
        match pres with
        | .absent =>
          if fm.requiredOnWire then .invalid (.missingField fname)
          else .ok none
        | .null =>
          if fm.nullable then .ok (some .null)
          else .invalid (.typeMismatch "non-null")
        | .present v =>
          match fastEval budget g fty v with
          | .ok v' => .ok (some v')
          | .invalid e => .invalid e
          | .bailout => .bailout
      match fieldRes with
      | .bailout => .bailout
      | .invalid e => .invalid e
      | .ok optV =>
        match fastEvalFields budget g rest entries with
        | .bailout => .bailout
        | .invalid e => .invalid e
        | .ok tail =>
          match optV with
          | none => .ok tail
          | some v' => .ok ((fname, v') :: tail)

  def fastEvalUnion (budget : Nat) (g : TypeGraph) :
      List (String × Ty) → WireVal → FastResult WireVal
    | [], _ => .invalid .unionNoMatch
    | (_, t) :: rest, w =>
      match fastEval budget g t w with
      | .ok v => .ok v
      | .bailout => .bailout -- CRITICAL: never fall through to later branches on bailout!
      | .invalid _ => fastEvalUnion budget g rest w
end

/-- Top-level AOT compiled evaluator: falls back to `refEval` strictly on `.bailout`. -/
def compiledEval (budget fuel : Nat) (g : TypeGraph) (ty : Ty) (w : WireVal) :
    Except EvalErr WireVal :=
  match fastEval budget g ty w with
  | .ok v => .ok v
  | .invalid e => .error e
  | .bailout => refEval fuel g ty w

/-- Soundness invariant: whenever `fastEval budget` decides (`.ok` or `.invalid`)
    and `budget ≤ fuel`, its answer is IDENTICAL to `refEval fuel`! -/
private def FastMatchesRef {α : Type} (fast : FastResult α) (ref : Except EvalErr α) : Prop :=
  match fast with
  | .ok v => ref = .ok v
  | .invalid e => ref = .error e
  | .bailout => True

mutual
  theorem fastEval_matches_refEval (budget fuel : Nat) (hle : budget ≤ fuel)
      (g : TypeGraph) (ty : Ty) (w : WireVal) :
      FastMatchesRef (fastEval budget g ty w) (refEval fuel g ty w) := by
    cases budget with
    | zero =>
      simp [fastEval, FastMatchesRef]
    | succ b' =>
      cases fuel with
      | zero => omega
      | succ f' =>
        have hle' : b' ≤ f' := Nat.le_of_succ_le_succ hle
        cases ty with
        | any => simp [fastEval, refEval, FastMatchesRef]
        | null =>
          cases w <;> simp [fastEval, refEval, FastMatchesRef]
        | bool =>
          cases w <;> simp [fastEval, refEval, FastMatchesRef]
        | int width =>
          cases w <;> simp only [fastEval, refEval]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · split <;> simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
        | str minLen maxLen =>
          cases w <;> simp only [fastEval, refEval]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · split <;> simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
        | litStr expected =>
          cases w <;> simp only [fastEval, refEval]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · split <;> simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
        | array elem =>
          cases w <;> simp only [fastEval, refEval]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · rename_i items
            have ih := fastEvalList_matches_refEvalList b' f' hle' g elem items
            cases hfl : fastEvalList b' g elem items <;>
              simp [hfl, FastMatchesRef] at ih ⊢ <;> simp [ih]
          · simp [FastMatchesRef]
        | tuple elems =>
          cases w <;> simp only [fastEval, refEval]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · rename_i items
            have ih := fastEvalTuple_matches_refEvalTuple b' f' hle' g elems items
            cases hft : fastEvalTuple b' g elems items <;>
              simp [hft, FastMatchesRef] at ih ⊢ <;> simp [ih]
          · simp [FastMatchesRef]
        | map valTy =>
          cases w <;> simp only [fastEval, refEval]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · rename_i entries
            have ih := fastEvalMap_matches_refEvalMap b' f' hle' g valTy entries
            cases hfm : fastEvalMap b' g valTy entries <;>
              simp [hfm, FastMatchesRef] at ih ⊢ <;> simp [ih]
        | record fields closed =>
          cases w <;> simp only [fastEval, refEval]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · simp [FastMatchesRef]
          · rename_i entries
            split
            · simp [FastMatchesRef]
            · have ih := fastEvalFields_matches_refEvalFields b' f' hle' g fields entries
              cases hff : fastEvalFields b' g fields entries <;>
                simp [hff, FastMatchesRef] at ih ⊢ <;> simp [ih]
        | union _ variants =>
          simp only [fastEval, refEval]
          exact fastEvalUnion_matches_refEvalUnion b' f' hle' g variants w
        | ref id =>
          simp only [fastEval, refEval]
          cases hl : g.lookup id with
          | none => simp [FastMatchesRef]
          | some target => exact fastEval_matches_refEval b' f' hle' g target w
        | boxedRef id =>
          simp only [fastEval, refEval]
          cases hl : g.lookup id with
          | none => simp [FastMatchesRef]
          | some target => exact fastEval_matches_refEval b' f' hle' g target w

  theorem fastEvalList_matches_refEvalList (budget fuel : Nat) (hle : budget ≤ fuel)
      (g : TypeGraph) (elem : Ty) :
      ∀ items : List WireVal,
        FastMatchesRef (fastEvalList budget g elem items) (refEvalList fuel g elem items)
    | [] => by simp [fastEvalList, refEvalList, FastMatchesRef]
    | x :: xs => by
      simp only [fastEvalList, refEvalList]
      have ihx := fastEval_matches_refEval budget fuel hle g elem x
      cases hx : fastEval budget g elem x <;> simp [hx, FastMatchesRef] at ihx ⊢
      · rw [ihx]
        have ihxs := fastEvalList_matches_refEvalList budget fuel hle g elem xs
        cases hxs : fastEvalList budget g elem xs <;>
          simp [hxs, FastMatchesRef] at ihxs ⊢ <;> simp [ihxs]
      · rw [ihx]

  theorem fastEvalTuple_matches_refEvalTuple (budget fuel : Nat) (hle : budget ≤ fuel)
      (g : TypeGraph) :
      ∀ (elems : List Ty) (items : List WireVal),
        FastMatchesRef (fastEvalTuple budget g elems items) (refEvalTuple fuel g elems items)
    | [], [] => by simp [fastEvalTuple, refEvalTuple, FastMatchesRef]
    | [], _ :: _ => by simp [fastEvalTuple, refEvalTuple, FastMatchesRef]
    | _ :: _, [] => by simp [fastEvalTuple, refEvalTuple, FastMatchesRef]
    | t :: ts, x :: xs => by
      simp only [fastEvalTuple, refEvalTuple]
      have ihx := fastEval_matches_refEval budget fuel hle g t x
      cases hx : fastEval budget g t x <;> simp [hx, FastMatchesRef] at ihx ⊢
      · rw [ihx]
        have ihts := fastEvalTuple_matches_refEvalTuple budget fuel hle g ts xs
        cases hts : fastEvalTuple budget g ts xs <;>
          simp [hts, FastMatchesRef] at ihts ⊢ <;> simp [ihts]
      · rw [ihx]

  theorem fastEvalMap_matches_refEvalMap (budget fuel : Nat) (hle : budget ≤ fuel)
      (g : TypeGraph) (valTy : Ty) :
      ∀ entries : List (String × WireVal),
        FastMatchesRef (fastEvalMap budget g valTy entries) (refEvalMap fuel g valTy entries)
    | [] => by simp [fastEvalMap, refEvalMap, FastMatchesRef]
    | (k, v) :: rest => by
      simp only [fastEvalMap, refEvalMap]
      have ihv := fastEval_matches_refEval budget fuel hle g valTy v
      cases hv : fastEval budget g valTy v <;> simp [hv, FastMatchesRef] at ihv ⊢
      · rw [ihv]
        have ihr := fastEvalMap_matches_refEvalMap budget fuel hle g valTy rest
        cases hr : fastEvalMap budget g valTy rest <;>
          simp [hr, FastMatchesRef] at ihr ⊢ <;> simp [ihr]
      · rw [ihv]

  theorem fastEvalFields_matches_refEvalFields (budget fuel : Nat) (hle : budget ≤ fuel)
      (g : TypeGraph) :
      ∀ (fields : List FieldEntry) (entries : List (String × WireVal)),
        FastMatchesRef (fastEvalFields budget g fields entries) (refEvalFields fuel g fields entries)
    | [], _ => by simp [fastEvalFields, refEvalFields, FastMatchesRef]
    | (fname, fty, fm) :: rest, entries => by
      simp only [fastEvalFields, refEvalFields]
      cases hp : (lookupPresence entries fname).withDefault fm.defaultVal with
      | absent =>
        cases fm.requiredOnWire <;> simp [FastMatchesRef]
        have ihr := fastEvalFields_matches_refEvalFields budget fuel hle g rest entries
        cases hr : fastEvalFields budget g rest entries <;>
          simp [hr, FastMatchesRef] at ihr ⊢ <;> simp [ihr]
      | null =>
        cases fm.nullable <;> simp [FastMatchesRef]
        have ihr := fastEvalFields_matches_refEvalFields budget fuel hle g rest entries
        cases hr : fastEvalFields budget g rest entries <;>
          simp [hr, FastMatchesRef] at ihr ⊢ <;> simp [ihr]
      | present v =>
        have ihv := fastEval_matches_refEval budget fuel hle g fty v
        cases hv : fastEval budget g fty v <;> simp [hv, FastMatchesRef] at ihv ⊢
        · rw [ihv]
          have ihr := fastEvalFields_matches_refEvalFields budget fuel hle g rest entries
          cases hr : fastEvalFields budget g rest entries <;>
            simp [hr, FastMatchesRef] at ihr ⊢ <;> simp [ihr]
        · rw [ihv]

  theorem fastEvalUnion_matches_refEvalUnion (budget fuel : Nat) (hle : budget ≤ fuel)
      (g : TypeGraph) :
      ∀ (variants : List (String × Ty)) (w : WireVal),
        FastMatchesRef (fastEvalUnion budget g variants w) (refEvalUnion fuel g variants w)
    | [], _ => by simp [fastEvalUnion, refEvalUnion, FastMatchesRef]
    | (_, t) :: rest, w => by
      simp only [fastEvalUnion, refEvalUnion]
      have iht := fastEval_matches_refEval budget fuel hle g t w
      cases ht : fastEval budget g t w <;> simp [ht, FastMatchesRef] at iht ⊢
      · rw [iht]
      · rw [iht]
        exact fastEvalUnion_matches_refEvalUnion budget fuel hle g rest w
end

/-- Theorem 3a (100% AOT Fast-Path Semantic Parity):
    For every `budget ≤ fuel`, `compiledEval` returns the EXACT same result
    (both canonicalized value AND error) as `refEval`. -/
theorem compiledEval_eq_refEval (budget fuel : Nat) (hle : budget ≤ fuel)
    (g : TypeGraph) (ty : Ty) (w : WireVal) :
    compiledEval budget fuel g ty w = refEval fuel g ty w := by
  unfold compiledEval
  have hm := fastEval_matches_refEval budget fuel hle g ty w
  cases hf : fastEval budget g ty w <;> simp [hf, FastMatchesRef] at hm ⊢ <;> exact hm.symm

/-- Buggy 2-valued union evaluator (models catching depth overflow as `INVALID` inside `union`). -/
def buggyTwoValuedUnion (budget : Nat) (g : TypeGraph) :
    List (String × Ty) → WireVal → FastResult WireVal
  | [], _ => .invalid .unionNoMatch
  | (_, t) :: rest, w =>
    match fastEval budget g t w with
    | .ok v => .ok v
    | .invalid _ | .bailout => buggyTwoValuedUnion budget g rest w

/-- Theorem 3b (Union Bailout Non-Capture Counterexample):
    If a fast-path treats `.bailout` as branch rejection inside `union`,
    branch 1 (`record { x: int53, tag: "first" (default) }`) overflows budget=1
    and the 2-valued union silently picks branch 2 (`.any`, returning the raw
    un-defaulted object `{}` instead of `{ x: 1, tag: "first" }`)! -/
theorem twoValuedUnion_silent_wrong_branch_counterexample :
    let g : TypeGraph := { defs := [] }
    let branch1 : Ty := .record [
      mkField "x" (.int .int53),
      mkField "tag" (.str none none) (requiredOnWire := false) (defaultVal := some (.str "first"))
    ] true
    let u : Ty := .union none [("b1", branch1), ("b2", .any)]
    let input : WireVal := .obj [("x", .int 1)]
    refEval 10 g u input = .ok (.obj [("x", .int 1), ("tag", .str "first")]) ∧
    compiledEval 2 10 g u input = refEval 10 g u input ∧
    buggyTwoValuedUnion 1 g [("b1", branch1), ("b2", .any)] input = .ok (.obj [("x", .int 1)]) := by
  refine ⟨?_, ?_, ?_⟩
  · simp [refEval, refEvalUnion, refEvalFields, lookupPresence, Presence.withDefault,
      mkField, IntWidth.inBounds, minSafeInt53, maxSafeInt53, strBoundsOk]
  · exact compiledEval_eq_refEval 2 10 (by omega) _ _ _
  · simp [buggyTwoValuedUnion, fastEval, fastEvalFields, lookupPresence,
      Presence.withDefault, mkField]

end TypedEndpoints.WireCore
