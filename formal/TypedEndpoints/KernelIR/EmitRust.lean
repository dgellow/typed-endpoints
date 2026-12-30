import TypedEndpoints.KernelIR.Syntax
import TypedEndpoints.KernelIR.Normalize

/-! # KernelIR.EmitRust — Idiomatic `clippy::pedantic`-Clean Rust Emitter

Emits zero-dependency (`serde` derive only), `cargo clippy -- -D warnings -W clippy::pedantic`
clean Rust code from a verified `KernelIR.KModule`. Formatting is intentionally left to
target formatters (`rustfmt`).
-/

namespace TypedEndpoints.KernelIR

private def formatRustInt (n : Int) : String :=
  let neg := n < 0
  let absStr := toString n.natAbs
  if absStr.length < 6 then
    toString n
  else
    let rec groupRev (idx : Nat) : List Char → List Char
      | [] => []
      | [c] => [c]
      | c :: rest =>
        if idx % 3 == 2 then c :: '_' :: groupRev (idx + 1) rest
        else c :: groupRev (idx + 1) rest
    let grouped := String.ofList (groupRev 0 absStr.toList.reverse).reverse
    if neg then s!"-{grouped}" else grouped

private def rustTy : KTy → String
  | .bool => "bool"
  | .int => "i64"
  | .string => "String"
  | .enum n => n
  | .struct n => n
  | .option inner => s!"Option<{rustTy inner}>"
  | .list elem => s!"Vec<{rustTy elem}>"

private def rustConstVal : KExpr → String
  | .litBool true => "true"
  | .litBool false => "false"
  | .litInt n => formatRustInt n
  | .litStr s => quoteStr s
  | _ => "0"

/-- Whether a `KFlatExpr` already produces a freshly owned Rust value (does not need `.clone()`). -/
private def rustIsFreshOwned : KFlatExpr → Bool
  | .litBool _ | .litInt _ | .litStr _ | .constRef _ | .enumLit _ _
  | .structLit _ _ | .structUpdate _ _ _ | .none _ | .some _ _
  | .optionIsSome _ | .optionIsNoneOr _ _ _ _ | .optionUnwrapOr _ _ _ | .optionMapField _ _ _ _
  | .unary _ _ | .bin _ _ _ _
  | .listEmpty _ | .listLen _ | .listHead _ _ | .listLast _ _
  | .listPush _ _ _ | .listConcat _ _ _ | .listContains _ _ _
  | .listAny _ _ _ _ | .listAll _ _ _ _ | .listFilter _ _ _ _
  | .listMap _ _ _ _ _ | .listFind _ _ _ _
  | .inlineIf _ _ _ _ | .call _ _ _ _ => true
  | .var _ ty => ty.isCopyRust
  | .field _ _ _ ty => ty.isCopyRust

private def wrapRustPrec (prec minPrec : Nat) (s : String) : String :=
  if prec < minPrec then s!"({s})" else s

/-- Whether a `Copy` expression is a side-effect-free constant/variable/field access
    safe to pass eagerly to `.unwrap_or(...)` without triggering `clippy::or_fun_call`
    or `clippy::unnecessary_lazy_evaluations`. -/
private def isRustCheapCopyExpr : KFlatExpr → Bool
  | .litBool _ | .litInt _ | .constRef _ | .var _ _ | .enumLit _ _ | .none _ => true
  | .field target _ _ _ => isRustCheapCopyExpr target
  | _ => false

/-- Check whether `target` appears free in a flattened expression (for unused `|_|` binders). -/
private partial def flatExprUsesVar (target : String) : KFlatExpr → Bool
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

/-- Precedence-aware Rust expression emitter. When `owned = true`, inserts `.clone()`
    only for non-`Copy` variable/field references, preventing `clippy::clone_on_copy`.
    Precedence levels: `10` inline `if`, `30` `||`, `40` `&&`, `50` comparisons (`> 50`
    prevents chained comparison compile errors), `80` `!`, `90` postfix, `100` atom.
    `refVars` tracks every in-scope `&T` variable (function parameter and non-`Copy`
    borrowed binders from `if let Some(b) = ...as_ref()`, `for b in ...`, and closures)
    so forwarding it to calls, loops, and slices avoids `&v` double-references
    (`clippy::needless_borrow` / E0277). -/
private partial def emitRustExpr (m : KModule) (refVars : List String) (ind : Nat) (owned : Bool)
    (e : KFlatExpr) (minPrec : Nat := 0) : String :=
  let raw :=
    match e with
    | .litBool true => "true"
    | .litBool false => "false"
    | .litInt n => formatRustInt n
    | .litStr s => s!"String::from({quoteStr s})"
    | .constRef name => name
    | .var name _ => name
    | .field target _ fname _ => s!"{emitRustExpr m refVars ind false target 90}.{fname}"
    | .enumLit ename variant => s!"{ename}::{variant}"
    | .structLit sname fields =>
      let pad := indentStr ind
      let innerPad := indentStr (ind + 4)
      let lines := fields.map fun (fn, _, fv) =>
        let rhs := emitRustExpr m refVars (ind + 4) true fv 0
        if rhs == fn then s!"{innerPad}{fn},"
        else s!"{innerPad}{fn}: {rhs},"
      s!"{sname} " ++ "{\n" ++ String.intercalate "\n" lines ++ s!"\n{pad}" ++ "}"
    | .structUpdate sname base updates =>
      let pad := indentStr ind
      let innerPad := indentStr (ind + 4)
      let bRef := emitRustExpr m refVars (ind + 4) false base 90
      let fieldDecls := (m.findStruct sname).map (·.fields) |>.getD []
      let lines := fieldDecls.map fun fd =>
        match updates.find? fun (fn, _, _) => fn == fd.name with
        | some (_, _, fv) =>
          let rhs := emitRustExpr m refVars (ind + 4) true fv 0
          if rhs == fd.name then s!"{innerPad}{fd.name},"
          else s!"{innerPad}{fd.name}: {rhs},"
        | none =>
          let access :=
            if fd.ty.isCopyRust then s!"{bRef}.{fd.name}"
            else s!"{bRef}.{fd.name}.clone()"
          s!"{innerPad}{fd.name}: {access},"
      s!"{sname} " ++ "{\n" ++ String.intercalate "\n" lines ++ s!"\n{pad}" ++ "}"
    | .none _ => "None"
    | .some val _ => s!"Some({emitRustExpr m refVars ind true val 0})"
    | .optionIsSome scrut => s!"{emitRustExpr m refVars ind false scrut 90}.is_some()"
    | .optionIsNoneOr scrut innerTy binder pred =>
      let sStr := emitRustExpr m refVars ind false scrut 90
      let used := flatExprUsesVar binder pred
      let pat := if used then binder else "_"
      let refVars' := if used && !innerTy.isCopyRust then binder :: refVars else refVars
      let pStr := emitRustExpr m refVars' ind false pred 0
      if innerTy.isCopyRust then s!"{sStr}.is_none_or(|{pat}| {pStr})"
      else s!"{sStr}.as_ref().is_none_or(|{pat}| {pStr})"
    | .optionUnwrapOr scrut innerTy fallback =>
      let sStr := emitRustExpr m refVars ind false scrut 90
      let fStr := emitRustExpr m refVars ind true fallback 0
      if innerTy.isCopyRust then
        if isRustCheapCopyExpr fallback then s!"{sStr}.unwrap_or({fStr})"
        else s!"{sStr}.unwrap_or_else(|| {fStr})"
      else
        s!"{sStr}.clone().unwrap_or_else(|| {fStr})"
    | .optionMapField scrut _ fname fTy =>
      let sStr := emitRustExpr m refVars ind false scrut 90
      if fTy.isCopyRust then s!"{sStr}.as_ref().map(|v| v.{fname})"
      else s!"{sStr}.as_ref().map(|v| v.{fname}.clone())"
    | .unary .not sub =>
      match sub with
      | .optionIsSome scrut => s!"{emitRustExpr m refVars ind false scrut 90}.is_none()"
      | .bin .eq ty lhs rhs => emitRustExpr m refVars ind false (.bin .ne ty lhs rhs) minPrec
      | .bin .ne ty lhs rhs => emitRustExpr m refVars ind false (.bin .eq ty lhs rhs) minPrec
      | .unary .not inner => emitRustExpr m refVars ind false inner minPrec
      | _ => wrapRustPrec 80 minPrec s!"!{emitRustExpr m refVars ind false sub 80}"
    | .unary .neg sub => s!"sat_neg({emitRustExpr m refVars ind true sub 0})"
    | .bin .eq _ (.none _) (.none _) => "true"
    | .bin .eq _ lhs (.none _) => s!"{emitRustExpr m refVars ind false lhs 90}.is_none()"
    | .bin .eq _ (.none _) rhs => s!"{emitRustExpr m refVars ind false rhs 90}.is_none()"
    | .bin .eq ty lhs rhs => wrapRustPrec 50 minPrec (emitRustEq m refVars ind ty "==" lhs rhs)
    | .bin .ne _ (.none _) (.none _) => "false"
    | .bin .ne _ lhs (.none _) => s!"{emitRustExpr m refVars ind false lhs 90}.is_some()"
    | .bin .ne _ (.none _) rhs => s!"{emitRustExpr m refVars ind false rhs 90}.is_some()"
    | .bin .ne ty lhs rhs => wrapRustPrec 50 minPrec (emitRustEq m refVars ind ty "!=" lhs rhs)
    | .bin .lt _ lhs rhs =>
      wrapRustPrec 50 minPrec s!"{emitRustExpr m refVars ind false lhs 51} < {emitRustExpr m refVars ind false rhs 51}"
    | .bin .le _ lhs rhs =>
      wrapRustPrec 50 minPrec s!"{emitRustExpr m refVars ind false lhs 51} <= {emitRustExpr m refVars ind false rhs 51}"
    | .bin .gt _ lhs rhs =>
      wrapRustPrec 50 minPrec s!"{emitRustExpr m refVars ind false lhs 51} > {emitRustExpr m refVars ind false rhs 51}"
    | .bin .ge _ lhs rhs =>
      wrapRustPrec 50 minPrec s!"{emitRustExpr m refVars ind false lhs 51} >= {emitRustExpr m refVars ind false rhs 51}"
    | .bin .add _ lhs rhs => s!"sat_add({emitRustExpr m refVars ind true lhs 0}, {emitRustExpr m refVars ind true rhs 0})"
    | .bin .sub _ lhs rhs => s!"sat_sub({emitRustExpr m refVars ind true lhs 0}, {emitRustExpr m refVars ind true rhs 0})"
    | .bin .mul _ lhs rhs => s!"sat_mul({emitRustExpr m refVars ind true lhs 0}, {emitRustExpr m refVars ind true rhs 0})"
    | .bin .max _ lhs rhs => s!"i64::max({emitRustExpr m refVars ind true lhs 0}, {emitRustExpr m refVars ind true rhs 0})"
    | .bin .min _ lhs rhs => s!"i64::min({emitRustExpr m refVars ind true lhs 0}, {emitRustExpr m refVars ind true rhs 0})"
    | .bin .and _ lhs rhs =>
      wrapRustPrec 40 minPrec s!"{emitRustExpr m refVars ind false lhs 40} && {emitRustExpr m refVars ind false rhs 41}"
    | .bin .or _ lhs rhs =>
      let lMin := match lhs with | .bin .and _ _ _ => 41 | _ => 30
      let rMin := match rhs with | .bin .and _ _ _ => 41 | _ => 31
      wrapRustPrec 30 minPrec s!"{emitRustExpr m refVars ind false lhs lMin} || {emitRustExpr m refVars ind false rhs rMin}"
    | .listEmpty _ => "Vec::new()"
    | .listLen xs =>
      s!"i64::try_from({emitRustExpr m refVars ind false xs 90}.len()).unwrap_or(MAX_INT53).min(MAX_INT53)"
    | .listHead xs elemTy =>
      let s := emitRustExpr m refVars ind false xs 90
      if elemTy.isCopyRust then s!"{s}.first().copied()" else s!"{s}.first().cloned()"
    | .listLast xs elemTy =>
      let s := emitRustExpr m refVars ind false xs 90
      if elemTy.isCopyRust then s!"{s}.last().copied()" else s!"{s}.last().cloned()"
    | .listPush (.listEmpty _) item _ =>
      s!"vec![{emitRustExpr m refVars ind true item 0}]"
    | .listPush xs item _ =>
      let pad := indentStr ind
      let inner := indentStr (ind + 4)
      let xStr := emitRustExpr m refVars (ind + 4) true xs 0
      let iStr := emitRustExpr m refVars (ind + 4) true item 0
      "{\n" ++ s!"{inner}let mut k_next = {xStr};\n{inner}k_next.push({iStr});\n{inner}k_next\n{pad}" ++ "}"
    | .listConcat (.listPush (.listEmpty _) item _) ys _ =>
      let pad := indentStr ind
      let inner := indentStr (ind + 4)
      let iStr := emitRustExpr m refVars (ind + 4) true item 0
      let yStr := emitRustExpr m refVars (ind + 4) false ys 90
      let yRef := emitRustRef m refVars (ind + 4) ys
      "{\n" ++
        s!"{inner}let mut k_next = Vec::with_capacity({yStr}.len() + 1);\n" ++
        s!"{inner}k_next.push({iStr});\n" ++
        s!"{inner}k_next.extend_from_slice({yRef});\n" ++
        s!"{inner}k_next\n{pad}" ++ "}"
    | .listConcat xs ys _ =>
      let pad := indentStr ind
      let inner := indentStr (ind + 4)
      let xStr := emitRustExpr m refVars (ind + 4) true xs 0
      let yRef := emitRustRef m refVars (ind + 4) ys
      "{\n" ++ s!"{inner}let mut k_next = {xStr};\n{inner}k_next.extend_from_slice({yRef});\n{inner}k_next\n{pad}" ++ "}"
    | .listContains xs item elemTy =>
      let xStr := emitRustExpr m refVars ind false xs 90
      match elemTy with
      | .string =>
        s!"{xStr}.iter().any(|k_elem| k_elem.as_str() == {emitRustExpr m refVars ind false item 90}.as_str())"
      | .option .string =>
        s!"{xStr}.iter().any(|k_elem| k_elem.as_deref() == {emitRustOptStrDeref m refVars ind item})"
      | _ => s!"{xStr}.contains({emitRustRef m refVars ind item})"
    | .listAny xs elemTy binder pred =>
      let xStr := emitRustExpr m refVars ind false xs 90
      let used := flatExprUsesVar binder pred
      let bindPat :=
        if !used then "_"
        else if elemTy.isCopyRust then s!"&{binder}"
        else binder
      let refVars' := if used && !elemTy.isCopyRust then binder :: refVars else refVars
      s!"{xStr}.iter().any(|{bindPat}| {emitRustExpr m refVars' ind false pred 0})"
    | .listAll xs elemTy binder pred =>
      let xStr := emitRustExpr m refVars ind false xs 90
      let used := flatExprUsesVar binder pred
      let bindPat :=
        if !used then "_"
        else if elemTy.isCopyRust then s!"&{binder}"
        else binder
      let refVars' := if used && !elemTy.isCopyRust then binder :: refVars else refVars
      s!"{xStr}.iter().all(|{bindPat}| {emitRustExpr m refVars' ind false pred 0})"
    | .listFilter xs elemTy binder pred =>
      let xStr := emitRustExpr m refVars ind false xs 90
      let used := flatExprUsesVar binder pred
      -- `filter` yields `&&T`: `&&b` yields owned `T` for Copy; `&b` yields `&T` for non-Copy (avoiding `&&T.clone()`).
      let bindPat :=
        if !used then "_"
        else if elemTy.isCopyRust then s!"&&{binder}"
        else s!"&{binder}"
      let refVars' := if used && !elemTy.isCopyRust then binder :: refVars else refVars
      let collect := if elemTy.isCopyRust then ".copied().collect::<Vec<_>>()" else ".cloned().collect::<Vec<_>>()"
      s!"{xStr}.iter().filter(|{bindPat}| {emitRustExpr m refVars' ind false pred 0}){collect}"
    | .listMap xs elemTy _ binder body =>
      let xStr := emitRustExpr m refVars ind false xs 90
      let used := flatExprUsesVar binder body
      let bindPat :=
        if !used then "_"
        else if elemTy.isCopyRust then s!"&{binder}"
        else binder
      let refVars' := if used && !elemTy.isCopyRust then binder :: refVars else refVars
      s!"{xStr}.iter().map(|{bindPat}| {emitRustExpr m refVars' ind true body 0}).collect::<Vec<_>>()"
    | .listFind xs elemTy binder pred =>
      let xStr := emitRustExpr m refVars ind false xs 90
      let used := flatExprUsesVar binder pred
      let bindPat :=
        if !used then "_"
        else if elemTy.isCopyRust then s!"&&{binder}"
        else s!"&{binder}"
      let refVars' := if used && !elemTy.isCopyRust then binder :: refVars else refVars
      let finish := if elemTy.isCopyRust then ".copied()" else ".cloned()"
      s!"{xStr}.iter().find(|{bindPat}| {emitRustExpr m refVars' ind false pred 0}){finish}"
    | .inlineIf cond te ee _ =>
      let (c, t, f) :=
        match cond with
        | .unary .not inner => (inner, ee, te)
        | .bin .ne ty a b => (.bin .eq ty a b, ee, te)
        | _ => (cond, te, ee)
      wrapRustPrec 10 minPrec
        (s!"if {emitRustExpr m refVars ind false c 0} " ++ "{ " ++
          emitRustExpr m refVars ind true t 0 ++ " } else { " ++
          emitRustExpr m refVars ind true f 0 ++ " }")
    | .call fnName _ arg _ =>
      s!"{fnName}({emitRustRef m refVars ind arg})"
  if owned && !rustIsFreshOwned e then s!"{raw}.clone()" else raw
where
  /-- Emit a `&T` reference to `e`, omitting redundant `&` when `e` is already an in-scope `&T` binder. -/
  emitRustRef (m : KModule) (refVars : List String) (ind : Nat) (e : KFlatExpr) : String :=
    match e with
    | .var v _ =>
      if refVars.contains v then v
      else s!"&{v}"
    | _ => s!"&{emitRustExpr m refVars ind false e 90}"

  /-- Render an `Option<String>` expression as `Option<&str>`, typing `None` cleanly. -/
  emitRustOptStrDeref (m : KModule) (refVars : List String) (ind : Nat) : KFlatExpr → String
    | .none _ => "None::<&str>"
    | .some (.litStr s) _ => s!"Some({quoteStr s})"
    | other => s!"{emitRustExpr m refVars ind false other 90}.as_deref()"

  emitRustEq (m : KModule) (refVars : List String) (ind : Nat) (ty : KTy) (op : String)
      (lhs rhs : KFlatExpr) : String :=
    let (lStr, rStr) :=
      match ty with
      | .string =>
        (s!"{emitRustExpr m refVars ind false lhs 90}.as_str()",
         s!"{emitRustExpr m refVars ind false rhs 90}.as_str()")
      | .option .string =>
        (emitRustOptStrDeref m refVars ind lhs,
         emitRustOptStrDeref m refVars ind rhs)
      | _ =>
        (emitRustExpr m refVars ind false lhs 51,
         emitRustExpr m refVars ind false rhs 51)
    s!"{lStr} {op} {rStr}"

/-- Flip negated `if !c` / `if a != b` to satisfy `clippy::if_not_else`. -/
private def normalizeRustIf (cond : KFlatExpr) (tBlk eBlk : KBlock) : KFlatExpr × KBlock × KBlock :=
  match cond with
  | .unary .not inner => (inner, eBlk, tBlk)
  | .bin .ne ty a b => (.bin .eq ty a b, eBlk, tBlk)
  | _ => (cond, tBlk, eBlk)

/-- Group enum match arms with identical rendered bodies to satisfy `clippy::match_same_arms`. -/
private def groupRustArms (ename : String) (rendered : List (String × Bool × String)) :
    List (String × Bool × String) :=
  let rec go (acc : List (List String × Bool × String)) :
      List (String × Bool × String) → List (String × Bool × String)
    | [] =>
      acc.map fun (vs, isSingle, body) =>
        (String.intercalate " | " (vs.map fun v => s!"{ename}::{v}"), isSingle, body)
    | (v, isSingle, body) :: rest =>
      if acc.any fun (_, _, b) => b == body then
        let acc' := acc.map fun (vs, s, b) => if b == body then (vs ++ [v], s, b) else (vs, s, b)
        go acc' rest
      else
        go (acc ++ [([v], isSingle, body)]) rest
  go [] rendered

mutual
  private partial def emitRustBind (m : KModule) (refVars : List String) (ind : Nat) : KBind → List String
    | .letExpr name ty rhs =>
      let pad := indentStr ind
      let needsAnn :=
        match rhs with
        | .none _ | .listEmpty _ => true
        | _ => false
      let lhs := if needsAnn then s!"let {name}: {rustTy ty}" else s!"let {name}"
      [s!"{pad}{lhs} = {emitRustExpr m refVars ind true rhs 0};"]
    | .letIf name _ cond thenBlk elseBlk =>
      let pad := indentStr ind
      let (c, tB, eB) := normalizeRustIf cond thenBlk elseBlk
      [s!"{pad}let {name} = if {emitRustExpr m refVars ind false c 0} " ++ "{"] ++
        emitRustBlock m refVars (ind + 4) tB ++
        emitRustElseChain m refVars ind eB true
    | .letMatchOption name _ scrut innerTy binder binderUsed noneBlk someBlk =>
      let pad := indentStr ind
      let sStr := emitRustExpr m refVars ind false scrut 90
      let header :=
        if !binderUsed then s!"{pad}let {name} = if {sStr}.is_some() " ++ "{"
        else if innerTy.isCopyRust then s!"{pad}let {name} = if let Some({binder}) = {sStr} " ++ "{"
        else s!"{pad}let {name} = if let Some({binder}) = {sStr}.as_ref() " ++ "{"
      let someRefVars := if binderUsed && !innerTy.isCopyRust then binder :: refVars else refVars
      [header] ++
        emitRustBlock m someRefVars (ind + 4) someBlk ++
        emitRustElseChain m refVars ind noneBlk true
    | .letMatchEnum name _ ename scrut arms =>
      let pad := indentStr ind
      let armPad := indentStr (ind + 4)
      let rendered := arms.map fun (v, blk) =>
        match blk with
        | .mk [] (.expr e) => (v, true, emitRustExpr m refVars (ind + 4) true e 0)
        | _ => (v, false, String.intercalate "\n" (emitRustBlock m refVars (ind + 8) blk))
      let grouped := groupRustArms ename rendered
      let armLines := grouped.map fun (pat, isSingle, body) =>
        if isSingle then s!"{armPad}{pat} => {body},"
        else s!"{armPad}{pat} => " ++ "{\n" ++ body ++ s!"\n{armPad}" ++ "}"
      [s!"{pad}let {name} = match {emitRustExpr m refVars ind false scrut 0} " ++ "{"] ++
        armLines ++
        [s!"{pad}" ++ "};"]
    | .letFold name accTy elemTy xs init accBinder itemBinder stepBlk =>
      let pad := indentStr ind
      let inner := indentStr (ind + 4)
      let needsAnn :=
        match init with
        | .none _ | .listEmpty _ => true
        | _ => false
      let initDecl :=
        if needsAnn then s!"{pad}let mut {accBinder}: {rustTy accTy} = {emitRustExpr m refVars ind true init 0};"
        else s!"{pad}let mut {accBinder} = {emitRustExpr m refVars ind true init 0};"
      let loopPat := if elemTy.isCopyRust then s!"&{itemBinder}" else itemBinder
      let stepRefVars := if !elemTy.isCopyRust then itemBinder :: refVars else refVars
      let stepLines := emitRustBlock m stepRefVars (ind + 8) stepBlk
      [initDecl,
       s!"{pad}for {loopPat} in {emitRustExpr.emitRustRef m refVars ind xs} " ++ "{",
       s!"{inner}{accBinder} = " ++ "{"] ++
        stepLines ++
        [s!"{inner}" ++ "};",
         s!"{pad}" ++ "}",
         s!"{pad}let {name} = {accBinder};"]
    | .letRemoveFirst name _ remVar elemTy xs binder predBinds pred =>
      let pad := indentStr ind
      let inner := indentStr (ind + 4)
      let inner2 := indentStr (ind + 8)
      let xStr := emitRustExpr m refVars ind false xs 90
      let xRef := emitRustExpr.emitRustRef m refVars ind xs
      let loopPat := if elemTy.isCopyRust then s!"&{binder}" else binder
      let loopRefVars := if !elemTy.isCopyRust then binder :: refVars else refVars
      let pushVal := if elemTy.isCopyRust then binder else s!"{binder}.clone()"
      [s!"{pad}let mut {name}: Vec<{rustTy elemTy}> = Vec::with_capacity({xStr}.len());",
       s!"{pad}let mut {remVar} = false;",
       s!"{pad}for {loopPat} in {xRef} " ++ "{"] ++
        (predBinds.flatMap (emitRustBind m loopRefVars (ind + 4))) ++
        [s!"{inner}if !{remVar} && {emitRustExpr m loopRefVars (ind + 4) false pred 41} " ++ "{",
         s!"{inner2}{remVar} = true;",
         s!"{inner2}continue;",
         s!"{inner}" ++ "}",
         s!"{inner}{name}.push({pushVal});",
         s!"{pad}" ++ "}"]
    | .letLoop name _ kind elemTy xs binder bodyBinds bodyExpr =>
      let pad := indentStr ind
      let inner := indentStr (ind + 4)
      let inner2 := indentStr (ind + 8)
      let xStr := emitRustExpr m refVars ind false xs 90
      let xRef := emitRustExpr.emitRustRef m refVars ind xs
      let loopPat := if elemTy.isCopyRust then s!"&{binder}" else binder
      let loopRefVars := if !elemTy.isCopyRust then binder :: refVars else refVars
      let pushBinder := if elemTy.isCopyRust then binder else s!"{binder}.clone()"
      let bLines := bodyBinds.flatMap (emitRustBind m loopRefVars (ind + 4))
      match kind with
      | .map outElemTy =>
        let eStr := emitRustExpr m loopRefVars (ind + 4) true bodyExpr 0
        [s!"{pad}let mut {name}: Vec<{rustTy outElemTy}> = Vec::with_capacity({xStr}.len());",
         s!"{pad}for {loopPat} in {xRef} " ++ "{"] ++
          bLines ++
          [s!"{inner}{name}.push({eStr});",
           s!"{pad}" ++ "}"]
      | .filter =>
        let eStr := emitRustExpr m loopRefVars (ind + 4) false bodyExpr 0
        [s!"{pad}let mut {name}: Vec<{rustTy elemTy}> = Vec::new();",
         s!"{pad}for {loopPat} in {xRef} " ++ "{"] ++
          bLines ++
          [s!"{inner}if {eStr} " ++ "{",
           s!"{inner2}{name}.push({pushBinder});",
           s!"{inner}" ++ "}",
           s!"{pad}" ++ "}"]
      | .any =>
        let eStr := emitRustExpr m loopRefVars (ind + 4) false bodyExpr 0
        [s!"{pad}let mut {name} = false;",
         s!"{pad}for {loopPat} in {xRef} " ++ "{"] ++
          bLines ++
          [s!"{inner}if {eStr} " ++ "{",
           s!"{inner2}{name} = true;",
           s!"{inner2}break;",
           s!"{inner}" ++ "}",
           s!"{pad}" ++ "}"]
      | .all =>
        let eStr := emitRustExpr m loopRefVars (ind + 4) false bodyExpr 80
        [s!"{pad}let mut {name} = true;",
         s!"{pad}for {loopPat} in {xRef} " ++ "{"] ++
          bLines ++
          [s!"{inner}if !{eStr} " ++ "{",
           s!"{inner2}{name} = false;",
           s!"{inner2}break;",
           s!"{inner}" ++ "}",
           s!"{pad}" ++ "}"]
      | .find =>
        let eStr := emitRustExpr m loopRefVars (ind + 4) false bodyExpr 0
        [s!"{pad}let mut {name}: Option<{rustTy elemTy}> = None;",
         s!"{pad}for {loopPat} in {xRef} " ++ "{"] ++
          bLines ++
          [s!"{inner}if {eStr} " ++ "{",
           s!"{inner2}{name} = Some({pushBinder});",
           s!"{inner2}break;",
           s!"{inner}" ++ "}",
           s!"{pad}" ++ "}"]

  /-- Emit `} else if ...` chain (collapsing `else { if ... }` for `clippy::collapsible_else_if`). -/
  private partial def emitRustElseChain (m : KModule) (refVars : List String) (ind : Nat)
      (blk : KBlock) (semi : Bool) : List String :=
    let pad := indentStr ind
    let close := if semi then "};" else "}"
    match blk with
    | .mk [] (.ifTail cond thenBlk elseBlk) =>
      let (c, tB, eB) := normalizeRustIf cond thenBlk elseBlk
      [s!"{pad}" ++ "} else if " ++ s!"{emitRustExpr m refVars ind false c 0} " ++ "{"] ++
        emitRustBlock m refVars (ind + 4) tB ++
        emitRustElseChain m refVars ind eB semi
    | .mk [] (.matchOptionTail scrut innerTy binder binderUsed noneBlk someBlk) =>
      let sStr := emitRustExpr m refVars ind false scrut 90
      let header :=
        if !binderUsed then s!"{pad}" ++ "} else if " ++ s!"{sStr}.is_some() " ++ "{"
        else if innerTy.isCopyRust then s!"{pad}" ++ "} else if let Some(" ++ s!"{binder}) = {sStr} " ++ "{"
        else s!"{pad}" ++ "} else if let Some(" ++ s!"{binder}) = {sStr}.as_ref() " ++ "{"
      let someRefVars := if binderUsed && !innerTy.isCopyRust then binder :: refVars else refVars
      [header] ++
        emitRustBlock m someRefVars (ind + 4) someBlk ++
        emitRustElseChain m refVars ind noneBlk semi
    | _ =>
      [s!"{pad}" ++ "} else {"] ++
        emitRustBlock m refVars (ind + 4) blk ++
        [s!"{pad}{close}"]

  private partial def emitRustTail (m : KModule) (refVars : List String) (ind : Nat) : KTail → List String
    | .expr e => [s!"{indentStr ind}{emitRustExpr m refVars ind true e 0}"]
    | .ifTail cond thenBlk elseBlk =>
      let pad := indentStr ind
      let (c, tB, eB) := normalizeRustIf cond thenBlk elseBlk
      [s!"{pad}if {emitRustExpr m refVars ind false c 0} " ++ "{"] ++
        emitRustBlock m refVars (ind + 4) tB ++
        emitRustElseChain m refVars ind eB false
    | .matchOptionTail scrut innerTy binder binderUsed noneBlk someBlk =>
      let pad := indentStr ind
      let sStr := emitRustExpr m refVars ind false scrut 90
      let header :=
        if !binderUsed then s!"{pad}if {sStr}.is_some() " ++ "{"
        else if innerTy.isCopyRust then s!"{pad}if let Some({binder}) = {sStr} " ++ "{"
        else s!"{pad}if let Some({binder}) = {sStr}.as_ref() " ++ "{"
      let someRefVars := if binderUsed && !innerTy.isCopyRust then binder :: refVars else refVars
      [header] ++
        emitRustBlock m someRefVars (ind + 4) someBlk ++
        emitRustElseChain m refVars ind noneBlk false
    | .matchEnumTail ename scrut arms =>
      let pad := indentStr ind
      let armPad := indentStr (ind + 4)
      let rendered := arms.map fun (v, blk) =>
        match blk with
        | .mk [] (.expr e) => (v, true, emitRustExpr m refVars (ind + 4) true e 0)
        | _ => (v, false, String.intercalate "\n" (emitRustBlock m refVars (ind + 8) blk))
      let grouped := groupRustArms ename rendered
      let armLines := grouped.map fun (pat, isSingle, body) =>
        if isSingle then s!"{armPad}{pat} => {body},"
        else s!"{armPad}{pat} => " ++ "{\n" ++ body ++ s!"\n{armPad}" ++ "}"
      [s!"{pad}match {emitRustExpr m refVars ind false scrut 0} " ++ "{"] ++
        armLines ++
        [s!"{pad}" ++ "}"]

  private partial def emitRustBlock (m : KModule) (refVars : List String) (ind : Nat) : KBlock → List String
    | .mk binds tail =>
      match binds.reverse, tail with
      | (.letFold name accTy elemTy xs init accBinder itemBinder stepBlk) :: restRev, .expr (.var retName _) =>
        if name == retName then
          let pad := indentStr ind
          let inner := indentStr (ind + 4)
          let needsAnn :=
            match init with
            | .none _ | .listEmpty _ => true
            | _ => false
          let initDecl :=
            if needsAnn then s!"{pad}let mut {accBinder}: {rustTy accTy} = {emitRustExpr m refVars ind true init 0};"
            else s!"{pad}let mut {accBinder} = {emitRustExpr m refVars ind true init 0};"
          let loopPat := if elemTy.isCopyRust then s!"&{itemBinder}" else itemBinder
          let stepRefVars := if !elemTy.isCopyRust then itemBinder :: refVars else refVars
          let stepLines := emitRustBlock m stepRefVars (ind + 8) stepBlk
          (restRev.reverse.flatMap (emitRustBind m refVars ind)) ++
            [initDecl,
             s!"{pad}for {loopPat} in {emitRustExpr.emitRustRef m refVars ind xs} " ++ "{",
             s!"{inner}{accBinder} = " ++ "{"] ++
            stepLines ++
            [s!"{inner}" ++ "};",
             s!"{pad}" ++ "}",
             s!"{pad}{accBinder}"]
        else
          (binds.flatMap (emitRustBind m refVars ind)) ++ emitRustTail m refVars ind tail
      | _, _ =>
        (binds.flatMap (emitRustBind m refVars ind)) ++ emitRustTail m refVars ind tail
end

private def emitRustEnum (e : KEnumDecl) : String :=
  let vs := e.variants.map fun v => s!"    {v},"
  s!"/// {e.doc}\n#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]\npub enum {e.name} " ++
    "{\n" ++ String.intercalate "\n" vs ++ "\n}"

private def emitRustStruct (s : KStructDecl) : String :=
  let vis := if s.isPublic then "pub " else ""
  let derives :=
    if s.isPublic then "#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]"
    else "#[derive(Debug, Clone, PartialEq, Eq)]"
  let fs := s.fields.map fun fd => s!"    /// {fd.doc}\n    {vis}{fd.name}: {rustTy fd.ty},"
  s!"/// {s.doc}\n{derives}\n{vis}struct {s.name} " ++
    "{\n" ++ String.intercalate "\n" fs ++ "\n}"

private def emitRustFn (m : KModule) (fn : KFnDecl) : String :=
  let vis := if fn.isPublic then "pub " else ""
  let mustUse := if fn.isPublic then "#[must_use]\n" else ""
  let sig := s!"{vis}fn {fn.name}({fn.paramName}: &{fn.paramStruct}) -> {rustTy fn.retTy} " ++ "{"
  let bodyLines := emitRustBlock m [fn.paramName] 4 (lowerFunction m fn)
  s!"/// {fn.doc}\n{mustUse}{sig}\n" ++ String.intercalate "\n" bodyLines ++ "\n}"

/-- Emit a complete, `clippy::pedantic`-clean Rust module for `m`. -/
def emitRust (m : KModule) : String := Id.run do
  let usesAdd := m.fns.any fun f => exprUsesOp "add" f.body
  let usesSub := m.fns.any fun f => exprUsesOp "sub" f.body
  let usesMul := m.fns.any fun f => exprUsesOp "mul" f.body
  let usesNeg := m.fns.any fun f => exprUsesOp "neg" f.body
  let usesLen := m.fns.any fun f => exprUsesOp "len" f.body
  let usesClamp := usesAdd || usesSub || usesNeg
  let usesBounds := usesClamp || usesMul || usesLen

  let header :=
    s!"//! {m.doc}\n" ++
    "//!\n" ++
    s!"//! Generated by `te-oracle` from Lean 4 `KernelIR` (`{m.name}`) — DO NOT EDIT.\n\n" ++
    "use serde::{Deserialize, Serialize};"

  let mut sections : List String := [header]

  if usesBounds then
    let mut consts : List String := [
      "// IEEE-754 safe integer bounds (-(2^53 - 1) .. 2^53 - 1) shared across\n" ++
      "// Lean, TypeScript, Rust, and Python so arithmetic saturates identically.\n" ++
      "const MAX_INT53: i64 = 9_007_199_254_740_991;"
    ]
    if usesClamp || usesMul then
      consts := consts ++ ["const MIN_INT53: i64 = -9_007_199_254_740_991;"]
    sections := sections ++ [String.intercalate "\n" consts]
    if usesClamp then
      sections := sections ++ [
        "/// Clamp an integer into IEEE-754 safe `Int53` bounds.\n" ++
        "const fn clamp_int53(n: i64) -> i64 {\n" ++
        "    if n > MAX_INT53 {\n" ++
        "        MAX_INT53\n" ++
        "    } else if n < MIN_INT53 {\n" ++
        "        MIN_INT53\n" ++
        "    } else {\n" ++
        "        n\n" ++
        "    }\n" ++
        "}"
      ]
    if usesAdd then
      sections := sections ++ [
        "/// Saturating `Int53` addition matching Lean `KernelIR` semantics.\n" ++
        "const fn sat_add(a: i64, b: i64) -> i64 {\n    clamp_int53(a.saturating_add(b))\n}"
      ]
    if usesSub then
      sections := sections ++ [
        "/// Saturating `Int53` subtraction matching Lean `KernelIR` semantics.\n" ++
        "const fn sat_sub(a: i64, b: i64) -> i64 {\n    clamp_int53(a.saturating_sub(b))\n}"
      ]
    if usesMul then
      sections := sections ++ [
        "/// Exact saturating `Int53` multiplication (widened via `i128` to avoid overflow before clamping).\n" ++
        "fn sat_mul(a: i64, b: i64) -> i64 {\n" ++
        "    let prod = i128::from(a) * i128::from(b);\n" ++
        "    let clamped = prod.clamp(i128::from(MIN_INT53), i128::from(MAX_INT53));\n" ++
        "    i64::try_from(clamped).unwrap_or(0)\n" ++
        "}"
      ]
    if usesNeg then
      sections := sections ++ [
        "/// Saturating `Int53` negation matching Lean `KernelIR` semantics.\n" ++
        "const fn sat_neg(a: i64) -> i64 {\n    clamp_int53(a.saturating_neg())\n}"
      ]

  if !m.consts.isEmpty then
    let cLines := m.consts.map fun c =>
      s!"/// {c.doc}\npub const {c.name}: {rustTy c.ty} = {rustConstVal c.val};"
    sections := sections ++ cLines

  sections := sections ++ (m.enums.map emitRustEnum)
  sections := sections ++ (m.structs.map emitRustStruct)
  sections := sections ++ (m.fns.map (emitRustFn m))

  String.intercalate "\n\n" sections ++ "\n"

end TypedEndpoints.KernelIR
