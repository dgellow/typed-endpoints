import TypedEndpoints.KernelIR.Syntax

/-! # KernelIR.Check — Decidable Static Type, Soundness & Cross-Target Linter Checker

Statically verifies every cross-language invariant BEFORE code generation:
1. No `Option<Option<T>>` anywhere (including `listHead`/`listLast`/`listFind` over
   `list (option _)`), preserving exact isomorphism across Lean, Rust, TS, Python, JSON.
2. Integer-only ordering (`<`, `<=`, `>`, `>=`, `min`, `max`) and scalar/enum-only
   equality (`==`, `!=`, `listContains`), preventing JS UTF-16 string ordering and
   JS object/array reference-identity divergence.
3. Strict topological definition-before-use order on `structs` and `fns` (non-recursive
   structs, acyclic terminating call graph, eager Python 3.12 `@dataclass` safety).
4. Canonical `snake_case` fields/functions, `PascalCase` types/variants, `SCREAMING_SNAKE`
   constants, zero variable shadowing, banned TS/Rust (2021 & 2024 `gen`)/Python keywords,
   `<= 3` `bool` fields per struct (`clippy::struct_excessive_bools`), and period-terminated
   docstrings (`ruff` `D100`/`D101`/`D103`).

Written with direct structural recursion (no `List.forIn` / `StateT` monad stacks,
no `String.Slice.Pattern.Internal.memcmpStr`) so `checkModule m = .ok ()` reduces
quickly inside Lean's kernel with zero non-standard axioms.
-/

namespace TypedEndpoints.KernelIR

/-- First-byte bucketed keyword check covering Rust (2021 & 2024 `gen`),
    TypeScript/JS, and Python 3.12 reserved identifiers. -/
private def isReservedWord (s : String) : Bool :=
  match s.toByteArray.data.toList with
  | 97 :: _ => s == "as" || s == "async" || s == "await" || s == "abstract" || s == "arguments" || s == "and" || s == "assert" || s == "any" || s == "all"
  | 98 :: _ => s == "break" || s == "become" || s == "box" || s == "bool"
  | 99 :: _ => s == "const" || s == "continue" || s == "crate" || s == "case" || s == "catch" || s == "class" || s == "clamp_int53"
  | 100 :: _ => s == "dyn" || s == "do" || s == "debugger" || s == "default" || s == "delete" || s == "def" || s == "del" || s == "dataclass" || s == "dict"
  | 101 :: _ => s == "else" || s == "enum" || s == "extern" || s == "eval" || s == "export" || s == "extends" || s == "elif" || s == "except"
  | 102 :: _ => s == "false" || s == "fn" || s == "for" || s == "final" || s == "finally" || s == "function" || s == "from" || s == "filter"
  | 103 :: _ => s == "gen" || s == "global"
  | 105 :: _ => s == "if" || s == "impl" || s == "in" || s == "import" || s == "instanceof" || s == "interface" || s == "is" || s == "id" || s == "input" || s == "int" || s == "iter"
  | 107 :: _ => s == "k_elem" || s == "k_next"
  | 108 :: _ => s == "let" || s == "loop" || s == "lambda" || s == "len" || s == "list"
  | 109 :: _ => s == "match" || s == "mod" || s == "move" || s == "mut" || s == "macro" || s == "max" || s == "min" || s == "map"
  | 110 :: _ => s == "new" || s == "null" || s == "nonlocal" || s == "not" || s == "next"
  | 111 :: _ => s == "override" || s == "or" || s == "object"
  | 112 :: _ => s == "pub" || s == "priv" || s == "package" || s == "private" || s == "protected" || s == "public" || s == "pass" || s == "print"
  | 114 :: _ => s == "ref" || s == "return" || s == "readonly" || s == "raise" || s == "replace" || s == "range"
  | 115 :: _ => s == "self" || s == "static" || s == "struct" || s == "super" || s == "switch" || s == "set" || s == "str" || s == "sum" || s == "sat_add" || s == "sat_sub" || s == "sat_mul" || s == "sat_neg"
  | 116 :: _ => s == "trait" || s == "true" || s == "type" || s == "try" || s == "typeof" || s == "this" || s == "throw" || s == "tuple"
  | 117 :: _ => s == "unsafe" || s == "use" || s == "unsized" || s == "undefined"
  | 118 :: _ => s == "virtual" || s == "var" || s == "void"
  | 119 :: _ => s == "where" || s == "while" || s == "with"
  | 121 :: _ => s == "yield"
  | 122 :: _ => s == "zip"
  | 70 :: _ => s == "False"
  | 78 :: _ => s == "None"
  | 83 :: _ => s == "Self"
  | 84 :: _ => s == "True"
  | 95 :: _ => s == "__all__" || s == "__name__" || s == "__file__"
  | _ => false

private def isLowerByte (b : UInt8) : Bool := 97 ≤ b && b ≤ 122
private def isUpperByte (b : UInt8) : Bool := 65 ≤ b && b ≤ 90
private def isDigitByte (b : UInt8) : Bool := 48 ≤ b && b ≤ 57

private def lastByte? : List UInt8 → Option UInt8
  | [] => none
  | [b] => some b
  | _ :: rest => lastByte? rest

private def bytesStartWith : List UInt8 → List UInt8 → Bool
  | _, [] => true
  | [], _ :: _ => false
  | c :: cs, p :: ps => c == p && bytesStartWith cs ps

def isSnakeCase (s : String) : Bool :=
  match s.toByteArray.data.toList with
  | [] => false
  | c :: rest =>
    isLowerByte c &&
    rest.all (fun b => isLowerByte b || isDigitByte b || b == 95) &&
    lastByte? (c :: rest) != some 95 &&
    !isReservedWord s

def isPascalCase (s : String) : Bool :=
  match s.toByteArray.data.toList with
  | [] => false
  | c :: rest =>
    isUpperByte c &&
    rest.all (fun b => isLowerByte b || isUpperByte b || isDigitByte b) &&
    !isReservedWord s

def isScreamingSnake (s : String) : Bool :=
  match s.toByteArray.data.toList with
  | [] => false
  | c :: rest =>
    isUpperByte c &&
    rest.all (fun b => isUpperByte b || isDigitByte b || b == 95) &&
    lastByte? (c :: rest) != some 95 &&
    !isReservedWord s

private def checkDoc (what : String) (doc : String) : Except String Unit :=
  let arr := doc.toByteArray.data
  if h : arr.size = 0 then .error s!"{what}: missing docstring"
  else if arr[arr.size - 1]'(by omega) == 46 then .ok ()
  else .error s!"{what}: docstring must end with '.'"

/-- Verify a `KTy` references only already-declared enums/structs and contains no `Option<Option<_>>`. -/
def checkTy (enumNames structNames : List String) : KTy → Except String Unit
  | .bool | .int | .string => .ok ()
  | .enum n =>
    if enumNames.contains n then .ok ()
    else .error s!"unknown enum type '{n}'"
  | .struct n =>
    if structNames.contains n then .ok ()
    else .error s!"unknown or forward-referenced struct type '{n}'"
  | .option (.option _) =>
    .error "nested option (Option<Option<T>>) is forbidden for TS/Python/JSON isomorphism"
  | .option inner => checkTy enumNames structNames inner
  | .list elem => checkTy enumNames structNames elem

/-- Prefix bytes `struct_snake_` for `clippy::struct_field_names` detection. -/
private def camelToSnakePrefixBytes (pascal : String) : List UInt8 :=
  let rec go (first : Bool) : List UInt8 → List UInt8
    | [] => [95]
    | b :: rest =>
      if isUpperByte b then
        let lo : UInt8 := b + 32
        if first then lo :: go false rest
        else 95 :: lo :: go false rest
      else
        b :: go false rest
  go true pascal.toByteArray.data.toList

private abbrev TyEnv := List (String × KTy)

private def lookupEnv (env : TyEnv) (name : String) : Option KTy :=
  (env.find? (fun p => p.1 == name)).map Prod.snd

private def bindFresh (fnNames : List String) (env : TyEnv) (name : String) (ty : KTy) :
    Except String TyEnv :=
  if !isSnakeCase name then
    .error s!"invalid binder name '{name}' (must be snake_case and non-reserved)"
  else if fnNames.contains name then
    .error s!"binder '{name}' shadows declared function '{name}'"
  else if (lookupEnv env name).isSome then
    .error s!"variable shadowing forbidden for '{name}'"
  else
    .ok ((name, ty) :: env)

private def checkConstLiteral (ty : KTy) (e : KExpr) : Except String Unit :=
  match ty, e with
  | .bool, .litBool _ => .ok ()
  | .int, .litInt n =>
    if minInt53 ≤ n && n ≤ maxInt53 then .ok ()
    else .error s!"integer constant {n} out of Int53 bounds"
  | .string, .litStr _ => .ok ()
  | _, _ => .error "constant must be a bool, int, or string literal matching its declared type"

/-- Enforce canonical declaration order and exact types on `structLit` fields
    so `KernelIR.Eval`'s `.structVal` order matches `Normalize` and canonical encoders. -/
private def checkStructLitFields (sname : String) :
    List (String × KTy) → List KFieldDecl → Except String Unit
  | [], [] => .ok ()
  | [], fd :: _ => .error s!"structLit '{sname}' missing field '{fd.name}'"
  | (fname, _) :: _, [] => .error s!"structLit '{sname}' unexpected extra field '{fname}'"
  | (fname, actual) :: fRest, fd :: dRest =>
    if fname != fd.name then
      .error s!"structLit '{sname}' field '{fname}' out of declaration order (expected '{fd.name}')"
    else if actual != fd.ty then
      .error s!"structLit '{sname}.{fd.name}' expected {reprStr fd.ty}, got {reprStr actual}"
    else
      checkStructLitFields sname fRest dRest

private def checkStructUpdateFields (sd : KStructDecl) (seen : List String) :
    List (String × KTy) → Except String Unit
  | [] => .ok ()
  | (fname, actual) :: rest =>
    if seen.contains fname then
      .error s!"structUpdate '{sd.name}' duplicate field '{fname}'"
    else
      match sd.findField fname with
      | none => .error s!"structUpdate '{sd.name}' unknown field '{fname}'"
      | some fd =>
        if actual == fd.ty then checkStructUpdateFields sd (fname :: seen) rest
        else .error s!"structUpdate '{sd.name}.{fname}' expected {reprStr fd.ty}, got {reprStr actual}"

private def checkEnumArms (ename : String) (armTys : List (String × KTy))
    (retTy? : Option KTy) : List String → Except String KTy
  | [] =>
    match retTy? with
    | some ty => .ok ty
    | none => .error s!"matchEnum '{ename}' has no variants"
  | v :: rest =>
    match armTys.filter (fun p => p.1 == v) with
    | [(_, armTy)] =>
      match retTy? with
      | none => checkEnumArms ename armTys (some armTy) rest
      | some expected =>
        if armTy == expected then checkEnumArms ename armTys (some expected) rest
        else .error s!"matchEnum '{ename}.{v}' type mismatch: expected {reprStr expected}, got {reprStr armTy}"
    | [] => .error s!"matchEnum '{ename}' missing variant '{v}'"
    | _ => .error s!"matchEnum '{ename}' duplicate variant '{v}'"

/-! Typecheck a `KExpr` against declared constants, enums, structs, and earlier functions. -/
section InferExpr

variable (consts : List KConstDecl)
variable (enums : List KEnumDecl)
variable (structs : List KStructDecl)
variable (enumNames : List String)
variable (structNames : List String)
variable (availFns : List KFnDecl)
variable (fnNames : List String)

mutual
  def inferExpr (env : TyEnv) : KExpr → Except String KTy
    | .litBool _ => .ok .bool
    | .litInt n =>
      if minInt53 ≤ n && n ≤ maxInt53 then .ok .int
      else .error s!"integer literal {n} out of Int53 bounds"
    | .litStr _ => .ok .string
    | .constRef name =>
      match consts.find? (fun c => c.name == name) with
      | some c => .ok c.ty
      | none => .error s!"unknown constant '{name}'"
    | .var name =>
      match lookupEnv env name with
      | some ty => .ok ty
      | none => .error s!"unbound variable '{name}'"
    | .field target fname =>
      match inferExpr env target with
      | .error e => .error e
      | .ok (.struct sname) =>
        match structs.find? (fun s => s.name == sname) with
        | none => .error s!"unknown struct '{sname}'"
        | some sd =>
          match sd.findField fname with
          | some fd => .ok fd.ty
          | none => .error s!"struct '{sname}' has no field '{fname}'"
      | .ok other => .error s!"field access '.{fname}' on non-struct type {reprStr other}"
    | .enumLit ename variant =>
      match enums.find? (fun e => e.name == ename) with
      | none => .error s!"unknown enum '{ename}'"
      | some ed =>
        if ed.variants.contains variant then .ok (.enum ename)
        else .error s!"enum '{ename}' has no variant '{variant}'"
    | .structLit sname fields =>
      match structs.find? (fun s => s.name == sname) with
      | none => .error s!"unknown struct '{sname}'"
      | some sd =>
        match inferFieldExprs env fields with
        | .error e => .error e
        | .ok fieldTys =>
          if fieldTys.length != sd.fields.length then
            .error s!"structLit '{sname}' expected {sd.fields.length} fields, got {fieldTys.length}"
          else
            match checkStructLitFields sname fieldTys sd.fields with
            | .error e => .error e
            | .ok () => .ok (.struct sname)
    | .structUpdate sname base updates =>
      match structs.find? (fun s => s.name == sname) with
      | none => .error s!"unknown struct '{sname}'"
      | some sd =>
        match inferExpr env base with
        | .error e => .error e
        | .ok baseTy =>
          if baseTy != .struct sname then
            .error s!"structUpdate '{sname}' base has type {reprStr baseTy}"
          else if updates.isEmpty then
            .error s!"structUpdate '{sname}' must update at least one field"
          else if updates.length ≥ sd.fields.length then
            .error s!"structUpdate '{sname}' updates all fields; use structLit instead"
          else
            match inferFieldExprs env updates with
            | .error e => .error e
            | .ok updateTys =>
              match checkStructUpdateFields sd [] updateTys with
              | .error e => .error e
              | .ok () => .ok (.struct sname)
    | .none innerTy =>
      match checkTy enumNames structNames (.option innerTy) with
      | .error e => .error e
      | .ok () => .ok (.option innerTy)
    | .some val =>
      match inferExpr env val with
      | .error e => .error e
      | .ok ty =>
        match checkTy enumNames structNames (.option ty) with
        | .error e => .error e
        | .ok () => .ok (.option ty)
    | .matchOption scrut onNone binder onSome =>
      match inferExpr env scrut with
      | .error e => .error e
      | .ok (.option innerTy) =>
        match inferExpr env onNone with
        | .error e => .error e
        | .ok noneTy =>
          match bindFresh fnNames env binder innerTy with
          | .error e => .error e
          | .ok env' =>
            match inferExpr env' onSome with
            | .error e => .error e
            | .ok someTy =>
              if noneTy == someTy then .ok noneTy
              else .error s!"matchOption branch mismatch: {reprStr noneTy} vs {reprStr someTy}"
      | .ok other => .error s!"matchOption scrutinee must be option, got {reprStr other}"
    | .matchEnum ename scrut arms =>
      match enums.find? (fun e => e.name == ename) with
      | none => .error s!"matchEnum unknown enum '{ename}'"
      | some ed =>
        match inferExpr env scrut with
        | .error e => .error e
        | .ok scrutTy =>
          if scrutTy != .enum ename then
            .error s!"matchEnum '{ename}' scrutinee has type {reprStr scrutTy}"
          else
            match inferFieldExprs env arms with
            | .error e => .error e
            | .ok armTys =>
              if armTys.length != ed.variants.length then
                .error s!"matchEnum '{ename}' must cover all {ed.variants.length} variants, got {armTys.length}"
              else
                checkEnumArms ename armTys none ed.variants
    | .unary op e =>
      match inferExpr env e with
      | .error err => .error err
      | .ok ty =>
        match op, ty with
        | .not, .bool => .ok .bool
        | .neg, .int => .ok .int
        | _, _ => .error s!"invalid unary op {reprStr op} on {reprStr ty}"
    | .bin op lhs rhs =>
      match inferExpr env lhs with
      | .error e => .error e
      | .ok lt =>
        match inferExpr env rhs with
        | .error e => .error e
        | .ok rt =>
          if lt != rt then
            .error s!"binary op {reprStr op} operand type mismatch: {reprStr lt} vs {reprStr rt}"
          else
            match op with
            | .eq | .ne =>
              if lt.isEqVal then .ok .bool
              else .error s!"binary op {reprStr op} forbidden on non-scalar/compound type {reprStr lt}"
            | .lt | .le | .gt | .ge =>
              if lt == .int then .ok .bool
              else .error s!"ordering op {reprStr op} restricted to int, got {reprStr lt}"
            | .add | .sub | .mul | .max | .min =>
              if lt == .int then .ok .int
              else .error s!"arithmetic op {reprStr op} restricted to int, got {reprStr lt}"
            | .and | .or =>
              if lt == .bool then .ok .bool
              else .error s!"boolean op {reprStr op} restricted to bool, got {reprStr lt}"
    | .listEmpty elemTy =>
      match checkTy enumNames structNames (.list elemTy) with
      | .error e => .error e
      | .ok () => .ok (.list elemTy)
    | .listLen xs =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list _) => .ok .int
      | .ok other => .error s!"listLen expects list, got {reprStr other}"
    | .listHead xs =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list (.option _)) => .error "listHead on list of options forbidden (would produce Option<Option<T>>)"
      | .ok (.list elem) => .ok (.option elem)
      | .ok other => .error s!"listHead expects list, got {reprStr other}"
    | .listLast xs =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list (.option _)) => .error "listLast on list of options forbidden (would produce Option<Option<T>>)"
      | .ok (.list elem) => .ok (.option elem)
      | .ok other => .error s!"listLast expects list, got {reprStr other}"
    | .listPush xs item =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list elem) =>
        match inferExpr env item with
        | .error e => .error e
        | .ok it =>
          if it == elem then .ok (.list elem)
          else .error s!"listPush item type mismatch: expected {reprStr elem}, got {reprStr it}"
      | .ok other => .error s!"listPush expects list, got {reprStr other}"
    | .listConcat xs ys =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list elem) =>
        match inferExpr env ys with
        | .error e => .error e
        | .ok yt =>
          if yt == .list elem then .ok (.list elem)
          else .error s!"listConcat mismatch: expected list {reprStr elem}, got {reprStr yt}"
      | .ok other => .error s!"listConcat expects list, got {reprStr other}"
    | .listContains xs item =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list elem) =>
        if !elem.isEqVal then
          .error s!"listContains forbidden on compound element type {reprStr elem}"
        else
          match inferExpr env item with
          | .error e => .error e
          | .ok it =>
            if it == elem then .ok .bool
            else .error s!"listContains item mismatch: expected {reprStr elem}, got {reprStr it}"
      | .ok other => .error s!"listContains expects list, got {reprStr other}"
    | .listAny xs binder pred =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list elem) =>
        match bindFresh fnNames env binder elem with
        | .error e => .error e
        | .ok env' =>
          match inferExpr env' pred with
          | .error e => .error e
          | .ok .bool => .ok .bool
          | .ok pt => .error s!"listAny predicate must be bool, got {reprStr pt}"
      | .ok other => .error s!"listAny expects list, got {reprStr other}"
    | .listAll xs binder pred =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list elem) =>
        match bindFresh fnNames env binder elem with
        | .error e => .error e
        | .ok env' =>
          match inferExpr env' pred with
          | .error e => .error e
          | .ok .bool => .ok .bool
          | .ok pt => .error s!"listAll predicate must be bool, got {reprStr pt}"
      | .ok other => .error s!"listAll expects list, got {reprStr other}"
    | .listFilter xs binder pred =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list elem) =>
        match bindFresh fnNames env binder elem with
        | .error e => .error e
        | .ok env' =>
          match inferExpr env' pred with
          | .error e => .error e
          | .ok .bool => .ok (.list elem)
          | .ok pt => .error s!"listFilter predicate must be bool, got {reprStr pt}"
      | .ok other => .error s!"listFilter expects list, got {reprStr other}"
    | .listMap xs binder body =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list elem) =>
        match bindFresh fnNames env binder elem with
        | .error e => .error e
        | .ok env' =>
          match inferExpr env' body with
          | .error e => .error e
          | .ok outElem => .ok (.list outElem)
      | .ok other => .error s!"listMap expects list, got {reprStr other}"
    | .listFind xs binder pred =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list (.option _)) => .error "listFind on list of options forbidden (would produce Option<Option<T>>)"
      | .ok (.list elem) =>
        match bindFresh fnNames env binder elem with
        | .error e => .error e
        | .ok env' =>
          match inferExpr env' pred with
          | .error e => .error e
          | .ok .bool => .ok (.option elem)
          | .ok pt => .error s!"listFind predicate must be bool, got {reprStr pt}"
      | .ok other => .error s!"listFind expects list, got {reprStr other}"
    | .listRemoveFirstWhere xs binder pred =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list elem) =>
        match bindFresh fnNames env binder elem with
        | .error e => .error e
        | .ok env' =>
          match inferExpr env' pred with
          | .error e => .error e
          | .ok .bool => .ok (.list elem)
          | .ok pt => .error s!"listRemoveFirstWhere predicate must be bool, got {reprStr pt}"
      | .ok other => .error s!"listRemoveFirstWhere expects list, got {reprStr other}"
    | .listFold xs init accBinder itemBinder body =>
      match inferExpr env xs with
      | .error e => .error e
      | .ok (.list elem) =>
        match inferExpr env init with
        | .error e => .error e
        | .ok accTy =>
          match bindFresh fnNames env accBinder accTy with
          | .error e => .error e
          | .ok env1 =>
            match bindFresh fnNames env1 itemBinder elem with
            | .error e => .error e
            | .ok env2 =>
              match inferExpr env2 body with
              | .error e => .error e
              | .ok bodyTy =>
                if bodyTy == accTy then .ok accTy
                else .error s!"listFold body type mismatch: expected {reprStr accTy}, got {reprStr bodyTy}"
      | .ok other => .error s!"listFold expects list, got {reprStr other}"
    | .letIn name rhs body =>
      match inferExpr env rhs with
      | .error e => .error e
      | .ok rhsTy =>
        match bindFresh fnNames env name rhsTy with
        | .error e => .error e
        | .ok env' => inferExpr env' body
    | .ifThenElse cond thenBranch elseBranch =>
      match inferExpr env cond with
      | .error e => .error e
      | .ok .bool =>
        match inferExpr env thenBranch with
        | .error e => .error e
        | .ok tt =>
          match inferExpr env elseBranch with
          | .error e => .error e
          | .ok et =>
            if tt == et then .ok tt
            else .error s!"ifThenElse branch type mismatch: {reprStr tt} vs {reprStr et}"
      | .ok ct => .error s!"ifThenElse condition must be bool, got {reprStr ct}"
    | .call fnName arg =>
      match availFns.find? (fun f => f.name == fnName) with
      | none => .error s!"unknown or non-preceding function '{fnName}' (call graph must be topologically ordered)"
      | some fd =>
        match inferExpr env arg with
        | .error e => .error e
        | .ok argTy =>
          if argTy == .struct fd.paramStruct then .ok fd.retTy
          else .error s!"call '{fnName}' expects struct '{fd.paramStruct}', got {reprStr argTy}"

  def inferFieldExprs (env : TyEnv) : List (String × KExpr) → Except String (List (String × KTy))
    | [] => .ok []
    | (k, e) :: rest =>
      match inferExpr env e with
      | .error err => .error err
      | .ok ty =>
        match inferFieldExprs env rest with
        | .error err => .error err
        | .ok tail => .ok ((k, ty) :: tail)
end

end InferExpr

private def checkConstList (seen : List String) : List KConstDecl → Except String Unit
  | [] => .ok ()
  | c :: rest =>
    if !isScreamingSnake c.name then .error s!"const '{c.name}' must be SCREAMING_SNAKE_CASE"
    else if seen.contains c.name then .error s!"duplicate const '{c.name}'"
    else
      match checkDoc s!"const '{c.name}'" c.doc with
      | .error e => .error e
      | .ok () =>
        match checkConstLiteral c.ty c.val with
        | .error e => .error e
        | .ok () => checkConstList (c.name :: seen) rest

private def checkVariants (ename : String) (seen : List String) : List String → Except String Unit
  | [] => .ok ()
  | v :: rest =>
    if !isPascalCase v then .error s!"enum variant '{ename}.{v}' must be PascalCase"
    else if seen.contains v then .error s!"duplicate enum variant '{ename}.{v}'"
    else checkVariants ename (v :: seen) rest

private def checkEnumList (seen : List String) : List KEnumDecl → Except String (List String)
  | [] => .ok seen
  | e :: rest =>
    if !isPascalCase e.name then .error s!"enum '{e.name}' must be PascalCase"
    else if seen.contains e.name then .error s!"duplicate enum '{e.name}'"
    else
      match checkDoc s!"enum '{e.name}'" e.doc with
      | .error err => .error err
      | .ok () =>
        if e.variants.isEmpty then .error s!"enum '{e.name}' must have at least one variant"
        else
          match checkVariants e.name [] e.variants with
          | .error err => .error err
          | .ok () => checkEnumList (e.name :: seen) rest

private def checkFields
    (sname : String)
    (enumNames structNames : List String)
    (badPrefix : List UInt8)
    (seen : List String)
    (boolCount prefixedCount : Nat) : List KFieldDecl → Except String Unit
  | [] =>
    if boolCount > 3 then
      .error s!"struct '{sname}' has {boolCount} bool fields (max 3 for clippy::struct_excessive_bools; use an enum)"
    else if prefixedCount ≥ 3 then
      .error s!"struct '{sname}' has {prefixedCount} fields sharing struct-name prefix (fails clippy::struct_field_names)"
    else .ok ()
  | f :: rest =>
    if !isSnakeCase f.name then .error s!"field '{sname}.{f.name}' must be snake_case"
    else if seen.contains f.name then .error s!"duplicate field '{sname}.{f.name}'"
    else
      match checkDoc s!"field '{sname}.{f.name}'" f.doc with
      | .error e => .error e
      | .ok () =>
        match checkTy enumNames structNames f.ty with
        | .error e => .error e
        | .ok () =>
          let bc := if f.ty == .bool then boolCount + 1 else boolCount
          let pc := if bytesStartWith f.name.toByteArray.data.toList badPrefix then prefixedCount + 1 else prefixedCount
          checkFields sname enumNames structNames badPrefix (f.name :: seen) bc pc rest

private def checkStructList (enumNames : List String) (seen : List String) :
    List KStructDecl → Except String (List String)
  | [] => .ok seen
  | s :: rest =>
    if !isPascalCase s.name then .error s!"struct '{s.name}' must be PascalCase"
    else if enumNames.contains s.name || seen.contains s.name then .error s!"duplicate type name '{s.name}'"
    else
      match checkDoc s!"struct '{s.name}'" s.doc with
      | .error e => .error e
      | .ok () =>
        if s.fields.isEmpty then .error s!"struct '{s.name}' must have at least one field"
        else
          match checkFields s.name enumNames seen (camelToSnakePrefixBytes s.name) [] 0 0 s.fields with
          | .error e => .error e
          | .ok () => checkStructList enumNames (s.name :: seen) rest

/-- Verify module name, doc, constants, enums, and structs; return `(enumNames, structNames)`. -/
def checkModuleHeader (m : KModule) : Except String (List String × List String) :=
  if !isSnakeCase m.name then .error s!"module name '{m.name}' must be snake_case"
  else
    match checkDoc s!"module '{m.name}'" m.doc with
    | .error e => .error e
    | .ok () =>
      match checkConstList [] m.consts with
      | .error e => .error e
      | .ok () =>
        match checkEnumList [] m.enums with
        | .error e => .error e
        | .ok enumNames =>
          match checkStructList enumNames [] m.structs with
          | .error e => .error e
          | .ok structNames => .ok (enumNames, structNames)

/-- Check one function declaration against module header and previously verified functions. -/
def checkOneFn
    (m : KModule)
    (enumNames structNames : List String)
    (seenFns : List KFnDecl)
    (f : KFnDecl) : Except String Unit :=
  if !isSnakeCase f.name then .error s!"function '{f.name}' must be snake_case"
  else if seenFns.any (fun prev => prev.name == f.name) then .error s!"duplicate function '{f.name}'"
  else if !isSnakeCase f.paramName then .error s!"function '{f.name}' parameter '{f.paramName}' must be snake_case"
  else if f.paramName == f.name || seenFns.any (fun prev => prev.name == f.paramName) then
    .error s!"function '{f.name}' parameter '{f.paramName}' shadows declared function"
  else
    match checkDoc s!"function '{f.name}'" f.doc with
    | .error e => .error e
    | .ok () =>
      if !structNames.contains f.paramStruct then .error s!"function '{f.name}' unknown param struct '{f.paramStruct}'"
      else
        match checkTy enumNames structNames f.retTy with
        | .error e => .error e
        | .ok () =>
          let fnNames := f.name :: (seenFns.map (·.name))
          match inferExpr m.consts m.enums m.structs enumNames structNames seenFns fnNames
              [(f.paramName, .struct f.paramStruct)] f.body with
          | .error e => .error e
          | .ok actualRet =>
            if actualRet == f.retTy then .ok ()
            else .error s!"function '{f.name}' body returns {reprStr actualRet}, expected {reprStr f.retTy}"

/-- Recursively verify a list of functions in topological definition-before-use order. -/
def checkFnList
    (m : KModule)
    (enumNames structNames : List String)
    (seenFns : List KFnDecl) : List KFnDecl → Except String Unit
  | [] => .ok ()
  | f :: rest =>
    match checkOneFn m enumNames structNames seenFns f with
    | .error e => .error e
    | .ok () => checkFnList m enumNames structNames (f :: seenFns) rest

/-- Verify every static soundness, acyclicity, naming, and cross-target lint invariant on `m`. -/
def checkModule (m : KModule) : Except String Unit :=
  match checkModuleHeader m with
  | .error e => .error e
  | .ok (enumNames, structNames) => checkFnList m enumNames structNames [] m.fns

end TypedEndpoints.KernelIR
