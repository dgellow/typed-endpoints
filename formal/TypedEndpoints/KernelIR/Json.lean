import Lean.Data.Json
import TypedEndpoints.KernelIR.Eval

/-! # KernelIR.Json — Type-Directed Canonical JSON Codec for 4-Way DRT

Decodes and encodes `KVal` using the exact canonical JSON schema shared identically
by Lean (`te-oracle eval-kernel`), TypeScript (`JSON.stringify`), Rust (`serde_json`),
and Python (`dataclasses` / `pydantic.TypeAdapter`):
- `KStruct` → JSON object with canonical `snake_case` field keys
- `KEnum` → JSON string equal to the `PascalCase` variant name
- `Option<T>` → JSON `null` or inner value (isomorphic because `Option<Option<T>>` is banned)
- `List<T>` → JSON array
- `Int` → exact integer JSON number within `[minInt53, maxInt53]`
-/

open Lean (Json)

namespace TypedEndpoints.KernelIR

/-- Encode any `KVal` into canonical JSON. -/
partial def encodeKVal : KVal → Json
  | .bool b => Json.bool b
  | .int n => Json.num n
  | .str s => Json.str s
  | .enumVal _ v => Json.str v
  | .none => Json.null
  | .some v => encodeKVal v
  | .listVal xs => Json.arr (xs.map encodeKVal).toArray
  | .structVal _ fields =>
    Json.mkObj (fields.map fun (k, v) => (k, encodeKVal v))

/-- Decode `Lean.Json` into a typed `KVal` according to `(m : KModule)` and `ty : KTy`. -/
partial def decodeKVal (m : KModule) : KTy → Json → Except String KVal
  | .bool, .bool b => .ok (.bool b)
  | .bool, other => .error s!"expected bool, got {other.compress}"
  | .int, .num n =>
    if n.exponent != 0 then .error s!"expected integer, got decimal {n}"
    else if n.mantissa < minInt53 || n.mantissa > maxInt53 then
      .error s!"integer {n.mantissa} outside Int53 bounds"
    else .ok (.int n.mantissa)
  | .int, other => .error s!"expected int, got {other.compress}"
  | .string, .str s => .ok (.str s)
  | .string, other => .error s!"expected string, got {other.compress}"
  | .enum ename, .str v =>
    match m.findEnum ename with
    | none => .error s!"unknown enum '{ename}'"
    | some ed =>
      if ed.variants.contains v then .ok (.enumVal ename v)
      else .error s!"invalid variant '{v}' for enum '{ename}'"
  | .enum ename, other => .error s!"expected enum '{ename}' string, got {other.compress}"
  | .option _, .null => .ok .none
  | .option inner, j => do
    let v ← decodeKVal m inner j
    pure (.some v)
  | .list elem, .arr xs => do
    let mut out : List KVal := []
    for item in xs.toList do
      let v ← decodeKVal m elem item
      out := out ++ [v]
    pure (.listVal out)
  | .list _, other => .error s!"expected array, got {other.compress}"
  | .struct sname, j@(.obj _) => do
    let sd ← match m.findStruct sname with
      | some s => .ok s
      | none => .error s!"unknown struct '{sname}'"
    let mut out : List (String × KVal) := []
    for fd in sd.fields do
      match j.getObjVal? fd.name with
      | .ok fv =>
        let decoded ← decodeKVal m fd.ty fv
        out := out ++ [(fd.name, decoded)]
      | .error _ =>
        throw s!"struct '{sname}' missing required JSON field '{fd.name}'"
    pure (.structVal sname out)
  | .struct sname, other => .error s!"expected object for struct '{sname}', got {other.compress}"

end TypedEndpoints.KernelIR
