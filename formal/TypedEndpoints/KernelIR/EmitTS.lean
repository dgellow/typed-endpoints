import TypedEndpoints.KernelIR.Syntax
import TypedEndpoints.KernelIR.Normalize

/-! # KernelIR.EmitTS — Zero-Dependency TypeScript Emitter

Emits JSR- and browser-portable TypeScript (`readonly` interfaces, string-literal
unions, `T | null` options, saturating `Int53` arithmetic) that passes `deno lint`,
`deno check` (`exactOptionalPropertyTypes`, `noImplicitReturns`,
`noUncheckedIndexedAccess`), `src/exact_optional_test.ts`, and
`src/portability_test.ts`. Formatting is intentionally left to target formatters.
-/

namespace TypedEndpoints.KernelIR

private def tsTy : KTy → String
  | .bool => "boolean"
  | .int => "number"
  | .string => "string"
  | .enum n => n
  | .struct n => n
  | .option inner => s!"{tsTy inner} | null"
  | .list (.option inner) => s!"readonly ({tsTy inner} | null)[]"
  | .list elem => s!"readonly {tsTy elem}[]"

private def tsConstVal : KExpr → String
  | .litBool true => "true"
  | .litBool false => "false"
  | .litInt n => toString n
  | .litStr s => quoteStr s
  | _ => "0"

private def wrapTSPrec (prec minPrec : Nat) (s : String) : String :=
  if prec < minPrec then s!"({s})" else s

/-- Precedence-aware TypeScript expression emitter.
    Precedence levels: `10` ternary `?:`, `15` nullish coalescing `??`,
    `30` `||`, `40` `&&`, `50` `===`/`!==`, `60` relational, `80` `!`, `90` postfix, `100` atom. -/
private partial def emitTSExpr (ind : Nat) (minPrec : Nat := 0) : KFlatExpr → String
  | .litBool true => "true"
  | .litBool false => "false"
  | .litInt n => toString n
  | .litStr s => quoteStr s
  | .constRef name => name
  | .var name _ => name
  | .field target _ fname _ => s!"{emitTSExpr ind 90 target}.{fname}"
  | .enumLit _ variant => quoteStr variant
  | .structLit _ fields =>
    let pad := indentStr ind
    let innerPad := indentStr (ind + 2)
    let lines := fields.map fun (fn, _, fv) =>
      let rhs := emitTSExpr (ind + 2) 0 fv
      if rhs == fn then s!"{innerPad}{fn},"
      else s!"{innerPad}{fn}: {rhs},"
    "{\n" ++ String.intercalate "\n" lines ++ s!"\n{pad}" ++ "}"
  | .structUpdate _ base updates =>
    let pad := indentStr ind
    let innerPad := indentStr (ind + 2)
    let bStr := emitTSExpr (ind + 2) 90 base
    let lines := (s!"{innerPad}...{bStr},") :: updates.map fun (fn, _, fv) =>
      let rhs := emitTSExpr (ind + 2) 0 fv
      if rhs == fn then s!"{innerPad}{fn},"
      else s!"{innerPad}{fn}: {rhs},"
    "{\n" ++ String.intercalate "\n" lines ++ s!"\n{pad}" ++ "}"
  | .none _ => "null"
  | .some val _ => emitTSExpr ind minPrec val
  | .optionIsSome scrut =>
    wrapTSPrec 50 minPrec s!"{emitTSExpr ind 51 scrut} !== null"
  | .optionIsNoneOr scrut _ binder pred =>
    let sStr := emitTSExpr ind 51 scrut
    let pStr := emitTSExpr ind 31 (substFlatVar binder scrut pred)
    wrapTSPrec 30 minPrec s!"{sStr} === null || {pStr}"
  | .optionUnwrapOr scrut _ fallback =>
    -- JS forbids unparenthesized mixing of `??` with `&&`/`||`; require child prec >= 45.
    wrapTSPrec 15 minPrec s!"{emitTSExpr ind 45 scrut} ?? {emitTSExpr ind 45 fallback}"
  | .optionMapField scrut _ fname _ =>
    wrapTSPrec 15 minPrec s!"{emitTSExpr ind 90 scrut}?.{fname} ?? null"
  | .unary .not e =>
    wrapTSPrec 80 minPrec s!"!{emitTSExpr ind 80 e}"
  | .unary .neg e => s!"satNeg({emitTSExpr ind 0 e})"
  | .bin .eq _ lhs rhs =>
    wrapTSPrec 50 minPrec s!"{emitTSExpr ind 51 lhs} === {emitTSExpr ind 51 rhs}"
  | .bin .ne _ lhs rhs =>
    wrapTSPrec 50 minPrec s!"{emitTSExpr ind 51 lhs} !== {emitTSExpr ind 51 rhs}"
  | .bin .lt _ lhs rhs =>
    wrapTSPrec 60 minPrec s!"{emitTSExpr ind 61 lhs} < {emitTSExpr ind 61 rhs}"
  | .bin .le _ lhs rhs =>
    wrapTSPrec 60 minPrec s!"{emitTSExpr ind 61 lhs} <= {emitTSExpr ind 61 rhs}"
  | .bin .gt _ lhs rhs =>
    wrapTSPrec 60 minPrec s!"{emitTSExpr ind 61 lhs} > {emitTSExpr ind 61 rhs}"
  | .bin .ge _ lhs rhs =>
    wrapTSPrec 60 minPrec s!"{emitTSExpr ind 61 lhs} >= {emitTSExpr ind 61 rhs}"
  | .bin .add _ lhs rhs => s!"satAdd({emitTSExpr ind 0 lhs}, {emitTSExpr ind 0 rhs})"
  | .bin .sub _ lhs rhs => s!"satSub({emitTSExpr ind 0 lhs}, {emitTSExpr ind 0 rhs})"
  | .bin .mul _ lhs rhs => s!"satMul({emitTSExpr ind 0 lhs}, {emitTSExpr ind 0 rhs})"
  | .bin .max _ lhs rhs => s!"Math.max({emitTSExpr ind 0 lhs}, {emitTSExpr ind 0 rhs})"
  | .bin .min _ lhs rhs => s!"Math.min({emitTSExpr ind 0 lhs}, {emitTSExpr ind 0 rhs})"
  | .bin .and _ lhs rhs =>
    wrapTSPrec 40 minPrec s!"{emitTSExpr ind 40 lhs} && {emitTSExpr ind 41 rhs}"
  | .bin .or _ lhs rhs =>
    let lMin := match lhs with | .bin .and _ _ _ => 41 | _ => 30
    let rMin := match rhs with | .bin .and _ _ _ => 41 | _ => 31
    wrapTSPrec 30 minPrec s!"{emitTSExpr ind lMin lhs} || {emitTSExpr ind rMin rhs}"
  | .listEmpty _ => "[]"
  | .listLen xs => s!"clampInt53({emitTSExpr ind 90 xs}.length)"
  | .listHead xs _ => wrapTSPrec 15 minPrec s!"{emitTSExpr ind 90 xs}[0] ?? null"
  | .listLast xs _ =>
    let s := emitTSExpr ind 90 xs
    wrapTSPrec 15 minPrec s!"{s}[{s}.length - 1] ?? null"
  | .listPush (.listEmpty _) item _ => s!"[{emitTSExpr ind 0 item}]"
  | .listPush xs item _ => s!"[...{emitTSExpr ind 90 xs}, {emitTSExpr ind 0 item}]"
  | .listConcat (.listPush (.listEmpty _) item _) ys _ =>
    s!"[{emitTSExpr ind 0 item}, ...{emitTSExpr ind 90 ys}]"
  | .listConcat xs ys _ => s!"[...{emitTSExpr ind 90 xs}, ...{emitTSExpr ind 90 ys}]"
  | .listContains xs item _ => s!"{emitTSExpr ind 90 xs}.includes({emitTSExpr ind 0 item})"
  | .listAny xs _ binder pred =>
    s!"{emitTSExpr ind 90 xs}.some(({binder}) => {emitTSExpr ind 0 pred})"
  | .listAll xs _ binder pred =>
    s!"{emitTSExpr ind 90 xs}.every(({binder}) => {emitTSExpr ind 0 pred})"
  | .listFilter xs _ binder pred =>
    s!"{emitTSExpr ind 90 xs}.filter(({binder}) => {emitTSExpr ind 0 pred})"
  | .listMap xs _ outElemTy binder body =>
    let xStr := emitTSExpr ind 90 xs
    let retAnn :=
      match outElemTy with
      | .struct _ | .enum _ => s!": {tsTy outElemTy}"
      | _ => ""
    let bStr := emitTSExpr ind 0 body
    if bStr.startsWith "{" then
      s!"{xStr}.map(({binder}){retAnn} => ({bStr}))"
    else
      s!"{xStr}.map(({binder}){retAnn} => {bStr})"
  | .listFind xs _ binder pred =>
    wrapTSPrec 15 minPrec s!"{emitTSExpr ind 90 xs}.find(({binder}) => {emitTSExpr ind 0 pred}) ?? null"
  | .inlineIf cond t e _ =>
    wrapTSPrec 10 minPrec s!"{emitTSExpr ind 11 cond} ? {emitTSExpr ind 11 t} : {emitTSExpr ind 10 e}"
  | .call fnName _ arg _ =>
    s!"{fnName}({emitTSExpr ind 0 arg})"
where
  substFlatVar (target : String) (repl : KFlatExpr) : KFlatExpr → KFlatExpr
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

private inductive TSTarget where
  | ret
  | assign (varName : String)

private def isSelfAssignTS (varName : String) : KBlock → Bool
  | .mk [] (.expr (.var n _)) => n == varName
  | _ => false

private def emitTSResult (ind : Nat) (tgt : TSTarget) (expr : KFlatExpr) : List String :=
  let pad := indentStr ind
  match tgt with
  | .ret => [s!"{pad}return {emitTSExpr ind 0 expr};"]
  | .assign v => [s!"{pad}{v} = {emitTSExpr ind 0 expr};"]

mutual
  private partial def emitTSBind (ind : Nat) : KBind → List String
    | .letExpr name ty rhs =>
      let pad := indentStr ind
      let needsAnn :=
        match rhs with
        | .none _ | .listEmpty _ => true
        | _ => false
      let lhs := if needsAnn then s!"const {name}: {tsTy ty}" else s!"const {name}"
      [s!"{pad}{lhs} = {emitTSExpr ind 0 rhs};"]
    | .letIf name ty cond (.mk [] (.expr te)) (.mk [] (.expr ee)) =>
      let pad := indentStr ind
      [s!"{pad}const {name}: {tsTy ty} = {emitTSExpr ind 11 cond} ? {emitTSExpr ind 11 te} : {emitTSExpr ind 10 ee};"]
    | .letIf name ty cond thenBlk elseBlk =>
      let pad := indentStr ind
      [s!"{pad}let {name}: {tsTy ty};",
       s!"{pad}if ({emitTSExpr ind 0 cond}) " ++ "{"] ++
        emitTSBlock (ind + 2) (.assign name) thenBlk ++
        [s!"{pad}" ++ "} else {"] ++
        emitTSBlock (ind + 2) (.assign name) elseBlk ++
        [s!"{pad}" ++ "}"]
    | .letMatchOption name ty scrut innerTy binder binderUsed noneBlk someBlk =>
      let pad := indentStr ind
      let innerPad := indentStr (ind + 2)
      let sStr := emitTSExpr ind 51 scrut
      let bindLine :=
        if binderUsed then [s!"{innerPad}const {binder}: {tsTy innerTy} = {sStr};"]
        else []
      [s!"{pad}let {name}: {tsTy ty};", s!"{pad}if ({sStr} === null) " ++ "{"] ++
        emitTSBlock (ind + 2) (.assign name) noneBlk ++
        [s!"{pad}" ++ "} else {"] ++
        bindLine ++
        emitTSBlock (ind + 2) (.assign name) someBlk ++
        [s!"{pad}" ++ "}"]
    | .letMatchEnum name ty _ scrut arms =>
      let pad := indentStr ind
      let casePad := indentStr (ind + 2)
      let bodyPad := indentStr (ind + 4)
      let sStr := emitTSExpr ind 0 scrut
      let armLines := arms.flatMap fun (variant, blk) =>
        [s!"{casePad}case {quoteStr variant}: " ++ "{"] ++
          emitTSBlock (ind + 4) (.assign name) blk ++
          [s!"{bodyPad}break;", s!"{casePad}" ++ "}"]
      [s!"{pad}let {name}: {tsTy ty};", s!"{pad}switch ({sStr}) " ++ "{"] ++
        armLines ++
        [s!"{pad}" ++ "}"]
    | .letFold name accTy _ xs init accBinder itemBinder stepBlk =>
      let pad := indentStr ind
      [s!"{pad}let {accBinder}: {tsTy accTy} = {emitTSExpr ind 0 init};",
       s!"{pad}for (const {itemBinder} of {emitTSExpr ind 0 xs}) " ++ "{"] ++
        emitTSBlock (ind + 2) (.assign accBinder) stepBlk ++
        [s!"{pad}" ++ "}",
         s!"{pad}const {name} = {accBinder};"]
    | .letRemoveFirst name outVar remVar elemTy xs binder predBinds pred =>
      let pad := indentStr ind
      let innerPad := indentStr (ind + 2)
      let inner2 := indentStr (ind + 4)
      [s!"{pad}const {outVar}: {tsTy elemTy}[] = [];",
       s!"{pad}let {remVar} = false;",
       s!"{pad}for (const {binder} of {emitTSExpr ind 0 xs}) " ++ "{"] ++
        (predBinds.flatMap (emitTSBind (ind + 2))) ++
        [s!"{innerPad}if (!{remVar} && {emitTSExpr (ind + 4) 41 pred}) " ++ "{",
         s!"{inner2}{remVar} = true;",
         s!"{inner2}continue;",
         s!"{innerPad}" ++ "}",
         s!"{innerPad}{outVar}.push({binder});",
         s!"{pad}" ++ "}",
         s!"{pad}const {name}: readonly {tsTy elemTy}[] = {outVar};"]
    | .letLoop name outVar kind elemTy xs binder bodyBinds bodyExpr =>
      let pad := indentStr ind
      let innerPad := indentStr (ind + 2)
      let inner2 := indentStr (ind + 4)
      let xsStr := emitTSExpr ind 0 xs
      let bLines := bodyBinds.flatMap (emitTSBind (ind + 2))
      match kind with
      | .map outElemTy =>
        [s!"{pad}const {outVar}: {tsTy outElemTy}[] = [];",
         s!"{pad}for (const {binder} of {xsStr}) " ++ "{"] ++
          bLines ++
          [s!"{innerPad}{outVar}.push({emitTSExpr (ind + 2) 0 bodyExpr});",
           s!"{pad}" ++ "}",
           s!"{pad}const {name}: readonly {tsTy outElemTy}[] = {outVar};"]
      | .filter =>
        [s!"{pad}const {outVar}: {tsTy elemTy}[] = [];",
         s!"{pad}for (const {binder} of {xsStr}) " ++ "{"] ++
          bLines ++
          [s!"{innerPad}if ({emitTSExpr (ind + 2) 0 bodyExpr}) " ++ "{",
           s!"{inner2}{outVar}.push({binder});",
           s!"{innerPad}" ++ "}",
           s!"{pad}" ++ "}",
           s!"{pad}const {name}: readonly {tsTy elemTy}[] = {outVar};"]
      | .any =>
        [s!"{pad}let {name} = false;",
         s!"{pad}for (const {binder} of {xsStr}) " ++ "{"] ++
          bLines ++
          [s!"{innerPad}if ({emitTSExpr (ind + 2) 0 bodyExpr}) " ++ "{",
           s!"{inner2}{name} = true;",
           s!"{inner2}break;",
           s!"{innerPad}" ++ "}",
           s!"{pad}" ++ "}"]
      | .all =>
        [s!"{pad}let {name} = true;",
         s!"{pad}for (const {binder} of {xsStr}) " ++ "{"] ++
          bLines ++
          [s!"{innerPad}if (!{emitTSExpr (ind + 2) 80 bodyExpr}) " ++ "{",
           s!"{inner2}{name} = false;",
           s!"{inner2}break;",
           s!"{innerPad}" ++ "}",
           s!"{pad}" ++ "}"]
      | .find =>
        [s!"{pad}let {name}: {tsTy elemTy} | null = null;",
         s!"{pad}for (const {binder} of {xsStr}) " ++ "{"] ++
          bLines ++
          [s!"{innerPad}if ({emitTSExpr (ind + 2) 0 bodyExpr}) " ++ "{",
           s!"{inner2}{name} = {binder};",
           s!"{inner2}break;",
           s!"{innerPad}" ++ "}",
           s!"{pad}" ++ "}"]

  private partial def emitTSTail (ind : Nat) (tgt : TSTarget) : KTail → List String
    | .expr e => emitTSResult ind tgt e
    | .ifTail cond thenBlk elseBlk =>
      let pad := indentStr ind
      match tgt with
      | .ret =>
        [s!"{pad}if ({emitTSExpr ind 0 cond}) " ++ "{"] ++
          emitTSBlock (ind + 2) .ret thenBlk ++
          [s!"{pad}" ++ "}"] ++
          emitTSBlock ind .ret elseBlk
      | .assign v =>
        if isSelfAssignTS v elseBlk then
          [s!"{pad}if ({emitTSExpr ind 0 cond}) " ++ "{"] ++
            emitTSBlock (ind + 2) tgt thenBlk ++
            [s!"{pad}" ++ "}"]
        else if isSelfAssignTS v thenBlk then
          [s!"{pad}if ({emitTSExpr ind 0 (.unary .not cond)}) " ++ "{"] ++
            emitTSBlock (ind + 2) tgt elseBlk ++
            [s!"{pad}" ++ "}"]
        else
          [s!"{pad}if ({emitTSExpr ind 0 cond}) " ++ "{"] ++
            emitTSBlock (ind + 2) tgt thenBlk ++
            [s!"{pad}" ++ "} else {"] ++
            emitTSBlock (ind + 2) tgt elseBlk ++
            [s!"{pad}" ++ "}"]
    | .matchOptionTail scrut innerTy binder binderUsed noneBlk someBlk =>
      let pad := indentStr ind
      let sStr := emitTSExpr ind 51 scrut
      match tgt with
      | .ret =>
        let bindLine :=
          if binderUsed then [s!"{pad}const {binder}: {tsTy innerTy} = {sStr};"]
          else []
        [s!"{pad}if ({sStr} === null) " ++ "{"] ++
          emitTSBlock (ind + 2) .ret noneBlk ++
          [s!"{pad}" ++ "}"] ++
          bindLine ++
          emitTSBlock ind .ret someBlk
      | .assign v =>
        let innerPad := indentStr (ind + 2)
        let bindLine :=
          if binderUsed then [s!"{innerPad}const {binder}: {tsTy innerTy} = {sStr};"]
          else []
        if isSelfAssignTS v someBlk then
          [s!"{pad}if ({sStr} === null) " ++ "{"] ++
            emitTSBlock (ind + 2) tgt noneBlk ++
            [s!"{pad}" ++ "}"]
        else if isSelfAssignTS v noneBlk then
          [s!"{pad}if ({sStr} !== null) " ++ "{"] ++
            bindLine ++
            emitTSBlock (ind + 2) tgt someBlk ++
            [s!"{pad}" ++ "}"]
        else
          [s!"{pad}if ({sStr} === null) " ++ "{"] ++
            emitTSBlock (ind + 2) tgt noneBlk ++
            [s!"{pad}" ++ "} else {"] ++
            bindLine ++
            emitTSBlock (ind + 2) tgt someBlk ++
            [s!"{pad}" ++ "}"]
    | .matchEnumTail _ scrut arms =>
      let pad := indentStr ind
      let casePad := indentStr (ind + 2)
      let bodyPad := indentStr (ind + 4)
      let sStr := emitTSExpr ind 0 scrut
      let armLines := arms.flatMap fun (variant, blk) =>
        match tgt with
        | .ret =>
          [s!"{casePad}case {quoteStr variant}: " ++ "{"] ++
            emitTSBlock (ind + 4) .ret blk ++
            [s!"{casePad}" ++ "}"]
        | .assign _ =>
          [s!"{casePad}case {quoteStr variant}: " ++ "{"] ++
            emitTSBlock (ind + 4) tgt blk ++
            [s!"{bodyPad}break;", s!"{casePad}" ++ "}"]
      [s!"{pad}switch ({sStr}) " ++ "{"] ++
        armLines ++
        [s!"{pad}" ++ "}"]

  private partial def emitTSBlock (ind : Nat) (tgt : TSTarget) : KBlock → List String
    | .mk binds tail =>
      match tgt, binds.reverse, tail with
      | .ret, (.letFold name accTy _ xs init accBinder itemBinder stepBlk) :: restRev, .expr (.var retName _) =>
        if name == retName then
          let pad := indentStr ind
          (restRev.reverse.flatMap (emitTSBind ind)) ++
            [s!"{pad}let {accBinder}: {tsTy accTy} = {emitTSExpr ind 0 init};",
             s!"{pad}for (const {itemBinder} of {emitTSExpr ind 0 xs}) " ++ "{"] ++
            emitTSBlock (ind + 2) (.assign accBinder) stepBlk ++
            [s!"{pad}" ++ "}",
             s!"{pad}return {accBinder};"]
        else
          (binds.flatMap (emitTSBind ind)) ++ emitTSTail ind tgt tail
      | _, _, _ =>
        (binds.flatMap (emitTSBind ind)) ++ emitTSTail ind tgt tail
end

private def emitTSEnum (e : KEnumDecl) : String :=
  s!"/** {e.doc} */\nexport type {e.name} = " ++
    String.intercalate " | " (e.variants.map quoteStr) ++ ";"

private def emitTSStruct (s : KStructDecl) : String :=
  let exp := if s.isPublic then "export " else ""
  let fields := s.fields.map fun fd => s!"  readonly {fd.name}: {tsTy fd.ty};"
  s!"/** {s.doc} */\n{exp}interface {s.name} " ++ "{\n" ++ String.intercalate "\n" fields ++ "\n}"

private def emitTSFn (m : KModule) (fn : KFnDecl) : String :=
  let exp := if fn.isPublic then "export " else ""
  let sig := s!"{exp}function {fn.name}({fn.paramName}: {fn.paramStruct}): {tsTy fn.retTy} " ++ "{"
  let bodyLines := emitTSBlock 2 .ret (lowerFunction m fn)
  s!"/** {fn.doc} */\n{sig}\n" ++ String.intercalate "\n" bodyLines ++ "\n}"

/-- Emit a complete, zero-dependency TypeScript module for `m`. -/
def emitTypeScript (m : KModule) : String := Id.run do
  let usesAdd := m.fns.any fun f => exprUsesOp "add" f.body
  let usesSub := m.fns.any fun f => exprUsesOp "sub" f.body
  let usesMul := m.fns.any fun f => exprUsesOp "mul" f.body
  let usesNeg := m.fns.any fun f => exprUsesOp "neg" f.body
  let usesLen := m.fns.any fun f => exprUsesOp "len" f.body
  let usesClamp := usesAdd || usesSub || usesNeg || usesLen
  let header :=
    "// Generated by te-oracle from Lean 4 KernelIR — DO NOT EDIT.\n" ++
    s!"// Module: {m.name}\n\n" ++
    s!"/**\n * {m.doc}\n *\n * @module\n */"

  let mut sections : List String := [header]

  if usesClamp || usesMul then
    let mut helpers : List String := [
      "// IEEE-754 safe integer bounds (-(2^53 - 1) .. 2^53 - 1). KernelIR saturates\n" ++
      "// all integer arithmetic to this range so TypeScript, Rust, Python, and Lean\n" ++
      "// produce bit-identical results without silent float64 precision loss.\n" ++
      "const MAX_INT53 = 9007199254740991;\nconst MIN_INT53 = -9007199254740991;"
    ]
    if usesClamp then
      helpers := helpers ++ [
        "/** Clamp an integer to safe Int53 bounds and canonicalize IEEE-754 -0 to 0. */\n" ++
        "function clampInt53(n: number): number {\n" ++
        "  if (n > MAX_INT53) return MAX_INT53;\n" ++
        "  if (n < MIN_INT53) return MIN_INT53;\n" ++
        "  return n === 0 ? 0 : n;\n" ++
        "}"
      ]
    if usesAdd then
      helpers := helpers ++ [
        "/** Saturating Int53 addition matching Lean KernelIR semantics. */\n" ++
        "function satAdd(a: number, b: number): number {\n  return clampInt53(a + b);\n}"
      ]
    if usesSub then
      helpers := helpers ++ [
        "/** Saturating Int53 subtraction matching Lean KernelIR semantics. */\n" ++
        "function satSub(a: number, b: number): number {\n  return clampInt53(a - b);\n}"
      ]
    if usesMul then
      helpers := helpers ++ [
        "// Use BigInt for the intermediate product because multiplying two Int53 numbers\n" ++
        "// can reach ~2^106, where float64 silently rounds low bits before clamping.\n" ++
        "const MAX_INT53_BIG = 9007199254740991n;\n" ++
        "const MIN_INT53_BIG = -9007199254740991n;\n\n" ++
        "/** Exact saturating Int53 multiplication matching Lean KernelIR semantics. */\n" ++
        "function satMul(a: number, b: number): number {\n" ++
        "  const p = BigInt(a) * BigInt(b);\n" ++
        "  if (p > MAX_INT53_BIG) return MAX_INT53;\n" ++
        "  if (p < MIN_INT53_BIG) return MIN_INT53;\n" ++
        "  return Number(p);\n" ++
        "}"
      ]
    if usesNeg then
      helpers := helpers ++ [
        "/** Saturating Int53 negation matching Lean KernelIR semantics. */\n" ++
        "function satNeg(a: number): number {\n  return clampInt53(-a);\n}"
      ]
    sections := sections ++ helpers

  if !m.consts.isEmpty then
    let cLines := m.consts.map fun c =>
      s!"/** {c.doc} */\nexport const {c.name}: {tsTy c.ty} = {tsConstVal c.val};"
    sections := sections ++ cLines

  sections := sections ++ (m.enums.map emitTSEnum)
  sections := sections ++ (m.structs.map emitTSStruct)
  sections := sections ++ (m.fns.map (emitTSFn m))

  String.intercalate "\n\n" sections ++ "\n"

end TypedEndpoints.KernelIR
