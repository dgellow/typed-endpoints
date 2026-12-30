import TypedEndpoints.KernelIR.Syntax

/-! # KernelIR.Eval — Pure Total Structural Interpreter

Pure, total reference semantics for `KernelIR` using structural recursion on
`(callFuel : Nat)` and `KExpr` (zero `WellFounded.fix`, zero `partial`), enabling
instant `dsimp`/`simp` reduction in universal IR-to-spec equivalence proofs.
-/

namespace TypedEndpoints.KernelIR

/-- Runtime value domain of `KernelIR`. -/
inductive KVal where
  | bool (b : Bool) : KVal
  | int (n : Int) : KVal
  | str (s : String) : KVal
  | enumVal (enumName variant : String) : KVal
  | none : KVal
  | some (v : KVal) : KVal
  | listVal (xs : List KVal) : KVal
  | structVal (structName : String) (fields : List (String × KVal)) : KVal
  deriving Repr, BEq, Inhabited

/-- Structural equality on `KVal` for scalar / enum / option-of-scalar values. -/
def kValEq : KVal → KVal → Bool
  | .bool a, .bool b => a == b
  | .int a, .int b => a == b
  | .str a, .str b => a == b
  | .enumVal e1 v1, .enumVal e2 v2 => e1 == e2 && v1 == v2
  | .none, .none => true
  | .some a, .some b => kValEq a b
  | _, _ => false

abbrev KEnv := List (String × KVal)

def lookupVal (env : KEnv) (name : String) : Option KVal :=
  (env.find? (fun p => p.1 == name)).map Prod.snd

def updateFieldList (fields : List (String × KVal)) (updates : List (String × KVal)) :
    List (String × KVal) :=
  fields.map fun (k, v) =>
    match updates.find? (fun u => u.1 == k) with
    | some (_, nv) => (k, nv)
    | none => (k, v)

def evalUnary (op : KUnaryOp) (v : KVal) : Except String KVal :=
  match op, v with
  | .not, .bool b => .ok (.bool (!b))
  | .neg, .int n => .ok (.int (satNeg n))
  | _, _ => .error s!"evalUnary type error: {reprStr op}"

def evalBin (op : KBinOp) (a b : KVal) : Except String KVal :=
  match op with
  | .eq => .ok (.bool (kValEq a b))
  | .ne => .ok (.bool (!(kValEq a b)))
  | .lt =>
    match a, b with
    | .int x, .int y => .ok (.bool (decide (x < y)))
    | _, _ => .error "evalBin lt expects int"
  | .le =>
    match a, b with
    | .int x, .int y => .ok (.bool (decide (x ≤ y)))
    | _, _ => .error "evalBin le expects int"
  | .gt =>
    match a, b with
    | .int x, .int y => .ok (.bool (decide (x > y)))
    | _, _ => .error "evalBin gt expects int"
  | .ge =>
    match a, b with
    | .int x, .int y => .ok (.bool (decide (x ≥ y)))
    | _, _ => .error "evalBin ge expects int"
  | .add =>
    match a, b with
    | .int x, .int y => .ok (.int (satAdd x y))
    | _, _ => .error "evalBin add expects int"
  | .sub =>
    match a, b with
    | .int x, .int y => .ok (.int (satSub x y))
    | _, _ => .error "evalBin sub expects int"
  | .mul =>
    match a, b with
    | .int x, .int y => .ok (.int (satMul x y))
    | _, _ => .error "evalBin mul expects int"
  | .max =>
    match a, b with
    | .int x, .int y => .ok (.int (if x ≥ y then x else y))
    | _, _ => .error "evalBin max expects int"
  | .min =>
    match a, b with
    | .int x, .int y => .ok (.int (if x ≤ y then x else y))
    | _, _ => .error "evalBin min expects int"
  | .and =>
    match a, b with
    | .bool x, .bool y => .ok (.bool (x && y))
    | _, _ => .error "evalBin and expects bool"
  | .or =>
    match a, b with
    | .bool x, .bool y => .ok (.bool (x || y))
    | _, _ => .error "evalBin or expects bool"

/-! ### Standalone structural list-combinator runners (for clean universal bridge lemmas) -/

def runListAny (f : KVal → Except String KVal) : List KVal → Except String Bool
  | [] => .ok false
  | v :: vs =>
    match f v with
    | .error e => .error e
    | .ok (.bool true) => .ok true
    | .ok (.bool false) => runListAny f vs
    | .ok _ => .error "listAny predicate must return bool"

def runListAll (f : KVal → Except String KVal) : List KVal → Except String Bool
  | [] => .ok true
  | v :: vs =>
    match f v with
    | .error e => .error e
    | .ok (.bool false) => .ok false
    | .ok (.bool true) => runListAll f vs
    | .ok _ => .error "listAll predicate must return bool"

def runListFilter (f : KVal → Except String KVal) : List KVal → Except String (List KVal)
  | [] => .ok []
  | v :: vs =>
    match f v with
    | .error e => .error e
    | .ok (.bool true) =>
      match runListFilter f vs with
      | .error e => .error e
      | .ok rest => .ok (v :: rest)
    | .ok (.bool false) => runListFilter f vs
    | .ok _ => .error "listFilter predicate must return bool"

def runListMap (f : KVal → Except String KVal) : List KVal → Except String (List KVal)
  | [] => .ok []
  | v :: vs =>
    match f v with
    | .error e => .error e
    | .ok v' =>
      match runListMap f vs with
      | .error e => .error e
      | .ok rest => .ok (v' :: rest)

def runListFind (f : KVal → Except String KVal) : List KVal → Except String KVal
  | [] => .ok .none
  | v :: vs =>
    match f v with
    | .error e => .error e
    | .ok (.bool true) => .ok (.some v)
    | .ok (.bool false) => runListFind f vs
    | .ok _ => .error "listFind predicate must return bool"

def runListRemoveFirstWhere (f : KVal → Except String KVal) :
    List KVal → Except String (List KVal)
  | [] => .ok []
  | v :: vs =>
    match f v with
    | .error e => .error e
    | .ok (.bool true) => .ok vs
    | .ok (.bool false) =>
      match runListRemoveFirstWhere f vs with
      | .error e => .error e
      | .ok rest => .ok (v :: rest)
    | .ok _ => .error "listRemoveFirstWhere predicate must return bool"

def runListFold (f : KVal → KVal → Except String KVal) (acc : KVal) :
    List KVal → Except String KVal
  | [] => .ok acc
  | v :: vs =>
    match f acc v with
    | .error e => .error e
    | .ok acc' => runListFold f acc' vs

/-- Evaluate a constant declaration's literal value. -/
def evalConstDecl (c : KConstDecl) : Option (String × KVal) :=
  match c.val with
  | .litBool b => some (c.name, .bool b)
  | .litInt n => some (c.name, .int (clampInt53 n))
  | .litStr s => some (c.name, .str s)
  | _ => none

def evalModuleConsts (m : KModule) : KEnv :=
  m.consts.filterMap evalConstDecl

/-! ### Structural Expression & Call Evaluator -/

section EvalStep

variable (consts : KEnv)
variable (callEval : String → KVal → Except String KVal)

mutual
  def evalExprWith (env : KEnv) : KExpr → Except String KVal
    | .litBool b => .ok (.bool b)
    | .litInt n => .ok (.int (clampInt53 n))
    | .litStr s => .ok (.str s)
    | .constRef name =>
      match lookupVal consts name with
      | some v => .ok v
      | none => .error s!"unknown const '{name}'"
    | .var name =>
      match lookupVal env name with
      | some v => .ok v
      | none => .error s!"unbound var '{name}'"
    | .field target fname =>
      match evalExprWith env target with
      | .error e => .error e
      | .ok (.structVal _ fields) =>
        match lookupVal fields fname with
        | some v => .ok v
        | none => .error s!"missing field '{fname}'"
      | .ok _ => .error s!"field access '.{fname}' on non-struct"
    | .enumLit ename variant => .ok (.enumVal ename variant)
    | .structLit sname fields =>
      match evalFieldExprs env fields with
      | .error e => .error e
      | .ok vals => .ok (.structVal sname vals)
    | .structUpdate sname base updates =>
      match evalExprWith env base with
      | .error e => .error e
      | .ok (.structVal bn bfields) =>
        if bn != sname then .error s!"structUpdate mismatch: expected '{sname}', got '{bn}'"
        else
          match evalFieldExprs env updates with
          | .error e => .error e
          | .ok uvals => .ok (.structVal sname (updateFieldList bfields uvals))
      | .ok _ => .error s!"structUpdate '{sname}' on non-struct"
    | .none _ => .ok .none
    | .some val =>
      match evalExprWith env val with
      | .error e => .error e
      | .ok v => .ok (.some v)
    | .matchOption scrut onNone binder onSome =>
      match evalExprWith env scrut with
      | .error e => .error e
      | .ok .none => evalExprWith env onNone
      | .ok (.some v) => evalExprWith ((binder, v) :: env) onSome
      | .ok _ => .error "matchOption on non-option"
    | .matchEnum ename scrut arms =>
      match evalExprWith env scrut with
      | .error e => .error e
      | .ok (.enumVal en v) =>
        if en != ename then .error s!"matchEnum mismatch: expected '{ename}', got '{en}'"
        else evalEnumArms env v arms
      | .ok _ => .error s!"matchEnum '{ename}' on non-enum"
    | .unary op e =>
      match evalExprWith env e with
      | .error err => .error err
      | .ok v => evalUnary op v
    | .bin .and lhs rhs =>
      match evalExprWith env lhs with
      | .error err => .error err
      | .ok (.bool false) => .ok (.bool false)
      | .ok (.bool true) => evalExprWith env rhs
      | .ok _ => .error "and expects bool"
    | .bin .or lhs rhs =>
      match evalExprWith env lhs with
      | .error err => .error err
      | .ok (.bool true) => .ok (.bool true)
      | .ok (.bool false) => evalExprWith env rhs
      | .ok _ => .error "or expects bool"
    | .bin op lhs rhs =>
      match evalExprWith env lhs with
      | .error err => .error err
      | .ok lv =>
        match evalExprWith env rhs with
        | .error err => .error err
        | .ok rv => evalBin op lv rv
    | .listEmpty _ => .ok (.listVal [])
    | .listLen xs =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) => .ok (.int (clampInt53 (Int.ofNat items.length)))
      | .ok _ => .error "listLen on non-list"
    | .listHead xs =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal []) => .ok .none
      | .ok (.listVal (h :: _)) => .ok (.some h)
      | .ok _ => .error "listHead on non-list"
    | .listLast xs =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        match items.getLast? with
        | none => .ok .none
        | some v => .ok (.some v)
      | .ok _ => .error "listLast on non-list"
    | .listPush xs item =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        match evalExprWith env item with
        | .error e => .error e
        | .ok iv => .ok (.listVal (items ++ [iv]))
      | .ok _ => .error "listPush on non-list"
    | .listConcat xs ys =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal lx) =>
        match evalExprWith env ys with
        | .error e => .error e
        | .ok (.listVal ly) => .ok (.listVal (lx ++ ly))
        | .ok _ => .error "listConcat rhs non-list"
      | .ok _ => .error "listConcat lhs non-list"
    | .listContains xs item =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        match evalExprWith env item with
        | .error e => .error e
        | .ok iv => .ok (.bool (items.any fun x => kValEq x iv))
      | .ok _ => .error "listContains on non-list"
    | .listAny xs binder pred =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        match runListAny (fun v => evalExprWith ((binder, v) :: env) pred) items with
        | .error e => .error e
        | .ok b => .ok (.bool b)
      | .ok _ => .error "listAny on non-list"
    | .listAll xs binder pred =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        match runListAll (fun v => evalExprWith ((binder, v) :: env) pred) items with
        | .error e => .error e
        | .ok b => .ok (.bool b)
      | .ok _ => .error "listAll on non-list"
    | .listFilter xs binder pred =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        match runListFilter (fun v => evalExprWith ((binder, v) :: env) pred) items with
        | .error e => .error e
        | .ok out => .ok (.listVal out)
      | .ok _ => .error "listFilter on non-list"
    | .listMap xs binder body =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        match runListMap (fun v => evalExprWith ((binder, v) :: env) body) items with
        | .error e => .error e
        | .ok out => .ok (.listVal out)
      | .ok _ => .error "listMap on non-list"
    | .listFind xs binder pred =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        runListFind (fun v => evalExprWith ((binder, v) :: env) pred) items
      | .ok _ => .error "listFind on non-list"
    | .listRemoveFirstWhere xs binder pred =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        match runListRemoveFirstWhere (fun v => evalExprWith ((binder, v) :: env) pred) items with
        | .error e => .error e
        | .ok out => .ok (.listVal out)
      | .ok _ => .error "listRemoveFirstWhere on non-list"
    | .listFold xs init accBinder itemBinder body =>
      match evalExprWith env xs with
      | .error e => .error e
      | .ok (.listVal items) =>
        match evalExprWith env init with
        | .error e => .error e
        | .ok initVal =>
          runListFold (fun acc v => evalExprWith ((itemBinder, v) :: (accBinder, acc) :: env) body)
            initVal items
      | .ok _ => .error "listFold on non-list"
    | .letIn name rhs body =>
      match evalExprWith env rhs with
      | .error e => .error e
      | .ok rv => evalExprWith ((name, rv) :: env) body
    | .ifThenElse cond thenBranch elseBranch =>
      match evalExprWith env cond with
      | .error e => .error e
      | .ok (.bool true) => evalExprWith env thenBranch
      | .ok (.bool false) => evalExprWith env elseBranch
      | .ok _ => .error "ifThenElse condition non-bool"
    | .call fnName arg =>
      match evalExprWith env arg with
      | .error e => .error e
      | .ok av => callEval fnName av

  def evalFieldExprs (env : KEnv) : List (String × KExpr) → Except String (List (String × KVal))
    | [] => .ok []
    | (k, e) :: rest =>
      match evalExprWith env e with
      | .error err => .error err
      | .ok v =>
        match evalFieldExprs env rest with
        | .error err => .error err
        | .ok vs => .ok ((k, v) :: vs)

  def evalEnumArms (env : KEnv) (variant : String) : List (String × KExpr) → Except String KVal
    | [] => .error s!"unmatched enum variant '{variant}'"
    | (v, body) :: rest =>
      if v == variant then evalExprWith env body
      else evalEnumArms env variant rest
end

end EvalStep

/-- Fuel-indexed call evaluator (pure structural recursion on `fuel : Nat`). -/
def evalCall (consts : KEnv) (fns : List KFnDecl) :
    Nat → String → KVal → Except String KVal
  | 0, fnName, _ => .error s!"call depth exceeded calling '{fnName}'"
  | fuel + 1, fnName, arg =>
    match fns.find? (fun f => f.name == fnName) with
    | none => .error s!"unknown function '{fnName}'"
    | some fd =>
      evalExprWith consts (evalCall consts fns fuel) [(fd.paramName, arg)] fd.body

/-- Top-level module function evaluation (uses `m.fns.length + 1`, exact upper bound for acyclic `m`). -/
def evalModuleFn (m : KModule) (fnName : String) (arg : KVal) : Except String KVal :=
  evalCall (evalModuleConsts m) m.fns (m.fns.length + 1) fnName arg

end TypedEndpoints.KernelIR
