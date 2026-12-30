import TypedEndpoints.KernelIR.Syntax
import TypedEndpoints.KernelIR.Normalize

/-! # KernelIR.EmitPython — Zero-Dependency Python 3.12 Emitter

Emits stdlib-only Python 3.12 (`@dataclass(frozen=True, slots=True)`, PEP 695
`type X = Literal[...]`, `T | None`, `tuple[T, ...]`, `Final[int]`) that passes
`ruff check` (`select = ["ALL"]`) and `pyright --strict`. Formatting and line
wrapping are intentionally left to target formatters (`ruff format`).
-/

namespace TypedEndpoints.KernelIR

private def pyStructName (m : KModule) (name : String) : String :=
  match m.findStruct name with
  | some s => if s.isPublic then name else s!"_{name}"
  | none => name

private def pyFnName (m : KModule) (name : String) : String :=
  match m.findFn name with
  | some f => if f.isPublic then name else s!"_{name}"
  | none => name

private def pyTy (m : KModule) : KTy → String
  | .bool => "bool"
  | .int => "int"
  | .string => "str"
  | .enum n => n
  | .struct n => pyStructName m n
  | .option inner => s!"{pyTy m inner} | None"
  | .list elem => s!"tuple[{pyTy m elem}, ...]"

private def pyConstVal : KExpr → String
  | .litBool true => "True"
  | .litBool false => "False"
  | .litInt n => toString n
  | .litStr s => quoteStr s
  | _ => "0"

private def wrapPyPrec (prec minPrec : Nat) (s : String) : String :=
  if prec < minPrec then s!"({s})" else s

/-- Precedence-aware Python expression emitter.
    Precedence levels: `10` ternary `x if c else y`, `25` `or`, `35` `and`, `45` `not`,
    `60` ALL Python comparisons (`== != < <= > >= in not in is is not` — children
    require `61` to prevent Python's implicit comparison chaining!), `90` postfix, `100` atom. -/
private partial def emitPyExpr (m : KModule) (ind : Nat) (minPrec : Nat := 0) : KFlatExpr → String
  | .litBool true => "True"
  | .litBool false => "False"
  | .litInt n => toString n
  | .litStr s => quoteStr s
  | .constRef name => name
  | .var name _ => name
  | .field target _ fname _ => s!"{emitPyExpr m ind 90 target}.{fname}"
  | .enumLit _ variant => quoteStr variant
  | .structLit sname fields =>
    let pad := indentStr ind
    let innerPad := indentStr (ind + 4)
    let lines := fields.map fun (fn, _, fv) =>
      s!"{innerPad}{fn}={emitPyExpr m (ind + 4) 0 fv},"
    s!"{pyStructName m sname}(\n" ++ String.intercalate "\n" lines ++ s!"\n{pad})"
  | .structUpdate _ base updates =>
    let pad := indentStr ind
    let innerPad := indentStr (ind + 4)
    let lines := (s!"{innerPad}{emitPyExpr m (ind + 4) 0 base},") :: updates.map fun (fn, _, fv) =>
      s!"{innerPad}{fn}={emitPyExpr m (ind + 4) 0 fv},"
    "replace(\n" ++ String.intercalate "\n" lines ++ s!"\n{pad})"
  | .none _ => "None"
  | .some val _ => emitPyExpr m ind minPrec val
  | .optionIsSome scrut =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 scrut} is not None"
  | .optionIsNoneOr scrut _ binder pred =>
    let sStr := emitPyExpr m ind 61 scrut
    let pStr := emitPyExpr m ind 26 (substFlatVar binder scrut pred)
    wrapPyPrec 25 minPrec s!"{sStr} is None or {pStr}"
  | .optionUnwrapOr scrut _ fallback =>
    let sStr := emitPyExpr m ind 61 scrut
    let fStr := emitPyExpr m ind 10 fallback
    wrapPyPrec 10 minPrec s!"{sStr} if {sStr} is not None else {fStr}"
  | .optionMapField scrut _ fname _ =>
    let sStr := emitPyExpr m ind 90 scrut
    wrapPyPrec 10 minPrec s!"{sStr}.{fname} if {sStr} is not None else None"
  | .unary .not e =>
    match e with
    | .listContains xs item _ =>
      wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 item} not in {emitPyExpr m ind 61 xs}"
    | .optionIsSome scrut =>
      wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 scrut} is None"
    | .bin .eq ty lhs rhs =>
      emitPyExpr m ind minPrec (.bin .ne ty lhs rhs)
    | .bin .ne ty lhs rhs =>
      emitPyExpr m ind minPrec (.bin .eq ty lhs rhs)
    | .unary .not inner =>
      emitPyExpr m ind minPrec inner
    | _ =>
      wrapPyPrec 45 minPrec s!"not {emitPyExpr m ind 61 e}"
  | .unary .neg e => s!"_sat_neg({emitPyExpr m ind 0 e})"
  | .bin .eq _ (.none _) (.none _) => "True"
  | .bin .eq _ lhs (.none _) =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 lhs} is None"
  | .bin .eq _ (.none _) rhs =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 rhs} is None"
  | .bin .eq _ lhs rhs =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 lhs} == {emitPyExpr m ind 61 rhs}"
  | .bin .ne _ (.none _) (.none _) => "False"
  | .bin .ne _ lhs (.none _) =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 lhs} is not None"
  | .bin .ne _ (.none _) rhs =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 rhs} is not None"
  | .bin .ne _ lhs rhs =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 lhs} != {emitPyExpr m ind 61 rhs}"
  | .bin .lt _ lhs rhs =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 lhs} < {emitPyExpr m ind 61 rhs}"
  | .bin .le _ lhs rhs =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 lhs} <= {emitPyExpr m ind 61 rhs}"
  | .bin .gt _ lhs rhs =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 lhs} > {emitPyExpr m ind 61 rhs}"
  | .bin .ge _ lhs rhs =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 lhs} >= {emitPyExpr m ind 61 rhs}"
  | .bin .add _ lhs rhs => s!"_sat_add({emitPyExpr m ind 0 lhs}, {emitPyExpr m ind 0 rhs})"
  | .bin .sub _ lhs rhs => s!"_sat_sub({emitPyExpr m ind 0 lhs}, {emitPyExpr m ind 0 rhs})"
  | .bin .mul _ lhs rhs => s!"_sat_mul({emitPyExpr m ind 0 lhs}, {emitPyExpr m ind 0 rhs})"
  | .bin .max _ lhs rhs => s!"max({emitPyExpr m ind 0 lhs}, {emitPyExpr m ind 0 rhs})"
  | .bin .min _ lhs rhs => s!"min({emitPyExpr m ind 0 lhs}, {emitPyExpr m ind 0 rhs})"
  | .bin .and _ lhs rhs =>
    wrapPyPrec 35 minPrec s!"{emitPyExpr m ind 35 lhs} and {emitPyExpr m ind 35 rhs}"
  | .bin .or _ (.bin .eq _ a b) (.bin .eq _ a' c) =>
    if a == a' then
      -- Collapse `x == a or x == b` into `x in {a, b}` (satisfies ruff PLR1714).
      wrapPyPrec 60 minPrec
        (s!"{emitPyExpr m ind 61 a} in " ++ "{" ++ s!"{emitPyExpr m ind 0 b}, {emitPyExpr m ind 0 c}" ++ "}")
    else
      wrapPyPrec 25 minPrec
        s!"{emitPyExpr m ind 25 (.bin .eq .bool a b)} or {emitPyExpr m ind 25 (.bin .eq .bool a' c)}"
  | .bin .or _ lhs rhs =>
    let lMin := match lhs with | .bin .and _ _ _ => 36 | _ => 25
    let rMin := match rhs with | .bin .and _ _ _ => 36 | _ => 25
    wrapPyPrec 25 minPrec s!"{emitPyExpr m ind lMin lhs} or {emitPyExpr m ind rMin rhs}"
  | .listEmpty _ => "()"
  | .listLen xs => s!"_clamp_int53(len({emitPyExpr m ind 0 xs}))"
  | .listHead xs _ =>
    let s := emitPyExpr m ind 90 xs
    wrapPyPrec 10 minPrec s!"{s}[0] if {s} else None"
  | .listLast xs _ =>
    let s := emitPyExpr m ind 90 xs
    wrapPyPrec 10 minPrec s!"{s}[-1] if {s} else None"
  | .listPush (.listEmpty _) item _ => s!"({emitPyExpr m ind 0 item},)"
  | .listPush xs item _ => s!"(*{emitPyExpr m ind 90 xs}, {emitPyExpr m ind 0 item})"
  | .listConcat (.listPush (.listEmpty _) item _) ys _ =>
    s!"({emitPyExpr m ind 0 item}, *{emitPyExpr m ind 90 ys})"
  | .listConcat xs ys _ => s!"(*{emitPyExpr m ind 90 xs}, *{emitPyExpr m ind 90 ys})"
  | .listContains xs item _ =>
    wrapPyPrec 60 minPrec s!"{emitPyExpr m ind 61 item} in {emitPyExpr m ind 61 xs}"
  | .listAny xs _ binder pred =>
    let loopVar := if flatExprUsesVar binder pred then binder else "_"
    s!"any({emitPyExpr m ind 0 pred} for {loopVar} in {emitPyExpr m ind 11 xs})"
  | .listAll xs _ binder pred =>
    let loopVar := if flatExprUsesVar binder pred then binder else "_"
    s!"all({emitPyExpr m ind 0 pred} for {loopVar} in {emitPyExpr m ind 11 xs})"
  | .listFilter xs _ binder pred =>
    s!"tuple({binder} for {binder} in {emitPyExpr m ind 11 xs} if {emitPyExpr m ind 11 pred})"
  | .listMap xs _ _ binder body =>
    let loopVar := if flatExprUsesVar binder body then binder else "_"
    s!"tuple({emitPyExpr m ind 0 body} for {loopVar} in {emitPyExpr m ind 11 xs})"
  | .listFind xs _ binder pred =>
    s!"next(({binder} for {binder} in {emitPyExpr m ind 11 xs} if {emitPyExpr m ind 11 pred}), None)"
  | .inlineIf cond t e _ =>
    wrapPyPrec 10 minPrec s!"{emitPyExpr m ind 11 t} if {emitPyExpr m ind 11 cond} else {emitPyExpr m ind 10 e}"
  | .call fnName _ arg _ =>
    s!"{pyFnName m fnName}({emitPyExpr m ind 0 arg})"

private inductive PyTarget where
  | ret
  | assign (varName : String)

private inductive PyGuard where
  | expr (e : KFlatExpr)
  | isNone (scrut : KFlatExpr)
  | isNotNone (scrut : KFlatExpr)
  | eqEnum (scrut : KFlatExpr) (variant : String)

private def formatPyGuards (m : KModule) (ind : Nat) (guards : List PyGuard) : String :=
  let prec := if guards.length > 1 then 36 else 0
  let renderOne : PyGuard → String
    | .expr e => emitPyExpr m ind prec e
    | .isNone s => s!"{emitPyExpr m ind 61 s} is None"
    | .isNotNone s => s!"{emitPyExpr m ind 61 s} is not None"
    | .eqEnum s v => s!"{emitPyExpr m ind 61 s} == {quoteStr v}"
  String.intercalate " and " (guards.map renderOne)

private partial def isSelfAssignPy (varName : String) : KBlock → Bool
  | .mk [] (.expr (.var n _)) => n == varName
  | .mk [] (.ifTail _ t e) => isSelfAssignPy varName t && isSelfAssignPy varName e
  | .mk [] (.matchOptionTail _ _ _ _ n s) => isSelfAssignPy varName n && isSelfAssignPy varName s
  | .mk [] (.matchEnumTail _ _ arms) => arms.all fun (_, blk) => isSelfAssignPy varName blk
  | _ => false

private def emitPyResult (m : KModule) (ind : Nat) (tgt : PyTarget) (expr : KFlatExpr) : List String :=
  let pad := indentStr ind
  match tgt with
  | .ret => [s!"{pad}return {emitPyExpr m ind 0 expr}"]
  | .assign v => [s!"{pad}{v} = {emitPyExpr m ind 0 expr}"]

mutual
  private partial def emitPyBind (m : KModule) (ind : Nat) : KBind → List String
    | .letExpr name ty rhs =>
      let pad := indentStr ind
      let needsAnn :=
        match rhs with
        | .none _ | .listEmpty _ => true
        | _ => false
      let lhs := if needsAnn then s!"{name}: {pyTy m ty}" else name
      [s!"{pad}{lhs} = {emitPyExpr m ind 0 rhs}"]
    | .letIf name ty cond (.mk [] (.expr te)) (.mk [] (.expr ee)) =>
      let pad := indentStr ind
      let c1 := indentStr (ind + 4)
      let cStr := emitPyExpr m ind 11 cond
      let tStr := emitPyExpr m (ind + 4) 11 te
      let eStr := emitPyExpr m (ind + 4) 10 ee
      if !tStr.contains '\n' && !eStr.contains '\n' then
        [s!"{pad}{name}: {pyTy m ty} = {tStr} if {cStr} else {eStr}"]
      else
        [s!"{pad}{name}: {pyTy m ty}",
         s!"{pad}if {cStr}:",
         s!"{c1}{name} = {tStr}",
         s!"{pad}else:",
         s!"{c1}{name} = {eStr}"]
    | .letIf name ty cond thenBlk elseBlk =>
      let pad := indentStr ind
      [s!"{pad}{name}: {pyTy m ty}",
       s!"{pad}if {emitPyExpr m ind 0 cond}:"] ++
        emitPyBlock m (ind + 4) (.assign name) thenBlk ++
        emitPyElseChain m ind (.assign name) elseBlk
    | .letMatchOption name ty scrut _ binder binderUsed noneBlk someBlk =>
      let pad := indentStr ind
      let inner := indentStr (ind + 4)
      let sStr := emitPyExpr m ind 61 scrut
      let bindLine := if binderUsed then [s!"{inner}{binder} = {sStr}"] else []
      [s!"{pad}{name}: {pyTy m ty}",
       s!"{pad}if {sStr} is None:"] ++
        emitPyBlock m (ind + 4) (.assign name) noneBlk ++
        [s!"{pad}else:"] ++
        bindLine ++
        emitPyBlock m (ind + 4) (.assign name) someBlk
    | .letMatchEnum name ty _ scrut arms =>
      let pad := indentStr ind
      let sStr := emitPyExpr m ind 61 scrut
      -- Collapse 2-arm scalar enum match to ternary (satisfies ruff SIM108).
      match arms with
      | [(v1, .mk [] (.expr e1)), (_, .mk [] (.expr e2))] =>
        let r1 := emitPyExpr m (ind + 4) 11 e1
        let r2 := emitPyExpr m (ind + 4) 10 e2
        if !r1.contains '\n' && !r2.contains '\n' then
          [s!"{pad}{name}: {pyTy m ty} = {r1} if {sStr} == {quoteStr v1} else {r2}"]
        else
          [s!"{pad}{name}: {pyTy m ty}",
           s!"{pad}if {sStr} == {quoteStr v1}:"] ++
            emitPyResult m (ind + 4) (.assign name) e1 ++
            [s!"{pad}else:"] ++
            emitPyResult m (ind + 4) (.assign name) e2
      | _ =>
        let rec go (first : Bool) : List (String × KBlock) → List String
          | [] => []
          | [(v, blk)] =>
            if first then
              [s!"{pad}if {sStr} == {quoteStr v}:"] ++ emitPyBlock m (ind + 4) (.assign name) blk
            else
              [s!"{pad}else:"] ++ emitPyBlock m (ind + 4) (.assign name) blk
          | (v, blk) :: rest =>
            let kw := if first then "if" else "elif"
            [s!"{pad}{kw} {sStr} == {quoteStr v}:"] ++
              emitPyBlock m (ind + 4) (.assign name) blk ++
              go false rest
        (s!"{pad}{name}: {pyTy m ty}") :: go true arms
    | .letFold name accTy _ xs init accBinder itemBinder itemUsed stepBlk =>
      let pad := indentStr ind
      let loopVar := if itemUsed then itemBinder else "_"
      [s!"{pad}{accBinder}: {pyTy m accTy} = {emitPyExpr m ind 0 init}",
       s!"{pad}for {loopVar} in {emitPyExpr m ind 0 xs}:"] ++
        emitPyBlock m (ind + 4) (.assign accBinder) stepBlk ++
        [s!"{pad}{name} = {accBinder}"]
    | .letRemoveFirst name outVar remVar elemTy xs binder predBinds pred =>
      let pad := indentStr ind
      let inner := indentStr (ind + 4)
      let inner2 := indentStr (ind + 8)
      [s!"{pad}{outVar}: list[{pyTy m elemTy}] = []",
       s!"{pad}{remVar} = False",
       s!"{pad}for {binder} in {emitPyExpr m ind 0 xs}:"] ++
        (predBinds.flatMap (emitPyBind m (ind + 4))) ++
        [s!"{inner}if not {remVar} and {emitPyExpr m (ind + 4) 36 pred}:",
         s!"{inner2}{remVar} = True",
         s!"{inner2}continue",
         s!"{inner}{outVar}.append({binder})",
         s!"{pad}{name} = tuple({outVar})"]
    | .letLoop name outVar kind elemTy xs binder binderUsed bodyBinds bodyExpr =>
      let pad := indentStr ind
      let inner := indentStr (ind + 4)
      let inner2 := indentStr (ind + 8)
      let xsStr := emitPyExpr m ind 0 xs
      let loopVar := if binderUsed then binder else "_"
      let bLines := bodyBinds.flatMap (emitPyBind m (ind + 4))
      match kind with
      | .map outElemTy =>
        [s!"{pad}{outVar}: list[{pyTy m outElemTy}] = []",
         s!"{pad}for {loopVar} in {xsStr}:"] ++
          bLines ++
          [s!"{inner}{outVar}.append({emitPyExpr m (ind + 4) 0 bodyExpr})",
           s!"{pad}{name} = tuple({outVar})"]
      | .filter =>
        [s!"{pad}{outVar}: list[{pyTy m elemTy}] = []",
         s!"{pad}for {loopVar} in {xsStr}:"] ++
          bLines ++
          [s!"{inner}if {emitPyExpr m (ind + 4) 0 bodyExpr}:",
           s!"{inner2}{outVar}.append({loopVar})",
           s!"{pad}{name} = tuple({outVar})"]
      | .any =>
        [s!"{pad}{name} = False",
         s!"{pad}for {loopVar} in {xsStr}:"] ++
          bLines ++
          [s!"{inner}if {emitPyExpr m (ind + 4) 0 bodyExpr}:",
           s!"{inner2}{name} = True",
           s!"{inner2}break"]
      | .all =>
        [s!"{pad}{name} = True",
         s!"{pad}for {loopVar} in {xsStr}:"] ++
          bLines ++
          [s!"{inner}if not {emitPyExpr m (ind + 4) 61 bodyExpr}:",
           s!"{inner2}{name} = False",
           s!"{inner2}break"]
      | .find =>
        [s!"{pad}{name}: {pyTy m elemTy} | None = None",
         s!"{pad}for {loopVar} in {xsStr}:"] ++
          bLines ++
          [s!"{inner}if {emitPyExpr m (ind + 4) 0 bodyExpr}:",
           s!"{inner2}{name} = {loopVar}",
           s!"{inner2}break"]

  /-- Collapse `else: if ...` / `else: matchOption` / `else: matchEnum` into `elif ...`
      (satisfies ruff PLR5501) and omit no-op self-assign branches (satisfies PLW0127). -/
  private partial def emitPyElseChain (m : KModule) (ind : Nat) (tgt : PyTarget) (blk : KBlock) : List String :=
    let pad := indentStr ind
    match tgt with
    | .assign v =>
      if isSelfAssignPy v blk then
        []
      else
        match blk with
        | .mk [] (.ifTail cond thenBlk elseBlk) =>
          if isSelfAssignPy v elseBlk then
            emitPyGuardedBranch m ind "elif" v [.expr cond] thenBlk
          else if isSelfAssignPy v thenBlk then
            emitPyGuardedBranch m ind "elif" v [.expr (.unary .not cond)] elseBlk
          else
            [s!"{pad}elif {emitPyExpr m ind 0 cond}:"] ++
              emitPyBlock m (ind + 4) tgt thenBlk ++
              emitPyElseChain m ind tgt elseBlk
        | .mk [] (.matchOptionTail scrut _ binder binderUsed noneBlk someBlk) =>
          let sStr := emitPyExpr m ind 61 scrut
          let inner := indentStr (ind + 4)
          if isSelfAssignPy v someBlk then
            emitPyGuardedBranch m ind "elif" v [.isNone scrut] noneBlk
          else if isSelfAssignPy v noneBlk then
            if !binderUsed then
              emitPyGuardedBranch m ind "elif" v [.isNotNone scrut] someBlk
            else
              [s!"{pad}elif {sStr} is not None:",
               s!"{inner}{binder} = {sStr}"] ++
                emitPyBlock m (ind + 4) tgt someBlk
          else
            [s!"{pad}elif {sStr} is None:"] ++
              emitPyBlock m (ind + 4) tgt noneBlk ++
              if binderUsed then
                [s!"{pad}else:",
                 s!"{inner}{binder} = {sStr}"] ++
                  emitPyBlock m (ind + 4) tgt someBlk
              else
                emitPyElseChain m ind tgt someBlk
        | .mk [] (.matchEnumTail _ scrut arms) =>
          let sStr := emitPyExpr m ind 61 scrut
          let kept := arms.filter fun (_, armBlk) => !isSelfAssignPy v armBlk
          let skipped := kept.length != arms.length
          match kept with
          | [] => []
          | [(variant, armBlk)] =>
            if skipped then
              emitPyGuardedBranch m ind "elif" v [.eqEnum scrut variant] armBlk
            else
              emitPyElseChain m ind tgt armBlk
          | _ =>
            let rec goElif : List (String × KBlock) → List String
              | [] => []
              | [(variant, armBlk)] =>
                if skipped then
                  emitPyGuardedBranch m ind "elif" v [.eqEnum scrut variant] armBlk
                else
                  emitPyElseChain m ind tgt armBlk
              | (variant, armBlk) :: rest =>
                [s!"{pad}elif {sStr} == {quoteStr variant}:"] ++
                  emitPyBlock m (ind + 4) tgt armBlk ++
                  goElif rest
            goElif kept
        | _ =>
          [s!"{pad}else:"] ++ emitPyBlock m (ind + 4) tgt blk
    | .ret =>
      match blk with
      | .mk [] (.ifTail cond thenBlk elseBlk) =>
        [s!"{pad}elif {emitPyExpr m ind 0 cond}:"] ++
          emitPyBlock m (ind + 4) tgt thenBlk ++
          emitPyElseChain m ind tgt elseBlk
      | _ =>
        [s!"{pad}else:"] ++ emitPyBlock m (ind + 4) tgt blk

  /-- Emit a one-sided guarded assignment (`if`/`elif cond: body`), fusing nested
      single-branch `if`, `matchOption`, and 1-kept-arm `matchEnum` guards with `and`
      (satisfies ruff SIM102) without redundant outer parens. -/
  private partial def emitPyGuardedBranch (m : KModule) (ind : Nat) (kw : String) (v : String)
      (guards : List PyGuard) (body : KBlock) : List String :=
    let pad := indentStr ind
    if isSelfAssignPy v body then
      if kw == "if" then [s!"{pad}pass"] else []
    else
      match body with
      | .mk [] (.ifTail c2 t2 e2) =>
        if isSelfAssignPy v e2 then
          emitPyGuardedBranch m ind kw v (guards ++ [.expr c2]) t2
        else if isSelfAssignPy v t2 then
          emitPyGuardedBranch m ind kw v (guards ++ [.expr (.unary .not c2)]) e2
        else
          [s!"{pad}{kw} {formatPyGuards m ind guards}:"] ++ emitPyBlock m (ind + 4) (.assign v) body
      | .mk [] (.matchOptionTail s2 _ b2 bUsed2 n2 sBlk2) =>
        if isSelfAssignPy v n2 then
          if !bUsed2 then
            emitPyGuardedBranch m ind kw v (guards ++ [.isNotNone s2]) sBlk2
          else
            let s2Str := emitPyExpr m ind 61 s2
            let inner := indentStr (ind + 4)
            [s!"{pad}{kw} {formatPyGuards m ind (guards ++ [.isNotNone s2])}:",
             s!"{inner}{b2} = {s2Str}"] ++
              emitPyBlock m (ind + 4) (.assign v) sBlk2
        else if isSelfAssignPy v sBlk2 then
          emitPyGuardedBranch m ind kw v (guards ++ [.isNone s2]) n2
        else
          [s!"{pad}{kw} {formatPyGuards m ind guards}:"] ++ emitPyBlock m (ind + 4) (.assign v) body
      | .mk [] (.matchEnumTail _ s2 arms2) =>
        let kept := arms2.filter fun (_, blk) => !isSelfAssignPy v blk
        match kept with
        | [] => if kw == "if" then [s!"{pad}pass"] else []
        | [(variant, armBlk)] =>
          emitPyGuardedBranch m ind kw v (guards ++ [.eqEnum s2 variant]) armBlk
        | _ =>
          [s!"{pad}{kw} {formatPyGuards m ind guards}:"] ++ emitPyBlock m (ind + 4) (.assign v) body
      | _ =>
        [s!"{pad}{kw} {formatPyGuards m ind guards}:"] ++ emitPyBlock m (ind + 4) (.assign v) body

  private partial def emitPyTail (m : KModule) (ind : Nat) (tgt : PyTarget) : KTail → List String
    | .expr e => emitPyResult m ind tgt e
    | .ifTail cond thenBlk elseBlk =>
      let pad := indentStr ind
      match tgt with
      | .ret =>
        [s!"{pad}if {emitPyExpr m ind 0 cond}:"] ++
          emitPyBlock m (ind + 4) .ret thenBlk ++
          emitPyBlock m ind .ret elseBlk
      | .assign v =>
        if isSelfAssignPy v elseBlk then
          if isSelfAssignPy v thenBlk then
            [s!"{pad}pass"]
          else
            emitPyGuardedBranch m ind "if" v [.expr cond] thenBlk
        else if isSelfAssignPy v thenBlk then
          emitPyGuardedBranch m ind "if" v [.expr (.unary .not cond)] elseBlk
        else
          [s!"{pad}if {emitPyExpr m ind 0 cond}:"] ++
            emitPyBlock m (ind + 4) tgt thenBlk ++
            emitPyElseChain m ind tgt elseBlk
    | .matchOptionTail scrut _ binder binderUsed noneBlk someBlk =>
      let pad := indentStr ind
      let sStr := emitPyExpr m ind 61 scrut
      match tgt with
      | .ret =>
        let bindLine := if binderUsed then [s!"{pad}{binder} = {sStr}"] else []
        [s!"{pad}if {sStr} is None:"] ++
          emitPyBlock m (ind + 4) .ret noneBlk ++
          bindLine ++
          emitPyBlock m ind .ret someBlk
      | .assign v =>
        let inner := indentStr (ind + 4)
        let bindLine := if binderUsed then [s!"{inner}{binder} = {sStr}"] else []
        if isSelfAssignPy v someBlk then
          if isSelfAssignPy v noneBlk then
            [s!"{pad}pass"]
          else
            emitPyGuardedBranch m ind "if" v [.isNone scrut] noneBlk
        else if isSelfAssignPy v noneBlk then
          if !binderUsed then
            emitPyGuardedBranch m ind "if" v [.isNotNone scrut] someBlk
          else
            [s!"{pad}if {sStr} is not None:"] ++
              bindLine ++
              emitPyBlock m (ind + 4) tgt someBlk
        else
          [s!"{pad}if {sStr} is None:"] ++
            emitPyBlock m (ind + 4) tgt noneBlk ++
            if binderUsed then
              [s!"{pad}else:"] ++
                bindLine ++
                emitPyBlock m (ind + 4) tgt someBlk
            else
              emitPyElseChain m ind tgt someBlk
    | .matchEnumTail _ scrut arms =>
      let pad := indentStr ind
      let sStr := emitPyExpr m ind 61 scrut
      match tgt with
      | .ret =>
        let rec go : List (String × KBlock) → List String
          | [] => []
          | [(_, blk)] => emitPyBlock m ind .ret blk
          | (v, blk) :: rest =>
            [s!"{pad}if {sStr} == {quoteStr v}:"] ++
              emitPyBlock m (ind + 4) .ret blk ++
              go rest
        go arms
      | .assign v =>
        let kept := arms.filter fun (_, blk) => !isSelfAssignPy v blk
        let skipped := kept.length != arms.length
        match kept with
        | [] => [s!"{pad}pass"]
        | [(variant, blk)] =>
          emitPyGuardedBranch m ind "if" v [.eqEnum scrut variant] blk
        | _ =>
          let rec goAssign (first : Bool) : List (String × KBlock) → List String
            | [] => []
            | [(variant, blk)] =>
              if first then
                emitPyGuardedBranch m ind "if" v [.eqEnum scrut variant] blk
              else if skipped then
                emitPyGuardedBranch m ind "elif" v [.eqEnum scrut variant] blk
              else
                emitPyElseChain m ind tgt blk
            | (variant, blk) :: rest =>
              let kw := if first then "if" else "elif"
              [s!"{pad}{kw} {sStr} == {quoteStr variant}:"] ++
                emitPyBlock m (ind + 4) tgt blk ++
                goAssign false rest
          goAssign true kept

  private partial def emitPyBlock (m : KModule) (ind : Nat) (tgt : PyTarget) : KBlock → List String
    | .mk binds tail =>
      match tgt, binds.reverse, tail with
      | .ret, (.letFold name accTy _ xs init accBinder itemBinder itemUsed stepBlk) :: restRev, .expr (.var retName _) =>
        if name == retName then
          let pad := indentStr ind
          let loopVar := if itemUsed then itemBinder else "_"
          (restRev.reverse.flatMap (emitPyBind m ind)) ++
            [s!"{pad}{accBinder}: {pyTy m accTy} = {emitPyExpr m ind 0 init}",
             s!"{pad}for {loopVar} in {emitPyExpr m ind 0 xs}:"] ++
            emitPyBlock m (ind + 4) (.assign accBinder) stepBlk ++
            [s!"{pad}return {accBinder}"]
        else
          (binds.flatMap (emitPyBind m ind)) ++ emitPyTail m ind tgt tail
      | .ret, (.letRemoveFirst name outVar remVar elemTy xs binder predBinds pred) :: restRev, .expr (.var retName _) =>
        if name == retName then
          let pad := indentStr ind
          let inner := indentStr (ind + 4)
          let inner2 := indentStr (ind + 8)
          (restRev.reverse.flatMap (emitPyBind m ind)) ++
            [s!"{pad}{outVar}: list[{pyTy m elemTy}] = []",
             s!"{pad}{remVar} = False",
             s!"{pad}for {binder} in {emitPyExpr m ind 0 xs}:"] ++
            (predBinds.flatMap (emitPyBind m (ind + 4))) ++
            [s!"{inner}if not {remVar} and {emitPyExpr m (ind + 4) 36 pred}:",
             s!"{inner2}{remVar} = True",
             s!"{inner2}continue",
             s!"{inner}{outVar}.append({binder})",
             s!"{pad}return tuple({outVar})"]
        else
          (binds.flatMap (emitPyBind m ind)) ++ emitPyTail m ind tgt tail
      | _, _, _ =>
        (binds.flatMap (emitPyBind m ind)) ++ emitPyTail m ind tgt tail
end

private def emitPyEnum (e : KEnumDecl) : String :=
  s!"type {e.name} = Literal[" ++ String.intercalate ", " (e.variants.map quoteStr) ++ "]"

private def emitPyStruct (m : KModule) (s : KStructDecl) : String :=
  let fs := s.fields.map fun fd => s!"    {fd.name}: {pyTy m fd.ty}"
  "@dataclass(frozen=True, slots=True)\n" ++
    s!"class {pyStructName m s.name}:\n" ++
    s!"    \"\"\"{s.doc}\"\"\"\n\n" ++
    String.intercalate "\n" fs

private def emitPyFn (m : KModule) (fn : KFnDecl) : String :=
  let name := pyFnName m fn.name
  let pStruct := pyStructName m fn.paramStruct
  let rTy := pyTy m fn.retTy
  let bodyLines := emitPyBlock m 4 .ret (lowerFunction m fn)
  s!"def {name}({fn.paramName}: {pStruct}) -> {rTy}:\n" ++
    s!"    \"\"\"{fn.doc}\"\"\"\n" ++
    String.intercalate "\n" bodyLines

/-- Sort strings in ruff `RUF022` isort-style order:
    0 = CONSTANT_CASE, 1 = PascalCase, 2 = snake_case; case-insensitive within each group. -/
private def isAllUpperConst (s : String) : Bool :=
  !s.isEmpty && s.toList.all fun c => c.isUpper || c.isDigit || c == '_'

private def ruffSortKey (s : String) : Nat × String × String :=
  let group :=
    if isAllUpperConst s then 0
    else if (s.toList.head?.map Char.isUpper).getD false then 1
    else 2
  (group, s.toLower, s)

private def ruffSortLt (a b : String) : Bool :=
  let (ga, la, ra) := ruffSortKey a
  let (gb, lb, rb) := ruffSortKey b
  if ga != gb then ga < gb
  else if la != lb then la < lb
  else ra < rb

private def sortRuffAll (xs : List String) : List String :=
  xs.toArray.qsort ruffSortLt |>.toList

/-- Emit a complete, stdlib-only Python 3.12 module for `m`. -/
def emitPython (m : KModule) : String := Id.run do
  let usesAdd := m.fns.any fun f => exprUsesOp "add" f.body
  let usesSub := m.fns.any fun f => exprUsesOp "sub" f.body
  let usesMul := m.fns.any fun f => exprUsesOp "mul" f.body
  let usesNeg := m.fns.any fun f => exprUsesOp "neg" f.body
  let usesLen := m.fns.any fun f => exprUsesOp "len" f.body
  let usesUpdate := m.fns.any fun f => exprUsesOp "update" f.body
  let usesClamp := usesAdd || usesSub || usesMul || usesNeg || usesLen
  let usesFinal := !m.consts.isEmpty || usesClamp
  let usesLiteral := !m.enums.isEmpty

  let doc :=
    s!"\"\"\"{m.doc}\n\n" ++
    s!"Generated by te-oracle from Lean 4 KernelIR ({m.name}) — DO NOT EDIT.\n" ++
    "\"\"\""

  let mut imports : List String := []
  if !m.structs.isEmpty then
    if usesUpdate then
      imports := imports ++ ["from dataclasses import dataclass, replace"]
    else
      imports := imports ++ ["from dataclasses import dataclass"]
  let mut typingItems : List String := []
  if usesFinal then typingItems := typingItems ++ ["Final"]
  if usesLiteral then typingItems := typingItems ++ ["Literal"]
  if !typingItems.isEmpty then
    imports := imports ++ [s!"from typing import {String.intercalate ", " typingItems}"]

  let allNames := sortRuffAll (
    (m.consts.map (·.name)) ++
    (m.enums.map (·.name)) ++
    ((m.structs.filter (·.isPublic)).map (·.name)) ++
    ((m.fns.filter (·.isPublic)).map (·.name))
  )
  let allBlock :=
    "__all__ = [\n" ++
    String.intercalate "\n" (allNames.map fun n => s!"    {quoteStr n},") ++
    "\n]"

  let mut sections : List String := [doc]
  if !imports.isEmpty then
    sections := sections ++ [String.intercalate "\n" imports]
  sections := sections ++ [allBlock]

  let mut constLines : List String := []
  if usesClamp then
    constLines := constLines ++ [
      "# IEEE-754 safe integer bounds (-(2^53 - 1) .. 2^53 - 1) shared across\n" ++
      "# Lean, TypeScript, Rust, and Python so arithmetic saturates identically.\n" ++
      "_MAX_INT53: Final[int] = 9007199254740991",
      "_MIN_INT53: Final[int] = -9007199254740991"
    ]
  for c in m.consts do
    constLines := constLines ++ [s!"{c.name}: Final[{pyTy m c.ty}] = {pyConstVal c.val}"]
  if !constLines.isEmpty then
    sections := sections ++ [String.intercalate "\n" constLines]

  if !m.enums.isEmpty then
    sections := sections ++ [String.intercalate "\n" (m.enums.map emitPyEnum)]

  let mut topDefs : List String := []
  if usesClamp then
    topDefs := topDefs ++ [
      "def _clamp_int53(n: int) -> int:\n" ++
      "    \"\"\"Clamp an integer into IEEE-754 safe Int53 bounds.\"\"\"\n" ++
      "    if n > _MAX_INT53:\n" ++
      "        return _MAX_INT53\n" ++
      "    if n < _MIN_INT53:\n" ++
      "        return _MIN_INT53\n" ++
      "    return n"
    ]
  if usesAdd then
    topDefs := topDefs ++ [
      "def _sat_add(a: int, b: int) -> int:\n" ++
      "    \"\"\"Add two Int53 integers with saturation.\"\"\"\n" ++
      "    return _clamp_int53(a + b)"
    ]
  if usesSub then
    topDefs := topDefs ++ [
      "def _sat_sub(a: int, b: int) -> int:\n" ++
      "    \"\"\"Subtract two Int53 integers with saturation.\"\"\"\n" ++
      "    return _clamp_int53(a - b)"
    ]
  if usesMul then
    topDefs := topDefs ++ [
      "def _sat_mul(a: int, b: int) -> int:\n" ++
      "    \"\"\"Multiply two Int53 integers with saturation.\"\"\"\n" ++
      "    return _clamp_int53(a * b)"
    ]
  if usesNeg then
    topDefs := topDefs ++ [
      "def _sat_neg(a: int) -> int:\n" ++
      "    \"\"\"Negate an Int53 integer with saturation.\"\"\"\n" ++
      "    return _clamp_int53(-a)"
    ]

  topDefs := topDefs ++ (m.structs.map (emitPyStruct m)) ++ (m.fns.map (emitPyFn m))

  let preamble := String.intercalate "\n\n" sections
  let body := String.intercalate "\n\n\n" topDefs
  s!"{preamble}\n\n\n{body}\n"

end TypedEndpoints.KernelIR
