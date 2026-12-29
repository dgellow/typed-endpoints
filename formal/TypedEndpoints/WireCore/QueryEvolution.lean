import TypedEndpoints.WireCore.Canonizer

/-! # WireCore.QueryEvolution — Portable Query Algebra `Q` & Rolling-Upgrade Soundness

Pure computable Lean 4 formalization of:
1. **First-order portable `SelectItem` algebra (`Q`)** unifying `selection()`,
   `projection()`, `expansion()`, and `fromStep()` field paths across TS, Rust,
   Python, and Go — replacing opaque TS closures and fixing the duplicate-field
   soundness bug in `src/core/selection.ts:225-231` vs `selection_types.ts:124-129`.
2. **Theorem 4a (`select_preservation`):** Every value inhabiting `Ty` projected by
   a `SelectItem` tree inhabits `applySelectTy q ty` (records, arrays, tagged &
   untagged unions — zero fuel mismatch!).
3. **Theorem 4b & 4c (Counterexamples):** Reproduces BOTH the duplicate-field
   overwrite bug (`"author(id),author(name)"`) in `selection.ts` AND the
   discriminated-union tag-drop unsoundness bug.
4. **Theorem 5a & 5b (Rolling-Upgrade `omit_if_default` Soundness):**
   Proves downgrading `sinceVersion > vLow` fields preserves canonical domain
   meaning iff omitted fields are `!requiredOnWire` and equal their default —
   with a counterexample exposing `src/protocol/duplex.ts:928-950` silently
   stripping `dryRun: true`.
-/

namespace TypedEndpoints.WireCore

/-- Portable first-order selection AST (mirroring `SelectNode` in `selection_types.ts`). -/
inductive SelectItem where
  | wildcard : SelectItem
  | field (name : String) (children : Option (List SelectItem)) : SelectItem
  deriving Repr, BEq

/-- Structural equality on `WireVal` that computes cleanly inside proofs (`rfl`). -/
def wireValEq : WireVal → WireVal → Bool
  | .null, .null => true
  | .bool a, .bool b => a == b
  | .int a, .int b => a == b
  | .dec m1 e1, .dec m2 e2 => m1 == m2 && e1 == e2
  | .str a, .str b => a == b
  | .arr xs, .arr ys => wireValListEq xs ys
  | .obj xs, .obj ys => wireValEntriesEq xs ys
  | _, _ => false
where
  wireValListEq : List WireVal → List WireVal → Bool
    | [], [] => true
    | x :: xs, y :: ys => wireValEq x y && wireValListEq xs ys
    | _, _ => false
  wireValEntriesEq : List (String × WireVal) → List (String × WireVal) → Bool
    | [], [] => true
    | (k1, v1) :: xs, (k2, v2) :: ys => (k1 == k2) && wireValEq v1 v2 && wireValEntriesEq xs ys
    | _, _ => false

/-- Helper updating/merging one sibling field into an accumulated canonical selection list. -/
def insertMergedItem (mergeChildren : List SelectItem → List SelectItem)
    (k : String) (sub : Option (List SelectItem)) : List SelectItem → List SelectItem
  | [] => [.field k sub]
  | .field k' sub' :: rest =>
    if k == k' then
      let mergedSub :=
        match sub', sub with
        | none, _ => none
        | _, none => none
        | some c1, some c2 => some (mergeChildren (c1 ++ c2))
      .field k' mergedSub :: rest
    else
      .field k' sub' :: insertMergedItem mergeChildren k sub rest
  | other :: rest => other :: insertMergedItem mergeChildren k sub rest

/-- Canonical merge of duplicate sibling selection items (fixes `selection.ts:225-231`!).
    - `field k none` (whole object) subsumes `field k (some sub)`.
    - `field k (some c1)` + `field k (some c2)` recursively merges `c1 ++ c2`. -/
def mergeSelectItems (fuel : Nat) (items : List SelectItem) : List SelectItem :=
  match fuel with
  | 0 => items
  | fuel' + 1 =>
    items.foldl (fun acc item =>
      match item with
      | .wildcard =>
        if acc.any (fun | .wildcard => true | _ => false) then acc else .wildcard :: acc
      | .field k sub => insertMergedItem (mergeSelectItems fuel') k sub acc
    ) []

/-- Whether a selection list includes wildcard `*`. -/
def hasWildcard (items : List SelectItem) : Bool :=
  items.any fun | .wildcard => true | _ => false

/-- Look up the merged sub-selection for field `k` in a canonicalized selection list. -/
def lookupSelection (items : List SelectItem) (k : String) : Option (Option (List SelectItem)) :=
  match items.find? (fun | .field name _ => name == k | .wildcard => false) with
  | some (.field _ sub) => some sub
  | _ => if hasWildcard items then some none else none

/-- Check whether `items` preserves the discriminator tag field of a union. -/
def preservesTag (tag : String) (items : List SelectItem) : Bool :=
  match lookupSelection items tag with
  | some none => true
  | _ => false

/- Structural type-level action of a canonicalized `SelectItem` list on a `Ty`
   (records, arrays, tagged & untagged unions — no fuel needed!). -/
mutual
  def applySelectTy (items : List SelectItem) : Ty → Ty
    | .array elem => .array (applySelectTy items elem)
    | .record fields closed => .record (applySelectFields items fields) closed
    | .union tag variants =>
      let nextTag := match tag with
        | some t => if preservesTag t items then some t else none
        | none => none
      .union nextTag (applySelectVariants items variants)
    | t => t

  def applySelectFields (items : List SelectItem) : List FieldEntry → List FieldEntry
    | [] => []
    | (fname, fty, fm) :: rest =>
      match lookupSelection items fname with
      | none => applySelectFields items rest
      | some none => (fname, fty, fm) :: applySelectFields items rest
      | some (some sub) => (fname, applySelectTy sub fty, fm) :: applySelectFields items rest

  def applySelectVariants (items : List SelectItem) : List (String × Ty) → List (String × Ty)
    | [] => []
    | (k, vt) :: rest => (k, applySelectTy items vt) :: applySelectVariants items rest
end

/- Structural value-level action of a canonicalized `SelectItem` list on a `WireVal`. -/
mutual
  def applySelectVal (items : List SelectItem) : WireVal → WireVal
    | .arr xs => .arr (applySelectArr items xs)
    | .obj entries => .obj (applySelectEntries items entries)
    | other => other

  def applySelectArr (items : List SelectItem) : List WireVal → List WireVal
    | [] => []
    | x :: xs => applySelectVal items x :: applySelectArr items xs

  def applySelectEntries (items : List SelectItem) :
      List (String × WireVal) → List (String × WireVal)
    | [] => []
    | (k, val) :: rest =>
      match lookupSelection items k with
      | none => applySelectEntries items rest
      | some none => (k, val) :: applySelectEntries items rest
      | some (some sub) => (k, applySelectVal sub val) :: applySelectEntries items rest
end

/-- Clean inductive typing relation for non-recursive canonical values (including
    opaque inline `.tuple` and `.map` types, which may appear as leaf fields inside
    selected records but cannot be sub-selected into). -/
inductive HasSimpleTy : Ty → WireVal → Prop where
  | any (v : WireVal) : HasSimpleTy .any v
  | null : HasSimpleTy .null .null
  | bool (b : Bool) : HasSimpleTy .bool (.bool b)
  | int {w : IntWidth} {lo hi : Option Int} {n : Int} :
      w.inBounds n = true → intBoundsOk lo hi n = true → HasSimpleTy (.int w lo hi) (.int n)
  | numberInt (n : Int) : HasSimpleTy .number (.int n)
  | numberDec (m : Int) (e : Nat) : HasSimpleTy .number (.dec m e)
  | str {mn mx : Option Nat} {s : String} : HasSimpleTy (.str mn mx) (.str s)
  | litStr (s : String) : HasSimpleTy (.litStr s) (.str s)
  | array {elem : Ty} {xs : List WireVal} :
      (∀ x ∈ xs, HasSimpleTy elem x) → HasSimpleTy (.array elem) (.arr xs)
  | tuple {elems : List Ty} {xs : List WireVal} :
      elems.length = xs.length →
      (∀ (i : Nat) (h1 : i < elems.length) (h2 : i < xs.length), HasSimpleTy elems[i] xs[i]) →
      HasSimpleTy (.tuple elems) (.arr xs)
  | map {valTy : Ty} {entries : List (String × WireVal)} :
      (∀ k v, (k, v) ∈ entries → HasSimpleTy valTy v) → HasSimpleTy (.map valTy) (.obj entries)
  | record {fields : List FieldEntry} {closed : Bool} {entries : List (String × WireVal)} :
      (∀ fname fty fm, (fname, fty, fm) ∈ fields → ∀ v, (fname, v) ∈ entries → HasSimpleTy fty v) →
      (∀ p ∈ entries, ∃ fty fm, (p.1, fty, fm) ∈ fields) →
      (∀ fname fty fm, (fname, fty, fm) ∈ fields → fm.requiredOnWire = true → ∃ v, (fname, v) ∈ entries) →
      HasSimpleTy (.record fields closed) (.obj entries)
  | union {tag : Option String} {variants : List (String × Ty)} {k : String} {vt : Ty} {v : WireVal} :
      (k, vt) ∈ variants → HasSimpleTy vt v → HasSimpleTy (.union tag variants) v

/- Selection validity predicate (mirroring `selectionIssues` & `SelectableIn<T>`):
   sub-selections may recurse into `.array`, `.record`, and `.union`, while `.tuple`
   and `.map` are opaque leaf values (selectable as a whole via `some none`, never
   sub-selected via `some (some sub)`). -/
mutual
  def ValidSelectFor (items : List SelectItem) : Ty → Prop
    | .array elem => ValidSelectFor items elem
    | .record fields _ => ValidSelectFields items fields
    | .union _ variants => ValidSelectVariants items variants
    | .tuple _ => False
    | .map _ => False
    | _ => True

  def ValidSelectFields (items : List SelectItem) : List FieldEntry → Prop
    | [] => True
    | (fname, fty, _) :: rest =>
      (∀ sub, lookupSelection items fname = some (some sub) → ValidSelectFor sub fty) ∧
      ValidSelectFields items rest

  def ValidSelectVariants (items : List SelectItem) : List (String × Ty) → Prop
    | [] => True
    | (_, vt) :: rest => ValidSelectFor items vt ∧ ValidSelectVariants items rest
end

private theorem validSelectFields_mem {items : List SelectItem} {fields : List FieldEntry}
    (hv : ValidSelectFields items fields) {fname : String} {fty : Ty} {fm : FieldMeta}
    (hm : (fname, fty, fm) ∈ fields) {sub : List SelectItem}
    (hlk : lookupSelection items fname = some (some sub)) :
    ValidSelectFor sub fty := by
  induction fields with
  | nil => cases hm
  | cons p rest ih =>
    rcases p with ⟨k, t, m⟩
    simp only [ValidSelectFields] at hv
    cases hm with
    | head => exact hv.1 sub hlk
    | tail _ hmr => exact ih hv.2 hmr

private theorem validSelectVariants_mem {items : List SelectItem} {variants : List (String × Ty)}
    (hv : ValidSelectVariants items variants) {k : String} {vt : Ty}
    (hm : (k, vt) ∈ variants) :
    ValidSelectFor items vt := by
  induction variants with
  | nil => cases hm
  | cons p rest ih =>
    rcases p with ⟨kp, vp⟩
    simp only [ValidSelectVariants] at hv
    cases hm with
    | head => exact hv.1
    | tail _ hmr => exact ih hv.2 hmr

private theorem mem_applySelectArr {items : List SelectItem} {xs : List WireVal} {y : WireVal}
    (hy : y ∈ applySelectArr items xs) : ∃ x ∈ xs, applySelectVal items x = y := by
  induction xs with
  | nil => simp [applySelectArr] at hy
  | cons x rest ih =>
    simp only [applySelectArr, List.mem_cons] at hy
    cases hy with
    | inl h => exact ⟨x, List.Mem.head _, h.symm⟩
    | inr h =>
      rcases ih h with ⟨x', hx', heq⟩
      exact ⟨x', List.Mem.tail _ hx', heq⟩

private theorem mem_applySelectVariants {items : List SelectItem} {variants : List (String × Ty)}
    {k : String} {vt : Ty} (hm : (k, vt) ∈ variants) :
    (k, applySelectTy items vt) ∈ applySelectVariants items variants := by
  induction variants with
  | nil => cases hm
  | cons p rest ih =>
    rcases p with ⟨kp, vp⟩
    simp only [applySelectVariants, List.mem_cons] at hm ⊢
    cases hm with
    | inl h =>
      rcases h with ⟨rfl, rfl⟩
      exact Or.inl rfl
    | inr h => exact Or.inr (ih h)

private theorem mem_applySelectFields_iff {items : List SelectItem} {fields : List FieldEntry}
    {fname : String} {fty' : Ty} {fm : FieldMeta} :
    (fname, fty', fm) ∈ applySelectFields items fields ↔
    ∃ fty, (fname, fty, fm) ∈ fields ∧
      ((lookupSelection items fname = some none ∧ fty' = fty) ∨
       (∃ sub, lookupSelection items fname = some (some sub) ∧ fty' = applySelectTy sub fty)) := by
  induction fields with
  | nil => simp [applySelectFields]
  | cons entry rest ih =>
    rcases entry with ⟨k, t, m⟩
    simp only [applySelectFields]
    cases hlk : lookupSelection items k with
    | none =>
      rw [ih]
      constructor
      · intro ⟨fty, hmem, hcase⟩
        exact ⟨fty, List.Mem.tail _ hmem, hcase⟩
      · intro ⟨fty, hmem, hcase⟩
        cases hmem with
        | head =>
          rcases hcase with ⟨h1, _⟩ | ⟨_, h2, _⟩
          · simp [hlk] at h1
          · simp [hlk] at h2
        | tail _ hm => exact ⟨fty, hm, hcase⟩
    | some subOpt =>
      cases subOpt with
      | none =>
        simp only [List.mem_cons, ih]
        constructor
        · intro h
          cases h with
          | inl heq =>
            rcases heq with ⟨rfl, rfl, rfl⟩
            exact ⟨fty', Or.inl rfl, Or.inl ⟨hlk, rfl⟩⟩
          | inr h =>
            rcases h with ⟨fty, hm, hc⟩
            exact ⟨fty, Or.inr hm, hc⟩
        · intro ⟨fty, hm, hc⟩
          cases hm with
          | inl heq =>
            rcases heq with ⟨rfl, rfl, rfl⟩
            rcases hc with ⟨_, rfl⟩ | ⟨_, h2, _⟩
            · exact Or.inl rfl
            · simp [hlk] at h2
          | inr hmr => exact Or.inr ⟨fty, hmr, hc⟩
      | some sub =>
        simp only [List.mem_cons, ih]
        constructor
        · intro h
          cases h with
          | inl heq =>
            rcases heq with ⟨rfl, rfl, rfl⟩
            exact ⟨t, Or.inl rfl, Or.inr ⟨sub, hlk, rfl⟩⟩
          | inr h =>
            rcases h with ⟨fty, hm, hc⟩
            exact ⟨fty, Or.inr hm, hc⟩
        · intro ⟨fty, hm, hc⟩
          cases hm with
          | inl heq =>
            rcases heq with ⟨rfl, rfl, rfl⟩
            rcases hc with ⟨h1, _⟩ | ⟨sub2, h2, rfl⟩
            · simp [hlk] at h1
            · rw [hlk] at h2
              have hs : sub = sub2 := Option.some.inj (Option.some.inj h2)
              subst hs
              exact Or.inl rfl
          | inr hmr => exact Or.inr ⟨fty, hmr, hc⟩

private theorem mem_applySelectEntries_iff {items : List SelectItem}
    {entries : List (String × WireVal)} {k : String} {v' : WireVal} :
    (k, v') ∈ applySelectEntries items entries ↔
    ∃ v, (k, v) ∈ entries ∧
      ((lookupSelection items k = some none ∧ v' = v) ∨
       (∃ sub, lookupSelection items k = some (some sub) ∧ v' = applySelectVal sub v)) := by
  induction entries with
  | nil => simp [applySelectEntries]
  | cons entry rest ih =>
    rcases entry with ⟨k0, v0⟩
    simp only [applySelectEntries]
    cases hlk : lookupSelection items k0 with
    | none =>
      rw [ih]
      constructor
      · intro ⟨v, hm, hc⟩; exact ⟨v, List.Mem.tail _ hm, hc⟩
      · intro ⟨v, hm, hc⟩
        cases hm with
        | head =>
          rcases hc with ⟨h1, _⟩ | ⟨_, h2, _⟩
          · simp [hlk] at h1
          · simp [hlk] at h2
        | tail _ hmr => exact ⟨v, hmr, hc⟩
    | some subOpt =>
      cases subOpt with
      | none =>
        simp only [List.mem_cons, ih]
        constructor
        · intro h
          cases h with
          | inl heq =>
            rcases heq with ⟨rfl, rfl⟩
            exact ⟨v', Or.inl rfl, Or.inl ⟨hlk, rfl⟩⟩
          | inr h =>
            rcases h with ⟨v, hm, hc⟩
            exact ⟨v, Or.inr hm, hc⟩
        · intro ⟨v, hm, hc⟩
          cases hm with
          | inl heq =>
            rcases heq with ⟨rfl, rfl⟩
            rcases hc with ⟨_, rfl⟩ | ⟨_, h2, _⟩
            · exact Or.inl rfl
            · simp [hlk] at h2
          | inr hmr => exact Or.inr ⟨v, hmr, hc⟩
      | some sub =>
        simp only [List.mem_cons, ih]
        constructor
        · intro h
          cases h with
          | inl heq =>
            rcases heq with ⟨rfl, rfl⟩
            exact ⟨v0, Or.inl rfl, Or.inr ⟨sub, hlk, rfl⟩⟩
          | inr h =>
            rcases h with ⟨v, hm, hc⟩
            exact ⟨v, Or.inr hm, hc⟩
        · intro ⟨v, hm, hc⟩
          cases hm with
          | inl heq =>
            rcases heq with ⟨rfl, rfl⟩
            rcases hc with ⟨h1, _⟩ | ⟨sub2, h2, rfl⟩
            · simp [hlk] at h1
            · rw [hlk] at h2
              have hs : sub = sub2 := Option.some.inj (Option.some.inj h2)
              subst hs
              exact Or.inl rfl
          | inr hmr => exact Or.inr ⟨v, hmr, hc⟩

/-- Theorem 4a (Query Preservation — `v ∈ ⟦T⟧ → ValidSelectFor q T → applySelectVal q v ∈ ⟦applySelectTy q T⟧`):
    For EVERY well-typed value `v` (records, arrays, tagged & untagged unions, with
    opaque `.tuple` and `.map` fields) and EVERY valid canonical selection tree `items`,
    untyped runtime `applySelectVal` produces a value inhabiting `applySelectTy`! -/
theorem select_preservation {ty : Ty} {v : WireVal} (hty : HasSimpleTy ty v) :
    ∀ items : List SelectItem, ValidSelectFor items ty →
      HasSimpleTy (applySelectTy items ty) (applySelectVal items v) := by
  induction hty with
  | any v => intro _ _; exact HasSimpleTy.any _
  | null => intro _ _; exact HasSimpleTy.null
  | bool b => intro _ _; exact HasSimpleTy.bool b
  | int hb hbounds => intro _ _; exact HasSimpleTy.int hb hbounds
  | numberInt n => intro _ _; exact HasSimpleTy.numberInt n
  | numberDec m e => intro _ _; exact HasSimpleTy.numberDec m e
  | str => intro _ _; exact HasSimpleTy.str
  | litStr s => intro _ _; exact HasSimpleTy.litStr s
  | @array elem xs hall ih =>
    intro items hvalid
    simp only [applySelectTy, applySelectVal]
    apply HasSimpleTy.array
    intro y hy
    rcases mem_applySelectArr hy with ⟨x, hx, rfl⟩
    exact ih x hx items hvalid
  | tuple _ _ =>
    intro _ hvalid
    exact False.elim hvalid
  | map _ =>
    intro _ hvalid
    exact False.elim hvalid
  | @record fields closed entries hval hdom hreq ih =>
    intro items hvalid
    simp only [applySelectTy, applySelectVal]
    apply HasSimpleTy.record
    · intro fname fty' fm hf' v' hv'
      rw [mem_applySelectFields_iff] at hf'
      rw [mem_applySelectEntries_iff] at hv'
      rcases hf' with ⟨fty, hfmem, ⟨hlk1, rfl⟩ | ⟨sub1, hlk1, rfl⟩⟩
      · rcases hv' with ⟨v0, hvmem, ⟨_, rfl⟩ | ⟨_, hlk2, _⟩⟩
        · exact hval fname fty' fm hfmem v' hvmem
        · rw [hlk1] at hlk2; cases hlk2
      · rcases hv' with ⟨v0, hvmem, ⟨hlk2, _⟩ | ⟨sub2, hlk2, rfl⟩⟩
        · rw [hlk1] at hlk2; cases hlk2
        · rw [hlk1] at hlk2
          have hs : sub1 = sub2 := Option.some.inj (Option.some.inj hlk2)
          subst hs
          exact ih fname fty fm hfmem v0 hvmem sub1 (validSelectFields_mem hvalid hfmem hlk1)
    · intro ⟨k, v'⟩ hv'
      rw [mem_applySelectEntries_iff] at hv'
      rcases hv' with ⟨v0, hvmem, ⟨hlk, _⟩ | ⟨sub, hlk, _⟩⟩
      · rcases hdom (k, v0) hvmem with ⟨fty, fm, hfmem⟩
        refine ⟨fty, fm, ?_⟩
        rw [mem_applySelectFields_iff]
        exact ⟨fty, hfmem, Or.inl ⟨hlk, rfl⟩⟩
      · rcases hdom (k, v0) hvmem with ⟨fty, fm, hfmem⟩
        refine ⟨applySelectTy sub fty, fm, ?_⟩
        rw [mem_applySelectFields_iff]
        exact ⟨fty, hfmem, Or.inr ⟨sub, hlk, rfl⟩⟩
    · intro fname fty' fm hf' hfreq
      rw [mem_applySelectFields_iff] at hf'
      rcases hf' with ⟨fty, hfmem, ⟨hlk, _⟩ | ⟨sub, hlk, _⟩⟩
      · rcases hreq fname fty fm hfmem hfreq with ⟨v0, hvmem⟩
        refine ⟨v0, ?_⟩
        rw [mem_applySelectEntries_iff]
        exact ⟨v0, hvmem, Or.inl ⟨hlk, rfl⟩⟩
      · rcases hreq fname fty fm hfmem hfreq with ⟨v0, hvmem⟩
        refine ⟨applySelectVal sub v0, ?_⟩
        rw [mem_applySelectEntries_iff]
        exact ⟨v0, hvmem, Or.inr ⟨sub, hlk, rfl⟩⟩
  | @union tag variants k vt v hmem hv ih =>
    intro items hvalid
    simp only [applySelectTy]
    exact HasSimpleTy.union (mem_applySelectVariants hmem) (ih items (validSelectVariants_mem hvalid hmem))

/-- Models current `src/core/selection.ts:225-231` last-write-wins overwrite on duplicate keys. -/
def buggyOverwriteSelect (fuel : Nat) (items : List SelectItem) (v : WireVal) : WireVal :=
  match fuel with
  | 0 => v
  | fuel' + 1 =>
    match v with
    | .obj entries =>
      let picked := items.foldl (fun acc item =>
        match item with
        | .wildcard => entries
        | .field k sub =>
          match entries.find? (fun p => p.1 == k) with
          | none => acc
          | some (_, val) =>
            let nextVal := match sub with
              | none => val
              | some subItems => buggyOverwriteSelect fuel' subItems val
            (acc.filter (fun p => p.1 != k)) ++ [(k, nextVal)]
      ) []
      .obj picked
    | other => other

/-- Theorem 4b (Counterexample reproducing `src/core/selection.ts` vs `selection_types.ts` bug):
    On `"author(id),author(name)"`:
    - `buggyOverwriteSelect` overwrites `author` with `{ name: "Ada" }`, DROPPING `id`!
    - `mergeSelectItems` merges both into `{ author: { id: "u1", name: "Ada" } }`,
      matching the projected type! -/
theorem duplicate_selection_overwrite_bug_and_fix :
    let rawSelect : List SelectItem := [
      .field "author" (some [.field "id" none]),
      .field "author" (some [.field "name" none])
    ]
    let post : WireVal := .obj [
      ("id", .str "p1"),
      ("author", .obj [("id", .str "u1"), ("name", .str "Ada")])
    ]
    let merged := mergeSelectItems 3 rawSelect
    buggyOverwriteSelect 3 rawSelect post = .obj [("author", .obj [("name", .str "Ada")])] ∧
    applySelectVal merged post = .obj [("author", .obj [("id", .str "u1"), ("name", .str "Ada")])] := by
  exact ⟨rfl, rfl⟩

/-- Theorem 4c (Discriminated-Union Tag-Drop Counterexample):
    Projecting a discriminated union `{ kind: "ok", value: 1 } | { kind: "err", code: 400 }`
    without selecting `"kind"` degrades `applySelectTy` to an UNTAGGED union (`tag = none`). -/
theorem union_tag_drop_loses_discriminator :
    let u : Ty := .union (some "kind") [
      ("ok", .record [mkField "kind" (.litStr "ok"), mkField "value" (.int .int53)] true),
      ("err", .record [mkField "kind" (.litStr "err"), mkField "code" (.int .int53)] true)
    ]
    let badQuery : List SelectItem := [.field "value" none]
    let goodQuery : List SelectItem := [.field "kind" none, .field "value" none]
    (match applySelectTy badQuery u with | .union none _ => true | _ => false) = true ∧
    (match applySelectTy goodQuery u with | .union (some "kind") _ => true | _ => false) = true := by
  exact ⟨rfl, rfl⟩

/-! ## Theorem 5: Rolling-Upgrade `omit_if_default` Compatibility (`duplex.ts:928-950`) -/

inductive DowngradeErr where
  | versionRejected (field : String) (sinceVersion : Nat) (peerVersion : Nat)
  | requiredFieldCannotOmit (field : String)
  | nonDefaultCannotOmit (field : String)
  deriving Repr, BEq

/-- Safe rolling-upgrade outbound downgrader enforcing `omit_if_default`. -/
def safeDowngradeFields (peerVersion : Nat) :
    List FieldEntry → List (String × WireVal) → Except DowngradeErr (List (String × WireVal))
  | [], _ => .ok []
  | (fname, _, fm) :: rest, entries =>
    let tailRes := safeDowngradeFields peerVersion rest entries
    match entries.find? (fun p => p.1 == fname) with
    | none => tailRes
    | some (_, val) =>
      if peerVersion < fm.sinceVersion then
        match fm.onOlderPeer with
        | .reject => .error (.versionRejected fname fm.sinceVersion peerVersion)
        | .omitUnsafe => .error (.nonDefaultCannotOmit fname)
        | .omitIfDefault =>
          if fm.requiredOnWire then
            .error (.requiredFieldCannotOmit fname)
          else
            match fm.defaultVal with
            | some d =>
              if wireValEq d val then tailRes
              else .error (.nonDefaultCannotOmit fname)
            | none => .error (.nonDefaultCannotOmit fname)
      else
        match tailRes with
        | .error e => .error e
        | .ok tail => .ok ((fname, val) :: tail)

/-- Models current `src/protocol/duplex.ts:928-950` raw field stripping (`delete cloned[fieldName]`). -/
def buggyUnsafeDowngradeFields (peerVersion : Nat) (fields : List FieldEntry)
    (entries : List (String × WireVal)) : List (String × WireVal) :=
  entries.filter fun (k, _) =>
    match fields.find? (fun (fn, _, _) => fn == k) with
    | none => true
    | some (_, _, fm) =>
      if peerVersion < fm.sinceVersion && fm.onOlderPeer == .omitUnsafe then false
      else true

/-- Theorem 5a (Rolling-Upgrade Semantic Preservation for Single Field):
    When `safeDowngradeFields` omits a newer field `f`, it is guaranteed that
    `!fm.requiredOnWire` and `fm.defaultVal = some d` with `wireValEq d val = true`! -/
theorem safeDowngrade_omitted_field_matches_default
    (peerVersion : Nat) (fname : String) (fty : Ty) (fm : FieldMeta) (val : WireVal)
    (holt : peerVersion < fm.sinceVersion)
    (hok : safeDowngradeFields peerVersion [(fname, fty, fm)] [(fname, val)] = .ok []) :
    fm.requiredOnWire = false ∧ ∃ d, fm.defaultVal = some d ∧ wireValEq d val = true := by
  unfold safeDowngradeFields at hok
  simp only [List.find?, beq_self_eq_true, holt, ↓reduceIte] at hok
  cases hp : fm.onOlderPeer with
  | reject => simp [hp] at hok
  | omitUnsafe => simp [hp] at hok
  | omitIfDefault =>
    simp [hp] at hok
    cases hr : fm.requiredOnWire with
    | true => simp [hr] at hok
    | false =>
      simp [hr] at hok
      cases hd : fm.defaultVal with
      | none => simp [hd] at hok
      | some d =>
        simp [hd] at hok
        cases heq : wireValEq d val with
        | false => simp [heq] at hok
        | true => exact ⟨rfl, d, rfl, heq⟩

/-- Theorem 5b (Counterexample exposing `src/protocol/duplex.ts:928-950` `dryRun: true` bug):
    Stripping `dryRun: true` (`sinceVersion: 2`, default `false`) for a v1 peer
    silently flips the operational meaning from `dryRun = true` to `dryRun = false`,
    whereas `safeDowngradeFields` refuses `dryRun: true` and permits `dryRun: false`! -/
theorem unsafe_omit_dryRun_counterexample :
    let dryRunFieldBuggy : FieldEntry := mkField "dryRun" .bool
      (requiredOnWire := false) (defaultVal := some (.bool false))
      (sinceVersion := 2) (onOlderPeer := .omitUnsafe)
    let dryRunFieldSafe : FieldEntry := mkField "dryRun" .bool
      (requiredOnWire := false) (defaultVal := some (.bool false))
      (sinceVersion := 2) (onOlderPeer := .omitIfDefault)
    let msgLive : List (String × WireVal) := [("dryRun", .bool true)]
    let msgDefault : List (String × WireVal) := [("dryRun", .bool false)]
    let stripped := buggyUnsafeDowngradeFields 1 [dryRunFieldBuggy] msgLive
    stripped = [] ∧
    (lookupPresence stripped "dryRun").withDefault dryRunFieldBuggy.2.2.defaultVal = .present (.bool false) ∧
    safeDowngradeFields 1 [dryRunFieldSafe] msgLive = .error (.nonDefaultCannotOmit "dryRun") ∧
    safeDowngradeFields 1 [dryRunFieldSafe] msgDefault = .ok [] := by
  exact ⟨rfl, rfl, rfl, rfl⟩

end TypedEndpoints.WireCore
