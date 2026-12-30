import TypedEndpoints.KernelIR.Eval

/-! # KernelIR.EvalLemmas — Generic List-Combinator Bridge Lemmas

Proves the 7 generic higher-order list-combinator bridge lemmas ONCE so
universal IR-to-spec equivalence proofs (`evalModuleFn m fn (toKVal inp) = .ok (toKVal (spec inp))`)
never repeat boilerplate induction over symbolic lists.
-/

namespace TypedEndpoints.KernelIR

/-- Specification helper matching `listRemoveFirstWhere`. -/
def listRemoveFirstWhereSpec {α : Type} (p : α → Bool) : List α → List α
  | [] => []
  | x :: xs => if p x then xs else x :: listRemoveFirstWhereSpec p xs

theorem runListAny_map {α : Type} (enc : α → KVal) (f : KVal → Except String KVal)
    (p : α → Bool) (h : ∀ a, f (enc a) = .ok (.bool (p a))) :
    ∀ xs : List α, runListAny f (xs.map enc) = .ok (xs.any p)
  | [] => rfl
  | x :: xs => by
    simp only [List.map_cons, runListAny, h x, List.any_cons]
    cases hp : p x with
    | true => rfl
    | false => simpa [hp] using runListAny_map enc f p h xs

theorem runListAll_map {α : Type} (enc : α → KVal) (f : KVal → Except String KVal)
    (p : α → Bool) (h : ∀ a, f (enc a) = .ok (.bool (p a))) :
    ∀ xs : List α, runListAll f (xs.map enc) = .ok (xs.all p)
  | [] => rfl
  | x :: xs => by
    simp only [List.map_cons, runListAll, h x, List.all_cons]
    cases hp : p x with
    | false => rfl
    | true => simpa [hp] using runListAll_map enc f p h xs

theorem runListFilter_map {α : Type} (enc : α → KVal) (f : KVal → Except String KVal)
    (p : α → Bool) (h : ∀ a, f (enc a) = .ok (.bool (p a))) :
    ∀ xs : List α, runListFilter f (xs.map enc) = .ok ((xs.filter p).map enc)
  | [] => rfl
  | x :: xs => by
    simp only [List.map_cons, runListFilter, h x, List.filter_cons]
    cases hp : p x with
    | true =>
      have ih := runListFilter_map enc f p h xs
      simp [ih]
    | false =>
      simpa using runListFilter_map enc f p h xs

theorem runListMap_map {α β : Type} (encA : α → KVal) (encB : β → KVal)
    (f : KVal → Except String KVal) (g : α → β)
    (h : ∀ a, f (encA a) = .ok (encB (g a))) :
    ∀ xs : List α, runListMap f (xs.map encA) = .ok ((xs.map g).map encB)
  | [] => rfl
  | x :: xs => by
    simp only [List.map_cons, runListMap, h x]
    have ih := runListMap_map encA encB f g h xs
    simp [ih]

theorem runListFind_map {α : Type} (enc : α → KVal) (f : KVal → Except String KVal)
    (p : α → Bool) (h : ∀ a, f (enc a) = .ok (.bool (p a))) :
    ∀ xs : List α,
      runListFind f (xs.map enc) =
        .ok (match xs.find? p with | none => .none | some a => .some (enc a))
  | [] => rfl
  | x :: xs => by
    simp only [List.map_cons, runListFind, h x, List.find?_cons]
    cases hp : p x with
    | true => rfl
    | false => simpa [hp] using runListFind_map enc f p h xs

theorem runListRemoveFirstWhere_map {α : Type} (enc : α → KVal) (f : KVal → Except String KVal)
    (p : α → Bool) (h : ∀ a, f (enc a) = .ok (.bool (p a))) :
    ∀ xs : List α,
      runListRemoveFirstWhere f (xs.map enc) = .ok ((listRemoveFirstWhereSpec p xs).map enc)
  | [] => rfl
  | x :: xs => by
    simp only [List.map_cons, runListRemoveFirstWhere, h x, listRemoveFirstWhereSpec]
    cases hp : p x with
    | true => rfl
    | false =>
      have ih := runListRemoveFirstWhere_map enc f p h xs
      simp [ih]

theorem runListFold_map {α β : Type} (encA : α → KVal) (encB : β → KVal)
    (f : KVal → KVal → Except String KVal) (step : β → α → β)
    (h : ∀ b a, f (encB b) (encA a) = .ok (encB (step b a))) :
    ∀ (xs : List α) (init : β),
      runListFold f (encB init) (xs.map encA) = .ok (encB (xs.foldl step init))
  | [], _ => rfl
  | x :: xs, init => by
    simp only [List.map_cons, runListFold, h init x, List.foldl_cons]
    exact runListFold_map encA encB f step h xs (step init x)

theorem listContains_str_map (xs : List String) (s : String) :
    ((xs.map KVal.str).any fun x => kValEq x (.str s)) = xs.contains s := by
  induction xs with
  | nil => rfl
  | cons hd tl ih =>
    simp only [List.map_cons, List.any_cons, kValEq, List.contains_cons, ih]
    by_cases h : hd = s
    · subst h; simp
    · have h1 : (hd == s) = false := beq_false_of_ne h
      have h2 : (s == hd) = false := beq_false_of_ne (Ne.symm h)
      simp [h1, h2]

/-! ### Compositional `evalExprWith` Lemmas (Zero Lambda-Body Unfolding) -/

theorem evalExprWith_letIn {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {name : String} {rhs body : KExpr} {rv : KVal} {res : Except String KVal}
    (hr : evalExprWith c ce env rhs = .ok rv)
    (hb : evalExprWith c ce ((name, rv) :: env) body = res) :
    evalExprWith c ce env (.letIn name rhs body) = res := by
  simp only [evalExprWith, hr, hb]

theorem evalExprWith_ifThenElse {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {cond t e : KExpr} {b : Bool} {res : Except String KVal}
    (hc : evalExprWith c ce env cond = .ok (.bool b))
    (hbr : evalExprWith c ce env (if b then t else e) = res) :
    evalExprWith c ce env (.ifThenElse cond t e) = res := by
  simp only [evalExprWith, hc]
  cases b <;> simpa using hbr

theorem evalExprWith_and {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {ba bb : Bool}
    (ha : evalExprWith c ce env a = .ok (.bool ba))
    (hb : evalExprWith c ce env b = .ok (.bool bb)) :
    evalExprWith c ce env (.bin .and a b) = .ok (.bool (ba && bb)) := by
  simp only [evalExprWith, ha]
  cases ba <;> simp [hb]

theorem evalExprWith_or {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {ba bb : Bool}
    (ha : evalExprWith c ce env a = .ok (.bool ba))
    (hb : evalExprWith c ce env b = .ok (.bool bb)) :
    evalExprWith c ce env (.bin .or a b) = .ok (.bool (ba || bb)) := by
  simp only [evalExprWith, ha]
  cases ba <;> simp [hb]

theorem evalExprWith_not {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {e : KExpr} {b : Bool}
    (he : evalExprWith c ce env e = .ok (.bool b)) :
    evalExprWith c ce env (.unary .not e) = .ok (.bool (!b)) := by
  simp [evalExprWith, he, evalUnary]

theorem evalExprWith_eq_str {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {sa sb : String}
    (ha : evalExprWith c ce env a = .ok (.str sa))
    (hb : evalExprWith c ce env b = .ok (.str sb)) :
    evalExprWith c ce env (.bin .eq a b) = .ok (.bool (sa == sb)) := by
  simp [evalExprWith, ha, hb, evalBin, kValEq]

theorem evalExprWith_ne_str {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {sa sb : String}
    (ha : evalExprWith c ce env a = .ok (.str sa))
    (hb : evalExprWith c ce env b = .ok (.str sb)) :
    evalExprWith c ce env (.bin .ne a b) = .ok (.bool (sa != sb)) := by
  simp [evalExprWith, ha, hb, evalBin, kValEq, bne]

theorem evalExprWith_eq_int {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .eq a b) = .ok (.bool (na == nb)) := by
  simp [evalExprWith, ha, hb, evalBin, kValEq]

theorem evalExprWith_ne_int {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .ne a b) = .ok (.bool (na != nb)) := by
  simp [evalExprWith, ha, hb, evalBin, kValEq, bne]

theorem evalExprWith_le_int {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .le a b) = .ok (.bool (decide (na ≤ nb))) := by
  simp [evalExprWith, ha, hb, evalBin]

theorem evalExprWith_lt_int {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .lt a b) = .ok (.bool (decide (na < nb))) := by
  simp [evalExprWith, ha, hb, evalBin]

theorem evalExprWith_gt_int {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .gt a b) = .ok (.bool (decide (na > nb))) := by
  simp [evalExprWith, ha, hb, evalBin]

theorem evalExprWith_ge_int {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .ge a b) = .ok (.bool (decide (na ≥ nb))) := by
  simp [evalExprWith, ha, hb, evalBin]

theorem evalExprWith_add {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .add a b) = .ok (.int (satAdd na nb)) := by
  simp [evalExprWith, ha, hb, evalBin]

theorem evalExprWith_sub {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .sub a b) = .ok (.int (satSub na nb)) := by
  simp [evalExprWith, ha, hb, evalBin]

theorem evalExprWith_mul {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .mul a b) = .ok (.int (satMul na nb)) := by
  simp [evalExprWith, ha, hb, evalBin]

theorem evalExprWith_max {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .max a b) = .ok (.int (if na ≥ nb then na else nb)) := by
  simp [evalExprWith, ha, hb, evalBin]

theorem evalExprWith_min {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {a b : KExpr} {na nb : Int}
    (ha : evalExprWith c ce env a = .ok (.int na))
    (hb : evalExprWith c ce env b = .ok (.int nb)) :
    evalExprWith c ce env (.bin .min a b) = .ok (.int (if na ≤ nb then na else nb)) := by
  simp [evalExprWith, ha, hb, evalBin]

theorem evalExprWith_listContains_str {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {xs item : KExpr} {ls : List String} {s : String}
    (hxs : evalExprWith c ce env xs = .ok (.listVal (ls.map KVal.str)))
    (hi : evalExprWith c ce env item = .ok (.str s)) :
    evalExprWith c ce env (.listContains xs item) = .ok (.bool (ls.contains s)) := by
  simp only [evalExprWith, hxs, hi, listContains_str_map]

theorem evalExprWith_listAny {α : Type} {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {xs pred : KExpr} {binder : String} {ls : List α}
    (enc : α → KVal) (p : α → Bool)
    (hxs : evalExprWith c ce env xs = .ok (.listVal (ls.map enc)))
    (hp : ∀ a, evalExprWith c ce ((binder, enc a) :: env) pred = .ok (.bool (p a))) :
    evalExprWith c ce env (.listAny xs binder pred) = .ok (.bool (ls.any p)) := by
  simp only [evalExprWith, hxs,
    runListAny_map enc (fun v => evalExprWith c ce ((binder, v) :: env) pred) p hp ls]

theorem evalExprWith_listFilter {α : Type} {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {xs pred : KExpr} {binder : String} {ls : List α}
    (enc : α → KVal) (p : α → Bool)
    (hxs : evalExprWith c ce env xs = .ok (.listVal (ls.map enc)))
    (hp : ∀ a, evalExprWith c ce ((binder, enc a) :: env) pred = .ok (.bool (p a))) :
    evalExprWith c ce env (.listFilter xs binder pred) = .ok (.listVal ((ls.filter p).map enc)) := by
  simp only [evalExprWith, hxs,
    runListFilter_map enc (fun v => evalExprWith c ce ((binder, v) :: env) pred) p hp ls]

theorem evalExprWith_listMap {α β : Type} {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {xs body : KExpr} {binder : String} {ls : List α}
    (encA : α → KVal) (encB : β → KVal) (g : α → β)
    (hxs : evalExprWith c ce env xs = .ok (.listVal (ls.map encA)))
    (hg : ∀ a, evalExprWith c ce ((binder, encA a) :: env) body = .ok (encB (g a))) :
    evalExprWith c ce env (.listMap xs binder body) = .ok (.listVal ((ls.map g).map encB)) := by
  simp only [evalExprWith, hxs,
    runListMap_map encA encB (fun v => evalExprWith c ce ((binder, v) :: env) body) g hg ls]

theorem evalExprWith_listFind {α : Type} {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {xs pred : KExpr} {binder : String} {ls : List α}
    (enc : α → KVal) (p : α → Bool)
    (hxs : evalExprWith c ce env xs = .ok (.listVal (ls.map enc)))
    (hp : ∀ a, evalExprWith c ce ((binder, enc a) :: env) pred = .ok (.bool (p a))) :
    evalExprWith c ce env (.listFind xs binder pred) =
      .ok (match ls.find? p with | none => .none | some a => .some (enc a)) := by
  simp only [evalExprWith, hxs,
    runListFind_map enc (fun v => evalExprWith c ce ((binder, v) :: env) pred) p hp ls]

theorem evalExprWith_listRemoveFirstWhere {α : Type} {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {xs pred : KExpr} {binder : String} {ls : List α}
    (enc : α → KVal) (p : α → Bool)
    (hxs : evalExprWith c ce env xs = .ok (.listVal (ls.map enc)))
    (hp : ∀ a, evalExprWith c ce ((binder, enc a) :: env) pred = .ok (.bool (p a))) :
    evalExprWith c ce env (.listRemoveFirstWhere xs binder pred) =
      .ok (.listVal ((listRemoveFirstWhereSpec p ls).map enc)) := by
  simp only [evalExprWith, hxs,
    runListRemoveFirstWhere_map enc (fun v => evalExprWith c ce ((binder, v) :: env) pred) p hp ls]

theorem evalExprWith_listFold {α β : Type} {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {xs init body : KExpr} {ab ib : String} {ls : List α} {z : β}
    (encA : α → KVal) (encB : β → KVal) (step : β → α → β)
    (hxs : evalExprWith c ce env xs = .ok (.listVal (ls.map encA)))
    (hinit : evalExprWith c ce env init = .ok (encB z))
    (hstep : ∀ b a, evalExprWith c ce ((ib, encA a) :: (ab, encB b) :: env) body = .ok (encB (step b a))) :
    evalExprWith c ce env (.listFold xs init ab ib body) = .ok (encB (ls.foldl step z)) := by
  simp only [evalExprWith, hxs, hinit,
    runListFold_map encA encB (fun acc v => evalExprWith c ce ((ib, v) :: (ab, acc) :: env) body) step hstep ls z]

theorem evalExprWith_matchOption_none {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {scrut onNone onSome : KExpr} {binder : String} {res : Except String KVal}
    (hs : evalExprWith c ce env scrut = .ok .none)
    (hn : evalExprWith c ce env onNone = res) :
    evalExprWith c ce env (.matchOption scrut onNone binder onSome) = res := by
  simp only [evalExprWith, hs, hn]

theorem evalExprWith_matchOption_some {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {scrut onNone onSome : KExpr} {binder : String} {v : KVal} {res : Except String KVal}
    (hs : evalExprWith c ce env scrut = .ok (.some v))
    (hm : evalExprWith c ce ((binder, v) :: env) onSome = res) :
    evalExprWith c ce env (.matchOption scrut onNone binder onSome) = res := by
  simp only [evalExprWith, hs, hm]

theorem evalEnumArms_eq {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {variant : String} :
    ∀ {arms : List (String × KExpr)} {armBody : KExpr},
      arms.find? (fun p => p.1 == variant) = some (variant, armBody) →
      evalEnumArms c ce env variant arms = evalExprWith c ce env armBody
  | [], _, h => by cases h
  | (v, body) :: rest, armBody, h => by
    simp only [List.find?_cons, evalEnumArms] at h ⊢
    cases hv : (v == variant) with
    | true =>
      rw [hv] at h; simp only at h
      cases h; rfl
    | false =>
      rw [hv] at h; simp only [Bool.false_eq_true, ↓reduceIte]
      exact evalEnumArms_eq h

theorem evalExprWith_matchEnum {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {enumName variant : String} {scrut : KExpr}
    {arms : List (String × KExpr)} {armBody : KExpr} {res : Except String KVal}
    (hs : evalExprWith c ce env scrut = .ok (.enumVal enumName variant))
    (ha : arms.find? (fun p => p.1 == variant) = some (variant, armBody))
    (hb : evalExprWith c ce env armBody = res) :
    evalExprWith c ce env (.matchEnum enumName scrut arms) = res := by
  simp only [evalExprWith, hs, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
  rw [evalEnumArms_eq ha, hb]

theorem evalExprWith_call {c : KEnv} {ce : String → KVal → Except String KVal}
    {env : KEnv} {fnName : String} {arg : KExpr} {av : KVal} {res : Except String KVal}
    (ha : evalExprWith c ce env arg = .ok av)
    (hc : ce fnName av = res) :
    evalExprWith c ce env (.call fnName arg) = res := by
  simp only [evalExprWith, ha, hc]

end TypedEndpoints.KernelIR
