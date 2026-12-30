import TypedEndpoints.KernelIR.Syntax
import TypedEndpoints.KernelIR.Check

/-! # KernelIR.Normalize — Typed Statement-Level ANF Lowering for Multi-Target Emitters

Lowers well-typed `KExpr` trees into a clean, typed, statement-level functional
block IR (`KBlock` / `KBind` / `KTail` / `KFlatExpr`) shared across TypeScript,
Rust, and Python emitters:
- Hoists complex subexpressions (`letIn`, `ifThenElse`, `matchOption`, `matchEnum`,
  `listFold`, `listRemoveFirstWhere`) into flat named bindings, avoiding deeply
  nested expressions and fragile column-wrapping heuristics.
- Preserves exact `KTy` annotations on every binding and expression so Rust knows
  `Copy` vs `.clone()`, Python emits strict `pyright` types on accumulators and
  empty tuples, and TypeScript emits strict `readonly` types.
- Tracks binder liveness (`exprUsesVar`) so unused option binders (`when_refusal`,
  presence flags) never trigger unused-variable warnings in TS, Rust, or Python.
-/

namespace TypedEndpoints.KernelIR

/-- Pure value-level expression after hoisting multi-step control flow and folds. -/
inductive KFlatExpr where
  | litBool (b : Bool) : KFlatExpr
  | litInt (n : Int) : KFlatExpr
  | litStr (s : String) : KFlatExpr
  | constRef (name : String) : KFlatExpr
  | var (name : String) (ty : KTy) : KFlatExpr
  | field (target : KFlatExpr) (structName : String) (name : String) (fieldTy : KTy) : KFlatExpr
  | enumLit (enumName : String) (variant : String) : KFlatExpr
  | structLit (structName : String) (fields : List (String × KTy × KFlatExpr)) : KFlatExpr
  | structUpdate (structName : String) (base : KFlatExpr) (updates : List (String × KTy × KFlatExpr)) : KFlatExpr
  | none (innerTy : KTy) : KFlatExpr
  | some (val : KFlatExpr) (innerTy : KTy) : KFlatExpr
  | optionIsSome (scrut : KFlatExpr) : KFlatExpr
  | optionIsNoneOr (scrut : KFlatExpr) (innerTy : KTy) (binder : String) (pred : KFlatExpr) : KFlatExpr
  | optionUnwrapOr (scrut : KFlatExpr) (innerTy : KTy) (fallback : KFlatExpr) : KFlatExpr
  | optionMapField (scrut : KFlatExpr) (structName : String) (fieldName : String) (fieldTy : KTy) : KFlatExpr
  | unary (op : KUnaryOp) (e : KFlatExpr) : KFlatExpr
  | bin (op : KBinOp) (ty : KTy) (lhs rhs : KFlatExpr) : KFlatExpr
  | listEmpty (elemTy : KTy) : KFlatExpr
  | listLen (xs : KFlatExpr) : KFlatExpr
  | listHead (xs : KFlatExpr) (elemTy : KTy) : KFlatExpr
  | listLast (xs : KFlatExpr) (elemTy : KTy) : KFlatExpr
  | listPush (xs : KFlatExpr) (item : KFlatExpr) (elemTy : KTy) : KFlatExpr
  | listConcat (xs : KFlatExpr) (ys : KFlatExpr) (elemTy : KTy) : KFlatExpr
  | listContains (xs : KFlatExpr) (item : KFlatExpr) (elemTy : KTy) : KFlatExpr
  | listAny (xs : KFlatExpr) (elemTy : KTy) (binder : String) (pred : KFlatExpr) : KFlatExpr
  | listAll (xs : KFlatExpr) (elemTy : KTy) (binder : String) (pred : KFlatExpr) : KFlatExpr
  | listFilter (xs : KFlatExpr) (elemTy : KTy) (binder : String) (pred : KFlatExpr) : KFlatExpr
  | listMap (xs : KFlatExpr) (elemTy outElemTy : KTy) (binder : String) (body : KFlatExpr) : KFlatExpr
  | listFind (xs : KFlatExpr) (elemTy : KTy) (binder : String) (pred : KFlatExpr) : KFlatExpr
  | inlineIf (cond thenExpr elseExpr : KFlatExpr) (ty : KTy) : KFlatExpr
  | call (fnName : String) (paramStruct : String) (arg : KFlatExpr) (retTy : KTy) : KFlatExpr
  deriving Repr, Inhabited, BEq

/-- Loop kind for statement-level lowering of list combinators whose callbacks
    emit local bindings (preventing out-of-scope hoisting of lambda binders). -/
inductive KLoopKind where
  | map (outElemTy : KTy) : KLoopKind
  | filter : KLoopKind
  | any : KLoopKind
  | all : KLoopKind
  | find : KLoopKind
  deriving Repr

mutual
  /-- Statement-level binding inside a lowered `KBlock`. -/
  inductive KBind where
    | letExpr (name : String) (ty : KTy) (rhs : KFlatExpr) : KBind
    | letIf (name : String) (ty : KTy) (cond : KFlatExpr) (thenBlk elseBlk : KBlock) : KBind
    | letMatchOption (name : String) (ty : KTy) (scrut : KFlatExpr) (innerTy : KTy)
        (binder : String) (binderUsed : Bool) (noneBlk someBlk : KBlock) : KBind
    | letMatchEnum (name : String) (ty : KTy) (enumName : String) (scrut : KFlatExpr)
        (arms : List (String × KBlock)) : KBind
    | letFold (name : String) (accTy elemTy : KTy) (xs init : KFlatExpr)
        (accBinder itemBinder : String) (itemUsed : Bool) (stepBlk : KBlock) : KBind
    | letRemoveFirst (name outVar remVar : String) (elemTy : KTy) (xs : KFlatExpr)
        (binder : String) (predBinds : List KBind) (pred : KFlatExpr) : KBind
    | letLoop (name outVar : String) (kind : KLoopKind) (elemTy : KTy) (xs : KFlatExpr)
        (binder : String) (binderUsed : Bool) (bodyBinds : List KBind) (bodyExpr : KFlatExpr) : KBind
    deriving Repr

  /-- Tail outcome of a `KBlock`. -/
  inductive KTail where
    | expr (e : KFlatExpr) : KTail
    | ifTail (cond : KFlatExpr) (thenBlk elseBlk : KBlock) : KTail
    | matchOptionTail (scrut : KFlatExpr) (innerTy : KTy)
        (binder : String) (binderUsed : Bool) (noneBlk someBlk : KBlock) : KTail
    | matchEnumTail (enumName : String) (scrut : KFlatExpr)
        (arms : List (String × KBlock)) : KTail
    deriving Repr

  /-- Sequential bindings followed by a typed tail result. -/
  inductive KBlock where
    | mk (binds : List KBind) (tail : KTail) : KBlock
    deriving Repr
end

instance : Inhabited KTail := ⟨.expr (.litBool false)⟩
instance : Inhabited KBlock := ⟨.mk [] (.expr (.litBool false))⟩

/-- Whether `KExpr` references variable `target` freely. -/
partial def exprUsesVar (target : String) : KExpr → Bool
  | .litBool _ | .litInt _ | .litStr _ | .constRef _ | .enumLit _ _ | .none _ | .listEmpty _ => false
  | .var name => name == target
  | .field e _ | .some e | .unary _ e | .listLen e | .listHead e | .listLast e | .call _ e =>
    exprUsesVar target e
  | .structLit _ fields => fields.any fun (_, e) => exprUsesVar target e
  | .structUpdate _ base updates =>
    exprUsesVar target base || updates.any fun (_, e) => exprUsesVar target e
  | .matchOption scrut onNone binder onSome =>
    exprUsesVar target scrut || exprUsesVar target onNone ||
      (binder != target && exprUsesVar target onSome)
  | .matchEnum _ scrut arms =>
    exprUsesVar target scrut || arms.any fun (_, b) => exprUsesVar target b
  | .bin _ a b | .listPush a b | .listConcat a b | .listContains a b =>
    exprUsesVar target a || exprUsesVar target b
  | .listAny xs b p | .listAll xs b p | .listFilter xs b p | .listMap xs b p
  | .listFind xs b p | .listRemoveFirstWhere xs b p =>
    exprUsesVar target xs || (b != target && exprUsesVar target p)
  | .listFold xs init ab ib body =>
    exprUsesVar target xs || exprUsesVar target init ||
      (ab != target && ib != target && exprUsesVar target body)
  | .letIn n rhs body =>
    exprUsesVar target rhs || (n != target && exprUsesVar target body)
  | .ifThenElse c t e =>
    exprUsesVar target c || exprUsesVar target t || exprUsesVar target e

/-- Whether `KExpr` references `target` inside a nested closure/comprehension body
    (where TS and Pyright drop property nullability narrowing on `scrut`). -/
partial def usesVarInClosure (target : String) : KExpr → Bool
  | .litBool _ | .litInt _ | .litStr _ | .constRef _ | .var _ | .enumLit _ _ | .none _ | .listEmpty _ => false
  | .field e _ | .some e | .unary _ e | .listLen e | .listHead e | .listLast e | .call _ e =>
    usesVarInClosure target e
  | .structLit _ fields => fields.any fun (_, e) => usesVarInClosure target e
  | .structUpdate _ base updates =>
    usesVarInClosure target base || updates.any fun (_, e) => usesVarInClosure target e
  | .matchOption scrut onNone binder onSome =>
    usesVarInClosure target scrut || usesVarInClosure target onNone ||
      (binder != target && usesVarInClosure target onSome)
  | .matchEnum _ scrut arms =>
    usesVarInClosure target scrut || arms.any fun (_, b) => usesVarInClosure target b
  | .bin _ a b | .listPush a b | .listConcat a b | .listContains a b =>
    usesVarInClosure target a || usesVarInClosure target b
  | .listAny xs b p | .listAll xs b p | .listFilter xs b p | .listMap xs b p
  | .listFind xs b p | .listRemoveFirstWhere xs b p =>
    usesVarInClosure target xs || (b != target && exprUsesVar target p)
  | .listFold xs init ab ib body =>
    usesVarInClosure target xs || usesVarInClosure target init ||
      (ab != target && ib != target && exprUsesVar target body)
  | .letIn n rhs body =>
    usesVarInClosure target rhs || (n != target && usesVarInClosure target body)
  | .ifThenElse c t e =>
    usesVarInClosure target c || usesVarInClosure target t || usesVarInClosure target e

/-- Check whether a `KExpr` can stay inline inside a predicate/map callback without hoisting. -/
partial def isInlineSafe : KExpr → Bool
  | .litBool _ | .litInt _ | .litStr _ | .constRef _ | .var _ | .enumLit _ _
  | .none _ | .listEmpty _ => true
  | .field e _ | .some e | .unary _ e | .listLen e | .listHead e | .listLast e | .call _ e =>
    isInlineSafe e
  | .bin _ a b | .listPush a b | .listConcat a b | .listContains a b =>
    isInlineSafe a && isInlineSafe b
  | .structLit _ fields => fields.all fun (_, e) => isInlineSafe e
  | .structUpdate _ base updates => isInlineSafe base && updates.all fun (_, e) => isInlineSafe e
  | .ifThenElse c t e => isInlineSafe c && isInlineSafe t && isInlineSafe e
  | .matchOption scrut (.litBool false) _ (.litBool true) => isInlineSafe scrut
  | .matchOption scrut (.litBool true) b onSome =>
    isInlineSafe scrut && !usesVarInClosure b onSome && isInlineSafe onSome
  | .matchOption scrut onNone b (.var v) => b == v && isInlineSafe scrut && isInlineSafe onNone
  | .matchOption scrut (.none _) b (.some (.field (.var v) _)) => b == v && isInlineSafe scrut
  | .listAny xs _ p | .listAll xs _ p | .listFilter xs _ p | .listMap xs _ p | .listFind xs _ p =>
    isInlineSafe xs && isInlineSafe p
  | _ => false

/-- Check if a `KFlatExpr` is a simple atomic reference (safe to duplicate without re-evaluation). -/
def KFlatExpr.isAtomic : KFlatExpr → Bool
  | .litBool _ | .litInt _ | .litStr _ | .constRef _ | .var _ _ | .enumLit _ _ => true
  | .field target _ _ _ => target.isAtomic
  | _ => false

/-- Collect all declared binder names in an expression so synthesized temporaries
    never collide with user identifiers. -/
private partial def collectBoundVars : KExpr → List String
  | .field e _ | .some e | .unary _ e | .listLen e | .listHead e | .listLast e | .call _ e =>
    collectBoundVars e
  | .structLit _ fields => fields.flatMap fun (_, e) => collectBoundVars e
  | .structUpdate _ base updates =>
    collectBoundVars base ++ updates.flatMap fun (_, e) => collectBoundVars e
  | .matchOption scrut onNone binder onSome =>
    binder :: (collectBoundVars scrut ++ collectBoundVars onNone ++ collectBoundVars onSome)
  | .matchEnum _ scrut arms =>
    collectBoundVars scrut ++ arms.flatMap fun (_, b) => collectBoundVars b
  | .bin _ a b | .listPush a b | .listConcat a b | .listContains a b =>
    collectBoundVars a ++ collectBoundVars b
  | .listAny xs b p | .listAll xs b p | .listFilter xs b p | .listMap xs b p
  | .listFind xs b p | .listRemoveFirstWhere xs b p =>
    b :: (collectBoundVars xs ++ collectBoundVars p)
  | .listFold xs init ab ib body =>
    ab :: ib :: (collectBoundVars xs ++ collectBoundVars init ++ collectBoundVars body)
  | .letIn n rhs body =>
    n :: (collectBoundVars rhs ++ collectBoundVars body)
  | .ifThenElse c t e =>
    collectBoundVars c ++ collectBoundVars t ++ collectBoundVars e
  | _ => []

/-- Collect all non-fold declared binder names (`letIn` and `matchOption`) so a
    hoisted `listFold` mutable accumulator never collides with an outer or later
    local declaration in the same JS/TS block or Python function scope. -/
private partial def collectNonFoldBinders : KExpr → List String
  | .field e _ | .some e | .unary _ e | .listLen e | .listHead e | .listLast e | .call _ e =>
    collectNonFoldBinders e
  | .structLit _ fields => fields.flatMap fun (_, e) => collectNonFoldBinders e
  | .structUpdate _ base updates =>
    collectNonFoldBinders base ++ updates.flatMap fun (_, e) => collectNonFoldBinders e
  | .matchOption scrut onNone binder onSome =>
    binder :: (collectNonFoldBinders scrut ++ collectNonFoldBinders onNone ++ collectNonFoldBinders onSome)
  | .matchEnum _ scrut arms =>
    collectNonFoldBinders scrut ++ arms.flatMap fun (_, b) => collectNonFoldBinders b
  | .bin _ a b | .listPush a b | .listConcat a b | .listContains a b =>
    collectNonFoldBinders a ++ collectNonFoldBinders b
  | .listAny xs _ p | .listAll xs _ p | .listFilter xs _ p | .listMap xs _ p
  | .listFind xs _ p | .listRemoveFirstWhere xs _ p =>
    collectNonFoldBinders xs ++ collectNonFoldBinders p
  | .listFold xs init _ _ body =>
    collectNonFoldBinders xs ++ collectNonFoldBinders init ++ collectNonFoldBinders body
  | .letIn n rhs body =>
    n :: (collectNonFoldBinders rhs ++ collectNonFoldBinders body)
  | .ifThenElse c t e =>
    collectNonFoldBinders c ++ collectNonFoldBinders t ++ collectNonFoldBinders e
  | _ => []

/-- Rename free occurrences of `oldName` to a fresh `newName` in `KExpr`
    (respecting shadowing binders). -/
private partial def renameExprVar (oldName newName : String) : KExpr → KExpr
  | .var name => .var (if name == oldName then newName else name)
  | .field e f => .field (renameExprVar oldName newName e) f
  | .structLit s fields =>
    .structLit s (fields.map fun (fn, fe) => (fn, renameExprVar oldName newName fe))
  | .structUpdate s base ups =>
    .structUpdate s (renameExprVar oldName newName base)
      (ups.map fun (fn, fe) => (fn, renameExprVar oldName newName fe))
  | .some e => .some (renameExprVar oldName newName e)
  | .matchOption scrut onNone b onSome =>
    .matchOption (renameExprVar oldName newName scrut) (renameExprVar oldName newName onNone) b
      (if b == oldName then onSome else renameExprVar oldName newName onSome)
  | .matchEnum en scrut arms =>
    .matchEnum en (renameExprVar oldName newName scrut)
      (arms.map fun (v, b) => (v, renameExprVar oldName newName b))
  | .unary op e => .unary op (renameExprVar oldName newName e)
  | .bin op a b => .bin op (renameExprVar oldName newName a) (renameExprVar oldName newName b)
  | .listLen xs => .listLen (renameExprVar oldName newName xs)
  | .listHead xs => .listHead (renameExprVar oldName newName xs)
  | .listLast xs => .listLast (renameExprVar oldName newName xs)
  | .listPush xs i => .listPush (renameExprVar oldName newName xs) (renameExprVar oldName newName i)
  | .listConcat xs ys => .listConcat (renameExprVar oldName newName xs) (renameExprVar oldName newName ys)
  | .listContains xs i => .listContains (renameExprVar oldName newName xs) (renameExprVar oldName newName i)
  | .listAny xs b p =>
    .listAny (renameExprVar oldName newName xs) b (if b == oldName then p else renameExprVar oldName newName p)
  | .listAll xs b p =>
    .listAll (renameExprVar oldName newName xs) b (if b == oldName then p else renameExprVar oldName newName p)
  | .listFilter xs b p =>
    .listFilter (renameExprVar oldName newName xs) b (if b == oldName then p else renameExprVar oldName newName p)
  | .listMap xs b body =>
    .listMap (renameExprVar oldName newName xs) b (if b == oldName then body else renameExprVar oldName newName body)
  | .listFind xs b p =>
    .listFind (renameExprVar oldName newName xs) b (if b == oldName then p else renameExprVar oldName newName p)
  | .listRemoveFirstWhere xs b p =>
    .listRemoveFirstWhere (renameExprVar oldName newName xs) b (if b == oldName then p else renameExprVar oldName newName p)
  | .listFold xs init ab ib body =>
    .listFold (renameExprVar oldName newName xs) (renameExprVar oldName newName init) ab ib
      (if ab == oldName || ib == oldName then body else renameExprVar oldName newName body)
  | .letIn n rhs body =>
    .letIn n (renameExprVar oldName newName rhs)
      (if n == oldName then body else renameExprVar oldName newName body)
  | .ifThenElse c t e =>
    .ifThenElse (renameExprVar oldName newName c) (renameExprVar oldName newName t) (renameExprVar oldName newName e)
  | .call fn a => .call fn (renameExprVar oldName newName a)
  | other => other

private structure LowerState where
  nextId : Nat := 0
  binds : List KBind := []
  usedNames : List String := []
  declaredFoldAccs : List String := []

private abbrev LowerM := StateM LowerState

private partial def allocFreshLoop (stem : String) (id : Nat) (used : List String) : Nat × String :=
  let cand := s!"{stem}_{id}"
  if used.contains cand || used.contains s!"{cand}_out" || used.contains s!"{cand}_removed" then
    allocFreshLoop stem (id + 1) used
  else
    (id + 1, cand)

private def freshTemp (stem : String) : LowerM String := do
  let st ← get
  let (nextId', cand) := allocFreshLoop stem st.nextId st.usedNames
  set { st with nextId := nextId', usedNames := cand :: s!"{cand}_out" :: s!"{cand}_removed" :: st.usedNames }
  pure cand

/-- Allocate a clean derived helper variable name (`base`), falling back to `freshTemp`
    if `base` collides with any declared identifier in the function. -/
private def allocHelperName (base : String) : LowerM String := do
  let st ← get
  if !st.usedNames.contains base then
    set { st with usedNames := base :: st.usedNames }
    pure base
  else
    freshTemp base

private def emitBind (b : KBind) : LowerM Unit := do
  let st ← get
  set { st with binds := st.binds ++ [b] }

/-- Bind a non-atomic `KFlatExpr` into a fresh temp variable so emitters never
    duplicate evaluation or lose TS/Pyright narrowing on non-variable expressions. -/
private def ensureAtomic (stem : String) (ty : KTy) (e : KFlatExpr) : LowerM KFlatExpr := do
  if e.isAtomic then
    pure e
  else
    let tmp ← freshTemp stem
    emitBind (.letExpr tmp ty e)
    pure (.var tmp ty)

private def inferTy (m : KModule) (env : List (String × KTy)) (e : KExpr) : KTy :=
  let enumNames := m.enums.map (·.name)
  let structNames := m.structs.map (·.name)
  let fnNames := m.fns.map (·.name)
  match inferExpr m.consts m.enums m.structs enumNames structNames m.fns fnNames env e with
  | .ok ty => ty
  | .error _ => .bool

private def runScoped (action : LowerM KTail) : LowerM KBlock := do
  let outer ← get
  set { outer with binds := [] }
  let tail ← action
  let inner ← get
  set { outer with
    nextId := inner.nextId
    usedNames := inner.usedNames
    declaredFoldAccs := inner.declaredFoldAccs
  }
  pure (.mk inner.binds tail)

/-- Run `lowerFlat` in a captured child scope so any bindings referencing a lambda
    binder stay inside the callback rather than leaking to the enclosing block. -/
private def runScopedFlat (action : LowerM KFlatExpr) : LowerM (KFlatExpr × List KBind) := do
  let outer ← get
  set { outer with binds := [] }
  let expr ← action
  let inner ← get
  set { outer with
    nextId := inner.nextId
    usedNames := inner.usedNames
    declaredFoldAccs := inner.declaredFoldAccs
  }
  pure (expr, inner.binds)

mutual
  /-- Lower an expression to a pure `KFlatExpr`, hoisting complex sub-expressions into `LowerM` bindings. -/
  partial def lowerFlat (m : KModule) (env : List (String × KTy)) (e : KExpr) : LowerM KFlatExpr := do
    match e with
    | .litBool b => pure (.litBool b)
    | .litInt n => pure (.litInt n)
    | .litStr s => pure (.litStr s)
    | .constRef name => pure (.constRef name)
    | .var name =>
      let ty := (env.find? fun p => p.1 == name).map Prod.snd |>.getD .bool
      pure (.var name ty)
    | .field target fname =>
      let tTy := inferTy m env target
      let sName := match tTy with | .struct s => s | _ => ""
      let fTy := inferTy m env e
      let ft ← lowerFlat m env target
      pure (.field ft sName fname fTy)
    | .enumLit ename variant => pure (.enumLit ename variant)
    | .structLit sname fields =>
      let sd := m.findStruct sname
      let ordered : List (String × KTy × KFlatExpr) ←
        match sd with
        | some s =>
          s.fields.mapM fun fd => do
            let fexpr := (fields.find? fun p => p.1 == fd.name).map Prod.snd |>.getD (.litBool false)
            let fv ← lowerFlat m env fexpr
            pure (fd.name, fd.ty, fv)
        | none =>
          fields.mapM fun (fn, fe) => do
            let fv ← lowerFlat m env fe
            pure (fn, inferTy m env fe, fv)
      pure (.structLit sname ordered)
    | .structUpdate sname base updates =>
      let fb ← lowerFlat m env base
      let sd := m.findStruct sname
      let fups ← updates.mapM fun (fn, fe) => do
        let fv ← lowerFlat m env fe
        let fty := (sd.bind (·.findField fn)).map (·.ty) |>.getD (inferTy m env fe)
        pure (fn, fty, fv)
      pure (.structUpdate sname fb fups)
    | .none innerTy => pure (.none innerTy)
    | .some val =>
      let innerTy := inferTy m env val
      let fv ← lowerFlat m env val
      pure (.some fv innerTy)
    | .matchOption scrut (.litBool false) _ (.litBool true) =>
      let fs ← lowerFlat m env scrut
      pure (.optionIsSome fs)
    | .matchOption scrut (.litBool true) binder onSome =>
      if isInlineSafe onSome && !usesVarInClosure binder onSome then
        let scrutTy := inferTy m env scrut
        let innerTy := match scrutTy with | .option t => t | other => other
        let fs ← ensureAtomic "opt" scrutTy (← lowerFlat m env scrut)
        let (fp, pBinds) ← runScopedFlat (lowerFlat m ((binder, innerTy) :: env) onSome)
        if pBinds.isEmpty then
          pure (.optionIsNoneOr fs innerTy binder fp)
        else
          let tmp ← freshTemp "opt"
          let ty := inferTy m env e
          let used := exprUsesVar binder onSome
          let nBlk := KBlock.mk [] (.expr (.litBool true))
          let sBlk := KBlock.mk pBinds (.expr fp)
          emitBind (.letMatchOption tmp ty fs innerTy binder used nBlk sBlk)
          pure (.var tmp ty)
      else
        let tmp ← freshTemp "opt"
        let ty := inferTy m env e
        lowerBind m env tmp ty e
        pure (.var tmp ty)
    | .matchOption scrut onNone binder (.var v) =>
      if binder == v && isInlineSafe onNone then
        let scrutTy := inferTy m env scrut
        let innerTy := match scrutTy with | .option t => t | other => other
        let fs ← ensureAtomic "opt" scrutTy (← lowerFlat m env scrut)
        let ff ← lowerFlat m env onNone
        pure (.optionUnwrapOr fs innerTy ff)
      else
        let tmp ← freshTemp "opt"
        let ty := inferTy m env e
        lowerBind m env tmp ty e
        pure (.var tmp ty)
    | .matchOption scrut (.none _) binder (.some (.field (.var v) fname)) =>
      if binder == v then
        let scrutTy := inferTy m env scrut
        let innerTy := match scrutTy with | .option t => t | other => other
        let sName := match innerTy with | .struct s => s | _ => ""
        let fTy := match inferTy m env e with | .option t => t | other => other
        let fs ← ensureAtomic "opt" scrutTy (← lowerFlat m env scrut)
        pure (.optionMapField fs sName fname fTy)
      else
        let tmp ← freshTemp "opt"
        let ty := inferTy m env e
        lowerBind m env tmp ty e
        pure (.var tmp ty)
    | .matchOption _ _ _ _ =>
      let tmp ← freshTemp "opt"
      let ty := inferTy m env e
      lowerBind m env tmp ty e
      pure (.var tmp ty)
    | .matchEnum _ _ _ =>
      let tmp ← freshTemp "matched"
      let ty := inferTy m env e
      lowerBind m env tmp ty e
      pure (.var tmp ty)
    | .unary op sub =>
      let fs ← lowerFlat m env sub
      pure (.unary op fs)
    | .bin op lhs rhs =>
      let lt := inferTy m env lhs
      let fl ← lowerFlat m env lhs
      let fr ← lowerFlat m env rhs
      pure (.bin op lt fl fr)
    | .listEmpty elemTy => pure (.listEmpty elemTy)
    | .listLen xs =>
      let xsTy := inferTy m env xs
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      pure (.listLen fx)
    | .listHead xs =>
      let xsTy := inferTy m env xs
      let elemTy := match xsTy with | .list t => t | other => other
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      pure (.listHead fx elemTy)
    | .listLast xs =>
      let xsTy := inferTy m env xs
      let elemTy := match xsTy with | .list t => t | other => other
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      pure (.listLast fx elemTy)
    | .listPush xs item =>
      let elemTy := match inferTy m env xs with | .list t => t | other => other
      let fx ← lowerFlat m env xs
      let fi ← lowerFlat m env item
      pure (.listPush fx fi elemTy)
    | .listConcat xs ys =>
      let elemTy := match inferTy m env xs with | .list t => t | other => other
      let fx ← lowerFlat m env xs
      let fy ← lowerFlat m env ys
      pure (.listConcat fx fy elemTy)
    | .listContains xs item =>
      let elemTy := match inferTy m env xs with | .list t => t | other => other
      let fx ← lowerFlat m env xs
      let fi ← lowerFlat m env item
      pure (.listContains fx fi elemTy)
    | .listAny xs binder pred =>
      let xsTy := inferTy m env xs
      let elemTy := match xsTy with | .list t => t | other => other
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      let (fp, pBinds) ← runScopedFlat (lowerFlat m ((binder, elemTy) :: env) pred)
      if pBinds.isEmpty then
        pure (.listAny fx elemTy binder fp)
      else
        let tmp ← freshTemp "any"
        let used := exprUsesVar binder pred
        emitBind (.letLoop tmp "" .any elemTy fx binder used pBinds fp)
        pure (.var tmp .bool)
    | .listAll xs binder pred =>
      let xsTy := inferTy m env xs
      let elemTy := match xsTy with | .list t => t | other => other
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      let (fp, pBinds) ← runScopedFlat (lowerFlat m ((binder, elemTy) :: env) pred)
      if pBinds.isEmpty then
        pure (.listAll fx elemTy binder fp)
      else
        let tmp ← freshTemp "all"
        let used := exprUsesVar binder pred
        emitBind (.letLoop tmp "" .all elemTy fx binder used pBinds fp)
        pure (.var tmp .bool)
    | .listFilter xs binder pred =>
      let xsTy := inferTy m env xs
      let elemTy := match xsTy with | .list t => t | other => other
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      let (fp, pBinds) ← runScopedFlat (lowerFlat m ((binder, elemTy) :: env) pred)
      if pBinds.isEmpty then
        pure (.listFilter fx elemTy binder fp)
      else
        let tmp ← freshTemp "filtered"
        let outVar ← allocHelperName s!"{tmp}_out"
        emitBind (.letLoop tmp outVar .filter elemTy fx binder true pBinds fp)
        pure (.var tmp (.list elemTy))
    | .listMap xs binder body =>
      let xsTy := inferTy m env xs
      let elemTy := match xsTy with | .list t => t | other => other
      let outTy := inferTy m ((binder, elemTy) :: env) body
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      let (fb, bBinds) ← runScopedFlat (lowerFlat m ((binder, elemTy) :: env) body)
      if bBinds.isEmpty then
        pure (.listMap fx elemTy outTy binder fb)
      else
        let tmp ← freshTemp "mapped"
        let outVar ← allocHelperName s!"{tmp}_out"
        let used := exprUsesVar binder body
        emitBind (.letLoop tmp outVar (.map outTy) elemTy fx binder used bBinds fb)
        pure (.var tmp (.list outTy))
    | .listFind xs binder pred =>
      let xsTy := inferTy m env xs
      let elemTy := match xsTy with | .list t => t | other => other
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      let (fp, pBinds) ← runScopedFlat (lowerFlat m ((binder, elemTy) :: env) pred)
      if pBinds.isEmpty then
        pure (.listFind fx elemTy binder fp)
      else
        let tmp ← freshTemp "found"
        emitBind (.letLoop tmp "" .find elemTy fx binder true pBinds fp)
        pure (.var tmp (.option elemTy))
    | .listRemoveFirstWhere _ _ _ =>
      let tmp ← freshTemp "rem"
      let ty := inferTy m env e
      lowerBind m env tmp ty e
      pure (.var tmp ty)
    | .listFold _ _ _ _ _ =>
      let tmp ← freshTemp "fold"
      let ty := inferTy m env e
      lowerBind m env tmp ty e
      pure (.var tmp ty)
    | .letIn name rhs body =>
      let rhsTy := inferTy m env rhs
      lowerBind m env name rhsTy rhs
      lowerFlat m ((name, rhsTy) :: env) body
    | .ifThenElse cond tBranch eBranch =>
      if isInlineSafe cond && isInlineSafe tBranch && isInlineSafe eBranch then
        let ty := inferTy m env tBranch
        let fc ← lowerFlat m env cond
        let ft ← lowerFlat m env tBranch
        let fe ← lowerFlat m env eBranch
        pure (.inlineIf fc ft fe ty)
      else
        let tmp ← freshTemp "branch"
        let ty := inferTy m env e
        lowerBind m env tmp ty e
        pure (.var tmp ty)
    | .call fnName arg =>
      let fd := m.findFn fnName
      let pStruct := fd.map (·.paramStruct) |>.getD ""
      let rTy := fd.map (·.retTy) |>.getD .bool
      let fa ← lowerFlat m env arg
      pure (.call fnName pStruct fa rTy)

  /-- Lower an expression bound to `name : ty` into one or more statements. -/
  partial def lowerBind (m : KModule) (env : List (String × KTy)) (name : String) (ty : KTy) (rhs : KExpr) : LowerM Unit := do
    match rhs with
    | .letIn innerName innerRhs body =>
      let innerTy := inferTy m env innerRhs
      lowerBind m env innerName innerTy innerRhs
      lowerBind m ((innerName, innerTy) :: env) name ty body
    | .ifThenElse cond tBranch eBranch =>
      let fc ← lowerFlat m env cond
      let tBlk ← runScoped (lowerTail m env tBranch)
      let eBlk ← runScoped (lowerTail m env eBranch)
      emitBind (.letIf name ty fc tBlk eBlk)
    | .matchOption scrut (.litBool false) _ (.litBool true) =>
      let fs ← lowerFlat m env scrut
      emitBind (.letExpr name ty (.optionIsSome fs))
    | .matchOption scrut onNone binder (.var v) =>
      if binder == v && isInlineSafe onNone then
        let scrutTy := inferTy m env scrut
        let innerTy := match scrutTy with | .option t => t | other => other
        let fs ← ensureAtomic "opt" scrutTy (← lowerFlat m env scrut)
        let ff ← lowerFlat m env onNone
        emitBind (.letExpr name ty (.optionUnwrapOr fs innerTy ff))
      else
        let scrutTy := inferTy m env scrut
        let innerTy := match scrutTy with | .option t => t | other => other
        let fs ← ensureAtomic "opt" scrutTy (← lowerFlat m env scrut)
        let used := exprUsesVar binder (.var v)
        let nBlk ← runScoped (lowerTail m env onNone)
        let sBlk ← runScoped (lowerTail m ((binder, innerTy) :: env) (.var v))
        emitBind (.letMatchOption name ty fs innerTy binder used nBlk sBlk)
    | .matchOption scrut (.none _) binder (.some (.field (.var v) fname)) =>
      if binder == v then
        let scrutTy := inferTy m env scrut
        let innerTy := match scrutTy with | .option t => t | other => other
        let sName := match innerTy with | .struct s => s | _ => ""
        let fTy := match ty with | .option t => t | other => other
        let fs ← ensureAtomic "opt" scrutTy (← lowerFlat m env scrut)
        emitBind (.letExpr name ty (.optionMapField fs sName fname fTy))
      else
        let scrutTy := inferTy m env scrut
        let innerTy := match scrutTy with | .option t => t | other => other
        let fs ← ensureAtomic "opt" scrutTy (← lowerFlat m env scrut)
        let nBlk ← runScoped (lowerTail m env (.none (match ty with | .option t => t | other => other)))
        let sBlk ← runScoped (lowerTail m ((binder, innerTy) :: env) (.some (.field (.var v) fname)))
        emitBind (.letMatchOption name ty fs innerTy binder true nBlk sBlk)
    | .matchOption scrut onNone binder onSome =>
      let scrutTy := inferTy m env scrut
      let innerTy := match scrutTy with | .option t => t | other => other
      let fs ← ensureAtomic "opt" scrutTy (← lowerFlat m env scrut)
      let used := exprUsesVar binder onSome
      let nBlk ← runScoped (lowerTail m env onNone)
      let sBlk ← runScoped (lowerTail m ((binder, innerTy) :: env) onSome)
      emitBind (.letMatchOption name ty fs innerTy binder used nBlk sBlk)
    | .matchEnum ename scrut arms =>
      let scrutTy := inferTy m env scrut
      let fs ← ensureAtomic "scrut" scrutTy (← lowerFlat m env scrut)
      let orderedArms ←
        match m.findEnum ename with
        | some ed =>
          ed.variants.mapM fun v => do
            let body := (arms.find? fun p => p.1 == v).map Prod.snd |>.getD (.litBool false)
            let blk ← runScoped (lowerTail m env body)
            pure (v, blk)
        | none =>
          arms.mapM fun (v, body) => do
            let blk ← runScoped (lowerTail m env body)
            pure (v, blk)
      emitBind (.letMatchEnum name ty ename fs orderedArms)
    | .listFold xs init accBinder itemBinder body =>
      let xsTy := inferTy m env xs
      let elemTy := match xsTy with | .list t => t | other => other
      let accTy := inferTy m env init
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      let fi ← lowerFlat m env init
      let st ← get
      let (accVar, stepBody) ←
        if st.declaredFoldAccs.contains accBinder || env.any (fun p => p.1 == accBinder) then
          let freshAcc ← freshTemp accBinder
          let st2 ← get
          set { st2 with declaredFoldAccs := freshAcc :: st2.declaredFoldAccs }
          let renamed :=
            if itemBinder == accBinder then body
            else renameExprVar accBinder freshAcc body
          pure (freshAcc, renamed)
        else
          set { st with declaredFoldAccs := accBinder :: st.declaredFoldAccs }
          pure (accBinder, body)
      let itemUsed := exprUsesVar itemBinder stepBody
      let stepBlk ← runScoped (lowerTail m ((itemBinder, elemTy) :: (accVar, accTy) :: env) stepBody)
      emitBind (.letFold name accTy elemTy fx fi accVar itemBinder itemUsed stepBlk)
    | .listRemoveFirstWhere xs binder pred =>
      let xsTy := inferTy m env xs
      let elemTy := match xsTy with | .list t => t | other => other
      let fx ← ensureAtomic "items" xsTy (← lowerFlat m env xs)
      let (fp, pBinds) ← runScopedFlat (lowerFlat m ((binder, elemTy) :: env) pred)
      let outVar ← allocHelperName s!"{name}_out"
      let remVar ← allocHelperName s!"{name}_removed"
      emitBind (.letRemoveFirst name outVar remVar elemTy fx binder pBinds fp)
    | other =>
      let flat ← lowerFlat m env other
      emitBind (.letExpr name ty flat)

  /-- Lower an expression in tail position to a `KTail`. -/
  partial def lowerTail (m : KModule) (env : List (String × KTy)) (e : KExpr) : LowerM KTail := do
    match e with
    | .letIn name rhs body =>
      let rhsTy := inferTy m env rhs
      lowerBind m env name rhsTy rhs
      lowerTail m ((name, rhsTy) :: env) body
    | .ifThenElse cond tBranch eBranch =>
      let fc ← lowerFlat m env cond
      let tBlk ← runScoped (lowerTail m env tBranch)
      let eBlk ← runScoped (lowerTail m env eBranch)
      pure (.ifTail fc tBlk eBlk)
    | .matchOption scrut onNone binder onSome =>
      let scrutTy := inferTy m env scrut
      let innerTy := match scrutTy with | .option t => t | other => other
      let fs ← ensureAtomic "opt" scrutTy (← lowerFlat m env scrut)
      let used := exprUsesVar binder onSome
      let nBlk ← runScoped (lowerTail m env onNone)
      let sBlk ← runScoped (lowerTail m ((binder, innerTy) :: env) onSome)
      pure (.matchOptionTail fs innerTy binder used nBlk sBlk)
    | .matchEnum ename scrut arms =>
      let scrutTy := inferTy m env scrut
      let fs ← ensureAtomic "scrut" scrutTy (← lowerFlat m env scrut)
      let orderedArms ←
        match m.findEnum ename with
        | some ed =>
          ed.variants.mapM fun v => do
            let body := (arms.find? fun p => p.1 == v).map Prod.snd |>.getD (.litBool false)
            let blk ← runScoped (lowerTail m env body)
            pure (v, blk)
        | none =>
          arms.mapM fun (v, body) => do
            let blk ← runScoped (lowerTail m env body)
            pure (v, blk)
      pure (.matchEnumTail ename fs orderedArms)
    | .listFold _ _ _ _ _ =>
      let tmp ← freshTemp "result"
      let ty := inferTy m env e
      lowerBind m env tmp ty e
      pure (.expr (.var tmp ty))
    | .listRemoveFirstWhere _ _ _ =>
      let tmp ← freshTemp "result"
      let ty := inferTy m env e
      lowerBind m env tmp ty e
      pure (.expr (.var tmp ty))
    | other =>
      let flat ← lowerFlat m env other
      pure (.expr flat)
end

/-- Lower a `KFnDecl` body into a typed statement-level `KBlock`. -/
def lowerFunction (m : KModule) (fn : KFnDecl) : KBlock :=
  let initEnv : List (String × KTy) := [(fn.paramName, .struct fn.paramStruct)]
  let initUsed : List String := fn.paramName :: (m.fns.map (·.name)) ++ collectBoundVars fn.body
  let initFoldAccs : List String := fn.paramName :: collectNonFoldBinders fn.body
  let (tail, st) := (lowerTail m initEnv fn.body).run {
    usedNames := initUsed
    declaredFoldAccs := initFoldAccs
  }
  .mk st.binds tail

/-- Check whether `target` appears free in a flattened expression (for unused-binder emission). -/
partial def flatExprUsesVar (target : String) : KFlatExpr → Bool
  | .var name _ => name == target
  | .field t _ _ _ => flatExprUsesVar target t
  | .structLit _ fs => fs.any fun (_, _, fv) => flatExprUsesVar target fv
  | .structUpdate _ b us => flatExprUsesVar target b || us.any fun (_, _, fv) => flatExprUsesVar target fv
  | .some v _ => flatExprUsesVar target v
  | .optionIsSome s => flatExprUsesVar target s
  | .optionIsNoneOr s _ b p => flatExprUsesVar target s || (b != target && flatExprUsesVar target p)
  | .optionUnwrapOr s _ f => flatExprUsesVar target s || flatExprUsesVar target f
  | .optionMapField s _ _ _ => flatExprUsesVar target s
  | .unary _ e => flatExprUsesVar target e
  | .bin _ _ a b => flatExprUsesVar target a || flatExprUsesVar target b
  | .listLen xs | .listHead xs _ | .listLast xs _ => flatExprUsesVar target xs
  | .listPush xs i _ | .listContains xs i _ => flatExprUsesVar target xs || flatExprUsesVar target i
  | .listConcat xs ys _ => flatExprUsesVar target xs || flatExprUsesVar target ys
  | .listAny xs _ b p | .listAll xs _ b p | .listFilter xs _ b p | .listFind xs _ b p =>
    flatExprUsesVar target xs || (b != target && flatExprUsesVar target p)
  | .listMap xs _ _ b body =>
    flatExprUsesVar target xs || (b != target && flatExprUsesVar target body)
  | .inlineIf c t e _ => flatExprUsesVar target c || flatExprUsesVar target t || flatExprUsesVar target e
  | .call _ _ a _ => flatExprUsesVar target a
  | _ => false

/-! ### Shared Emitter Formatting Utilities -/

def indentStr (n : Nat) : String :=
  String.ofList (List.replicate n ' ')

def escapeStringLiteral (s : String) : String :=
  let rec go : List Char → List Char
    | [] => []
    | '\\' :: rest => '\\' :: '\\' :: go rest
    | '"' :: rest => '\\' :: '"' :: go rest
    | '\n' :: rest => '\\' :: 'n' :: go rest
    | '\r' :: rest => '\\' :: 'r' :: go rest
    | '\t' :: rest => '\\' :: 't' :: go rest
    | c :: rest => c :: go rest
  String.ofList (go s.toList)

def quoteStr (s : String) : String :=
  "\"" ++ escapeStringLiteral s ++ "\""

/-- Substitute free occurrences of `target` with `repl` in a flat expression (avoiding shadowed binders). -/
partial def substFlatVar (target : String) (repl : KFlatExpr) : KFlatExpr → KFlatExpr
  | .var n ty => if n == target then repl else .var n ty
  | .field e sn fn ft => .field (substFlatVar target repl e) sn fn ft
  | .structLit sn fs =>
    .structLit sn (fs.map fun (fn, fty, fe) => (fn, fty, substFlatVar target repl fe))
  | .structUpdate sn base ups =>
    .structUpdate sn (substFlatVar target repl base)
      (ups.map fun (fn, fty, fe) => (fn, fty, substFlatVar target repl fe))
  | .some e t => .some (substFlatVar target repl e) t
  | .optionIsSome e => .optionIsSome (substFlatVar target repl e)
  | .optionIsNoneOr s t b p =>
    .optionIsNoneOr (substFlatVar target repl s) t b
      (if b == target then p else substFlatVar target repl p)
  | .optionUnwrapOr s t f => .optionUnwrapOr (substFlatVar target repl s) t (substFlatVar target repl f)
  | .optionMapField s sn fn ft => .optionMapField (substFlatVar target repl s) sn fn ft
  | .unary op e => .unary op (substFlatVar target repl e)
  | .bin op ty a b => .bin op ty (substFlatVar target repl a) (substFlatVar target repl b)
  | .listLen xs => .listLen (substFlatVar target repl xs)
  | .listHead xs t => .listHead (substFlatVar target repl xs) t
  | .listLast xs t => .listLast (substFlatVar target repl xs) t
  | .listPush xs i t => .listPush (substFlatVar target repl xs) (substFlatVar target repl i) t
  | .listConcat xs ys t => .listConcat (substFlatVar target repl xs) (substFlatVar target repl ys) t
  | .listContains xs i t => .listContains (substFlatVar target repl xs) (substFlatVar target repl i) t
  | .listAny xs t b p =>
    .listAny (substFlatVar target repl xs) t b (if b == target then p else substFlatVar target repl p)
  | .listAll xs t b p =>
    .listAll (substFlatVar target repl xs) t b (if b == target then p else substFlatVar target repl p)
  | .listFilter xs t b p =>
    .listFilter (substFlatVar target repl xs) t b (if b == target then p else substFlatVar target repl p)
  | .listMap xs t ot b body =>
    .listMap (substFlatVar target repl xs) t ot b (if b == target then body else substFlatVar target repl body)
  | .listFind xs t b p =>
    .listFind (substFlatVar target repl xs) t b (if b == target then p else substFlatVar target repl p)
  | .inlineIf c t e ty =>
    .inlineIf (substFlatVar target repl c) (substFlatVar target repl t) (substFlatVar target repl e) ty
  | .call fn ps a rt => .call fn ps (substFlatVar target repl a) rt
  | other => other

/-- Check whether an expression tree uses a named operation family (`add`, `sub`, `mul`, `neg`, `len`, `update`). -/
partial def exprUsesOp (tag : String) : KExpr → Bool
  | .bin .add a b => tag == "add" || exprUsesOp tag a || exprUsesOp tag b
  | .bin .sub a b => tag == "sub" || exprUsesOp tag a || exprUsesOp tag b
  | .bin .mul a b => tag == "mul" || exprUsesOp tag a || exprUsesOp tag b
  | .unary .neg e => tag == "neg" || exprUsesOp tag e
  | .listLen e => tag == "len" || exprUsesOp tag e
  | .structUpdate _ b us => tag == "update" || exprUsesOp tag b || us.any fun (_, e) => exprUsesOp tag e
  | .bin _ a b | .listPush a b | .listConcat a b | .listContains a b =>
    exprUsesOp tag a || exprUsesOp tag b
  | .field e _ | .some e | .unary _ e | .listHead e | .listLast e | .call _ e =>
    exprUsesOp tag e
  | .structLit _ fs => fs.any fun (_, e) => exprUsesOp tag e
  | .matchOption s n _ o => exprUsesOp tag s || exprUsesOp tag n || exprUsesOp tag o
  | .matchEnum _ s arms => exprUsesOp tag s || arms.any fun (_, e) => exprUsesOp tag e
  | .listAny xs _ p | .listAll xs _ p | .listFilter xs _ p | .listMap xs _ p
  | .listFind xs _ p | .listRemoveFirstWhere xs _ p => exprUsesOp tag xs || exprUsesOp tag p
  | .listFold xs i _ _ b => exprUsesOp tag xs || exprUsesOp tag i || exprUsesOp tag b
  | .letIn _ r b => exprUsesOp tag r || exprUsesOp tag b
  | .ifThenElse c t e => exprUsesOp tag c || exprUsesOp tag t || exprUsesOp tag e
  | _ => false

end TypedEndpoints.KernelIR
