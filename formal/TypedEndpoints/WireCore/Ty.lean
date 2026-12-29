/-! # WireCore.Ty — Equirecursive P-Time Wire Types, 3-State Presence & Host Realizability

Pure computable Lean 4 core (zero `noncomputable`, zero `sorry`) capturing the
real cross-host wire boundary of an end-to-end API:

1. **Static-`$ref` Regular Tree Grammar** (Attouche et al., POPL 2024):
   forbids dynamic-scope `$dynamicRef`, keeping validation in **P**.
2. **3-State Field Presence (`Absent | Null | Present a`):**
   explicitly separates missing keys `{}` from `{"k": null}` and `{"k": v}`,
   matching Rust `MaybeAbsent<T>` and TypeScript `exactOptionalPropertyTypes`.
   Defaults fire *exclusively* on `.absent`, never overwriting `.null`.
3. **Host-Realizable Scalar Widths (`Int53` vs `Int64Str`/`UnsafeU64`):**
   proves `Int53` bounds preserve exact IEEE-754 integer fidelity across JS/TS,
   Python, Rust, and Go, with a machine-checked counterexample (`2^53 + 1`)
   exposing the `u64` precision hazard in `src/rust/models.ts:23`.
4. **Minimal Value-Type Cycle Boxing (`WellFoundedLayout`):**
   formalizes unboxed direct-containment acyclicity for value-type targets
   (Rust `Box<T>`, Zig, C) and proves certificate-checked topological ranking
   implies `WellFoundedLayout` (and full cycle boxing always eliminates cycles).
-/

namespace TypedEndpoints.WireCore

/-- Three-state wire field presence distinguishing `{}` from `{"k": null}` from `{"k": v}`. -/
inductive Presence (α : Type) where
  | absent : Presence α
  | null : Presence α
  | present (val : α) : Presence α
  deriving DecidableEq, Repr, BEq

/-- Apply a field default strictly on `.absent` (never overwriting an explicit `.null`). -/
def Presence.withDefault {α : Type} (p : Presence α) (d : Option α) : Presence α :=
  match p, d with
  | .absent, some v => .present v
  | _, _ => p

/-- Theorem 1a: Applying a default NEVER overwrites an explicit JSON `null`. -/
theorem presence_default_preserves_null {α : Type} (d : Option α) :
    (Presence.null : Presence α).withDefault d = .null := rfl

/-- Theorem 1b: Applying a default fills `.present v` iff the wire field was `.absent`. -/
theorem presence_default_fires_on_absent {α : Type} (v : α) :
    (Presence.absent : Presence α).withDefault (some v) = .present v := rfl

/-- Theorem 1c: Applying a default leaves an explicit `.present x` untouched. -/
theorem presence_default_preserves_present {α : Type} (x : α) (d : Option α) :
    (Presence.present x).withDefault d = .present x := rfl

/-- Maximum safe exact integer in IEEE-754 binary64 (`Number.MAX_SAFE_INTEGER = 2^53 - 1`). -/
def maxSafeInt53 : Int := 9007199254740991
def minSafeInt53 : Int := -9007199254740991

/-- Whether an integer is representable without precision loss in JSON/JS IEEE-754 binary64. -/
def isJsSafeInt (n : Int) : Bool :=
  decide (minSafeInt53 ≤ n ∧ n ≤ maxSafeInt53)

/-- Exact IEEE-754 binary64 integer rounding model around the `2^53` boundary:
    integers in `[-(2^53-1), 2^53-1]` round-trip identically; odd integers in
    `[2^53 + 1, 2^54 - 1]` round to the nearest even integer (losing the LSB). -/
def ieee754RoundInt (n : Int) : Int :=
  if minSafeInt53 ≤ n ∧ n ≤ maxSafeInt53 then
    n
  else if 9007199254740992 ≤ n ∧ n ≤ 18014398509481984 then
    if n % 2 == 0 then n
    else if ((n - 1) / 2) % 2 == 0 then n - 1
    else n + 1
  else
    n

/-- Scalar integer width contract across heterogeneous hosts. -/
inductive IntWidth where
  | int53      -- [-2^53+1, 2^53-1], exact JSON number on every host
  | int32      -- [-2^31, 2^31-1], exact JSON number on every host
  | uint32     -- [0, 2^32-1], exact JSON number on every host
  | int64Str   -- 64-bit signed, wire-encoded as JSON decimal string (exact on JS)
  | uint64Str  -- 64-bit unsigned, wire-encoded as JSON decimal string (exact on JS)
  | unsafeU64  -- raw JSON number `[0, 2^64-1]` (models `src/rust/models.ts:23`)
  deriving DecidableEq, Repr, BEq

def IntWidth.inBounds (w : IntWidth) (n : Int) : Bool :=
  match w with
  | .int53 => decide (minSafeInt53 ≤ n ∧ n ≤ maxSafeInt53)
  | .int32 => decide (-2147483648 ≤ n ∧ n ≤ 2147483647)
  | .uint32 => decide (0 ≤ n ∧ n ≤ 4294967295)
  | .int64Str => decide (-9223372036854775808 ≤ n ∧ n ≤ 9223372036854775807)
  | .uint64Str => decide (0 ≤ n ∧ n ≤ 18446744073709551615)
  | .unsafeU64 => decide (0 ≤ n ∧ n ≤ 18446744073709551615)

def IntWidth.wireIsJsonNumber : IntWidth → Bool
  | .int53 | .int32 | .uint32 | .unsafeU64 => true
  | .int64Str | .uint64Str => false

/-- Cross-host JSON round-trip of an integer under width `w`:
    string-encoded widths survive verbatim; JSON-number widths pass through IEEE-754. -/
def crossHostIntRoundTrip (w : IntWidth) (n : Int) : Int :=
  if w.wireIsJsonNumber then ieee754RoundInt n else n

/-- Theorem 1d (Cross-Host `Int53` Fidelity): Every `int53`, `int32`, `uint32`,
    `int64Str`, and `uint64Str` value round-trips losslessly across JS/Rust/Python. -/
theorem safe_widths_roundtrip_exact (w : IntWidth) (n : Int)
    (hw : w ≠ .unsafeU64) (hb : w.inBounds n = true) :
    crossHostIntRoundTrip w n = n := by
  cases w with
  | int53 =>
    simp only [IntWidth.inBounds, decide_eq_true_eq] at hb
    simp [crossHostIntRoundTrip, IntWidth.wireIsJsonNumber, ieee754RoundInt, hb.1, hb.2]
  | int32 =>
    simp only [IntWidth.inBounds, decide_eq_true_eq] at hb
    have h1 : minSafeInt53 ≤ n := by unfold minSafeInt53; omega
    have h2 : n ≤ maxSafeInt53 := by unfold maxSafeInt53; omega
    simp [crossHostIntRoundTrip, IntWidth.wireIsJsonNumber, ieee754RoundInt, h1, h2]
  | uint32 =>
    simp only [IntWidth.inBounds, decide_eq_true_eq] at hb
    have h1 : minSafeInt53 ≤ n := by unfold minSafeInt53; omega
    have h2 : n ≤ maxSafeInt53 := by unfold maxSafeInt53; omega
    simp [crossHostIntRoundTrip, IntWidth.wireIsJsonNumber, ieee754RoundInt, h1, h2]
  | int64Str =>
    simp [crossHostIntRoundTrip, IntWidth.wireIsJsonNumber]
  | uint64Str =>
    simp [crossHostIntRoundTrip, IntWidth.wireIsJsonNumber]
  | unsafeU64 =>
    exact False.elim (hw rfl)

/-- Machine-checked counterexample exposing `src/rust/models.ts:23` (`u64` over JSON):
    `2^53 + 1 = 9007199254740993` is a valid `unsafeU64`, yet JS JSON parsing
    silently corrupts it to `9007199254740992`. -/
theorem unsafeU64_js_corruption_counterexample :
    ∃ n : Int,
      IntWidth.unsafeU64.inBounds n = true ∧
      crossHostIntRoundTrip .unsafeU64 n ≠ n := by
  refine ⟨9007199254740993, ?_, ?_⟩
  · decide
  · decide

/-- Policy for fields introduced in `sinceVersion > negotiatedVersion`. -/
inductive OlderPeerPolicy where
  | reject        -- fail fast with `DuplexVersionError`
  | omitIfDefault -- safe downgrade ONLY if `!requiredOnWire` and value equals default
  | omitUnsafe    -- models current `duplex.ts:928-950` raw deletion without default check
  deriving DecidableEq, Repr, BEq

/-- Check optional inclusive min/max bounds on an integer wire value. -/
def intBoundsOk (minVal maxVal : Option Int) (n : Int) : Bool :=
  let minOk := match minVal with | none => true | some lo => decide (lo ≤ n)
  let maxOk := match maxVal with | none => true | some hi => decide (n ≤ hi)
  minOk && maxOk

/-- Portable JSON wire values (finite JSON tree). -/
inductive WireVal where
  | null : WireVal
  | bool (b : Bool) : WireVal
  | int (n : Int) : WireVal
  /-- Non-integer JSON decimal number (`mantissa * 10^(-exponent)`), distinct from `.int` and `.str`. -/
  | dec (mantissa : Int) (exponent : Nat) : WireVal
  | str (s : String) : WireVal
  | arr (items : List WireVal) : WireVal
  | obj (entries : List (String × WireVal)) : WireVal
  deriving Repr, BEq

/-- Non-recursive per-field wire metadata (separating field flags from `Ty` avoids mutual inductives!). -/
structure FieldMeta where
  requiredOnWire : Bool := true
  nullable : Bool := false
  defaultVal : Option WireVal := none
  sinceVersion : Nat := 1
  onOlderPeer : OlderPeerPolicy := .reject
  deriving Repr, BEq

/-- Portable static-`$ref` wire type AST (Attouche POPL 2024 P-time fragment). -/
inductive Ty where
  | any : Ty
  | null : Ty
  | bool : Ty
  | int (width : IntWidth) (minVal : Option Int := none) (maxVal : Option Int := none) : Ty
  | number : Ty
  | str (minLen : Option Nat) (maxLen : Option Nat) : Ty
  | litStr (value : String) : Ty
  | array (elem : Ty) : Ty
  /-- Fixed-length inline value tuple (e.g. Rust `(T1, T2)` — unboxed!). -/
  | tuple (elems : List Ty) : Ty
  /-- Homogeneous string-keyed map (e.g. `z.record(z.string(), V)`, Rust `HashMap`/`BTreeMap` — heap-indirected). -/
  | map (val : Ty) : Ty
  | record (fields : List (String × Ty × FieldMeta)) (closed : Bool) : Ty
  | union (tag : Option String) (variants : List (String × Ty)) : Ty
  /-- Direct (unboxed) reference to a named definition in `TypeGraph`. -/
  | ref (id : String) : Ty
  /-- Heap-indirected (boxed, e.g. Rust `Box<T>`) reference breaking value cycles. -/
  | boxedRef (id : String) : Ty
  deriving Repr, BEq

/-- Field descriptor alias for ergonomic record construction. -/
abbrev FieldEntry := String × Ty × FieldMeta

def mkField (name : String) (ty : Ty)
    (requiredOnWire : Bool := true)
    (nullable : Bool := false)
    (defaultVal : Option WireVal := none)
    (sinceVersion : Nat := 1)
    (onOlderPeer : OlderPeerPolicy := .reject) : FieldEntry :=
  (name, ty, { requiredOnWire, nullable, defaultVal, sinceVersion, onOlderPeer })

/-- Closed static-`$ref` type graph (finite map from definition name to `Ty`). -/
structure TypeGraph where
  defs : List (String × Ty)
  deriving Repr, BEq

def TypeGraph.lookup (g : TypeGraph) (id : String) : Option Ty :=
  (g.defs.find? (fun p => p.1 == id)).map Prod.snd

/- Direct (unboxed, stack-inline) `ref` targets reachable from `t` without crossing
   an `array` (`Vec<T>`) or `boxedRef` (`Box<T>`). -/
mutual
  def Ty.directRefs : Ty → List String
    | .any | .null | .bool | .int _ _ _ | .number | .str _ _ | .litStr _ => []
    | .array _ => []       -- heap-indirected (`Vec<T>`)
    | .map _ => []         -- heap-indirected (`HashMap<String, V>` / `BTreeMap<String, V>`)
    | .boxedRef _ => []    -- heap-indirected (`Box<T>`)
    | .ref id => [id]
    | .tuple elems => directRefsElems elems
    | .record fields _ => directRefsFields fields
    | .union _ variants => directRefsVariants variants

  def directRefsElems : List Ty → List String
    | [] => []
    | t :: rest => t.directRefs ++ directRefsElems rest

  def directRefsFields : List FieldEntry → List String
    | [] => []
    | (_, t, _) :: rest => t.directRefs ++ directRefsFields rest

  def directRefsVariants : List (String × Ty) → List String
    | [] => []
    | (_, t) :: rest => t.directRefs ++ directRefsVariants rest
end

/-- One step in the direct-unboxed containment graph of `g`:
    `DirectEdge g u v` means value type `u` stores `v` inline without heap indirection. -/
def DirectEdge (g : TypeGraph) (u v : String) : Prop :=
  ∃ t, g.lookup u = some t ∧ v ∈ t.directRefs

/-- Transitive reachability in the unboxed containment graph. -/
inductive DirectPath (g : TypeGraph) : String → String → Prop where
  | step {u v : String} : DirectEdge g u v → DirectPath g u v
  | trans {u v w : String} : DirectEdge g u v → DirectPath g v w → DirectPath g u w

/-- A `TypeGraph` has a finite stack layout in value-type targets (Rust/Zig/C) iff
    no definition reaches itself via unboxed direct containment (`WellFoundedLayout`). -/
def WellFoundedLayout (g : TypeGraph) : Prop :=
  ∀ id, ¬ DirectPath g id id

/-- Certificate-checked topological ranking: every unboxed edge `u → v` strictly
    decreases rank (`rank v < rank u`). -/
def ValidLayoutRank (g : TypeGraph) (rank : String → Nat) : Prop :=
  ∀ u v, DirectEdge g u v → rank v < rank u

/-- Lemma: along any unboxed path `u →+ v`, a valid ranking strictly decreases. -/
theorem directPath_rank_lt {g : TypeGraph} {rank : String → Nat}
    (hr : ValidLayoutRank g rank) {u v : String} (hp : DirectPath g u v) :
    rank v < rank u := by
  induction hp with
  | step he => exact hr _ _ he
  | trans he _ ih => exact Nat.lt_trans ih (hr _ _ he)

/-- Theorem 2a (Certificate Soundness for `WellFoundedLayout`):
    Any `TypeGraph` admitting a valid topological rank over direct unboxed edges
    is guaranteed free of infinite-size value cycles (`WellFoundedLayout g`). -/
theorem wellFoundedLayout_of_rank {g : TypeGraph} {rank : String → Nat}
    (hr : ValidLayoutRank g rank) : WellFoundedLayout g := by
  intro id hp
  exact Nat.lt_irrefl (rank id) (directPath_rank_lt hr hp)

/-- Executable rank certificate checker used by `te-oracle` on real `Contract` JSON. -/
def checkRankCert (g : TypeGraph) (rank : String → Nat) : Bool :=
  g.defs.all fun (u, t) =>
    t.directRefs.all fun v => decide (rank v < rank u)

/-- Helper linking `List.find?` back to list membership. -/
private theorem lookup_mem_defs {g : TypeGraph} {u : String} {t : Ty}
    (h : g.lookup u = some t) : (u, t) ∈ g.defs := by
  unfold TypeGraph.lookup at h
  cases hf : g.defs.find? (fun p => p.1 == u) with
  | none => simp [hf] at h
  | some p =>
    simp [hf] at h
    have hmem := List.mem_of_find?_eq_some hf
    have heq := List.find?_some hf
    have hpu : p.1 = u := by simpa using heq
    cases p with
    | mk k v =>
      simp only at h hpu
      subst hpu; subst h
      exact hmem

/-- Theorem 2b (Executable Checker Soundness):
    If `checkRankCert g rank = true`, then `WellFoundedLayout g` holds unconditionally! -/
theorem checkRankCert_sound (g : TypeGraph) (rank : String → Nat)
    (h : checkRankCert g rank = true) : WellFoundedLayout g := by
  apply wellFoundedLayout_of_rank (rank := rank)
  intro u v ⟨t, hlook, hv⟩
  have hmem := lookup_mem_defs hlook
  unfold checkRankCert at h
  rw [List.all_eq_true] at h
  have hu := h (u, t) hmem
  rw [List.all_eq_true] at hu
  exact of_decide_eq_true (hu v hv)

/- Box all direct references in `t` selected by `toBox`. -/
mutual
  def Ty.boxRefsIn (toBox : String → Bool) : Ty → Ty
    | .ref id => if toBox id then .boxedRef id else .ref id
    | .tuple elems => .tuple (boxElems toBox elems)
    | .record fields closed => .record (boxFields toBox fields) closed
    | .union tag variants => .union tag (boxVariants toBox variants)
    | .array elem => .array (elem.boxRefsIn toBox)
    | .map val => .map (val.boxRefsIn toBox)
    | t => t

  def boxElems (toBox : String → Bool) : List Ty → List Ty
    | [] => []
    | t :: rest => t.boxRefsIn toBox :: boxElems toBox rest

  def boxFields (toBox : String → Bool) : List FieldEntry → List FieldEntry
    | [] => []
    | (k, t, m) :: rest => (k, t.boxRefsIn toBox, m) :: boxFields toBox rest

  def boxVariants (toBox : String → Bool) : List (String × Ty) → List (String × Ty)
    | [] => []
    | (k, t) :: rest => (k, t.boxRefsIn toBox) :: boxVariants toBox rest
end

mutual
  theorem boxAll_directRefs_empty : ∀ t : Ty, (t.boxRefsIn (fun _ => true)).directRefs = []
    | .any | .null | .bool | .int _ _ _ | .number | .str _ _ | .litStr _ | .array _ | .map _ | .ref _ | .boxedRef _ => rfl
    | .tuple elems => boxAll_directRefsElems_empty elems
    | .record fields _ => boxAll_directRefsFields_empty fields
    | .union _ variants => boxAll_directRefsVariants_empty variants

  theorem boxAll_directRefsElems_empty :
      ∀ es : List Ty, directRefsElems (boxElems (fun _ => true) es) = []
    | [] => rfl
    | t :: rest => by
      simp [boxElems, directRefsElems, boxAll_directRefs_empty t,
        boxAll_directRefsElems_empty rest]

  theorem boxAll_directRefsFields_empty :
      ∀ fs : List FieldEntry, directRefsFields (boxFields (fun _ => true) fs) = []
    | [] => rfl
    | (_, t, _) :: rest => by
      simp [boxFields, directRefsFields, boxAll_directRefs_empty t,
        boxAll_directRefsFields_empty rest]

  theorem boxAll_directRefsVariants_empty :
      ∀ vs : List (String × Ty), directRefsVariants (boxVariants (fun _ => true) vs) = []
    | [] => rfl
    | (_, t) :: rest => by
      simp [boxVariants, directRefsVariants, boxAll_directRefs_empty t,
        boxAll_directRefsVariants_empty rest]
end

/-- Computable topological rank synthesizer (Kahn-style iterative peeling) for `te-oracle`.
    Returns `some ranks` iff the unboxed direct-containment graph is a DAG,
    and `none` iff an unboxed value cycle exists (requiring `Box<T>`). -/
def computeLayoutRank (g : TypeGraph) : Option (List (String × Nat)) :=
  let allNames := g.defs.map Prod.fst
  let rec go (fuel : Nat) (assigned : List (String × Nat)) (nextRank : Nat) :
      Option (List (String × Nat)) :=
    let remaining := g.defs.filter fun (u, _) => !(assigned.any fun p => p.1 == u)
    if remaining.isEmpty then
      some assigned
    else
      match fuel with
      | 0 => none
      | fuel' + 1 =>
        let ready := remaining.filter fun (_, t) =>
          t.directRefs.all fun v =>
            !(allNames.contains v) || assigned.any fun p => p.1 == v
        if ready.isEmpty then
          none -- unboxed SCC cycle detected!
        else
          let newlyAssigned := ready.map fun (u, _) => (u, nextRank)
          go fuel' (newlyAssigned ++ assigned) (nextRank + 1)
  go (g.defs.length + 1) [] 1

/-- Example 1: An unboxed recursive Rust struct `BadNode = { next: BadNode }` has a direct cycle. -/
def badCyclicGraph : TypeGraph :=
  { defs := [("BadNode", .record [mkField "next" (.ref "BadNode")] true)] }

theorem badCyclicGraph_not_wellFounded : ¬ WellFoundedLayout badCyclicGraph := by
  intro hwf
  apply hwf "BadNode"
  apply DirectPath.step
  refine ⟨.record [mkField "next" (.ref "BadNode")] true, rfl, ?_⟩
  simp [Ty.directRefs, directRefsFields, mkField]

/-- Example 2: Boxing the cycle edge (`next: Box<GoodNode>`) yields a provably well-founded layout. -/
def goodBoxedGraph : TypeGraph :=
  { defs := [("GoodNode", .record [
      mkField "val" (.int .int53),
      mkField "next" (.boxedRef "GoodNode") (nullable := true)
    ] true)] }

theorem goodBoxedGraph_wellFounded : WellFoundedLayout goodBoxedGraph := by
  apply checkRankCert_sound goodBoxedGraph (fun _ => 1)
  decide

/-- Example 3: An unboxed tuple cycle `TupleNode = { pair: (TupleNode, Int53) }`
    is also non-well-founded in Rust (`(T1, T2)` is stack-inline, unlike `Vec<T>`). -/
def badCyclicTupleGraph : TypeGraph :=
  { defs := [("TupleNode", .record [
      mkField "pair" (.tuple [.ref "TupleNode", .int .int53])
    ] true)] }

theorem badCyclicTupleGraph_not_wellFounded : ¬ WellFoundedLayout badCyclicTupleGraph := by
  intro hwf
  apply hwf "TupleNode"
  apply DirectPath.step
  refine ⟨.record [mkField "pair" (.tuple [.ref "TupleNode", .int .int53])] true, rfl, ?_⟩
  simp [Ty.directRefs, directRefsFields, directRefsElems, mkField]

end TypedEndpoints.WireCore
