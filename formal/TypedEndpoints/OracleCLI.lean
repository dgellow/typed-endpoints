import Lean.Data.Json
import Std.Data.HashSet
import TypedEndpoints.WireCore.Ty
import TypedEndpoints.WireCore.Canonizer
import TypedEndpoints.WireCore.QueryEvolution
import TypedEndpoints.ContractCore.Trust
import TypedEndpoints.ContractCore.ResourceLens
import TypedEndpoints.ContractCore.Protocol
import TypedEndpoints.KernelIR.Check
import TypedEndpoints.KernelIR.Eval
import TypedEndpoints.KernelIR.Json
import TypedEndpoints.KernelIR.EmitTS
import TypedEndpoints.KernelIR.EmitRust
import TypedEndpoints.KernelIR.EmitPython
import TypedEndpoints.Kernels.BasisKernelIR
import TypedEndpoints.Kernels.DuplexKernelIR

/-! # `te-oracle` — Native Compiled Reference Oracle & Verified Kernel Compiler CLI

Executable Lean 4 binary (`lake exe te-oracle`) bridging our verified `WireCore`,
`ContractCore`, and `KernelIR` modules directly to real `typed-endpoints`
artifacts and multi-language runtime kernels:

- `te-oracle --self-test`: executes runtime checks for every verified core
  invariant (SCC layout ranking including unboxed Rust tuple cycles, `Int53`
  safety, 3-valued AOT parity via `compiledEval` including distinct `.dec`
  numbers, duplicate selection merging, `omit_if_default` rolling upgrades,
  `BasisKernel` evaluation, and a `KernelIR` compiler regression suite covering
  lambda-scoped lowering, precedence parenthesization, `Option<String>`/`&T`
  emission, nested helper detection, and canonical struct field-order rejection).
- `te-oracle audit-duplex [--json] <contract.json | ->`: parses a real
  `generateDuplexContract()` JSON artifact into `WireCore.TypeGraph` and audits:
  1. Contract envelope validity (`kind == "duplex_websocket"`, `version == 1`),
  2. Unboxed value-type cycle safety (including inline Rust tuples `(T1, T2)`)
     via proved-sound `computeLayoutRank` + `checkRankCert`,
  3. Recursive cross-host `Int53` integer width safety across ALL `definitions`
     and ALL frame fields (nested records, arrays, tuples, maps, unions;
     checking `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`),
  4. Rolling-upgrade `onOlderPeer` soundness (catching both raw `omit`
     silent-drift hazards and misconfigured `omit_if_default` rules),
  5. Two-sided golden frame verification against proved-sound `compiledEval`
     (every `goldenValid` frame must be accepted; every WireCore-enforced
     `goldenInvalid` frame must be rejected).
- `te-oracle audit-contract [--json] <contract.json | ->`: parses a real
  `generateContract()` HTTP Contract JSON artifact (draft-2020-12 JSON Schema)
  into per-operation `WireCore.TypeGraph`s and audits:
  1. Contract envelope validity (`version == 1`, `operations` array, unique
     `operationId` and `(method, path)` entries, valid `pathParams`),
  2. Unboxed value-type cycle safety across `$defs` and root schemas (including
     JSON Schema `prefixItems` inline Rust tuples and `allOf` intersections) via
     proved-sound `computeLayoutRank` + `checkRankCert`,
  3. Unresolved `#/$defs/...` JSON Pointer references,
  4. Recursive cross-host `Int53` / Rust `u64` integer width safety across every
     operation schema part (`params`, `query`, `requestHeaders`, `body`,
     `response`, `successes`, `headers`, `errors`, `events`, and nested `$defs`).
- `te-oracle gen-kernel <basis|duplex|compiler-regression> [--ts <path>] [--rust <path>] [--python <path>] [--check]`:
  validates a `KernelIR` module (`checkModule`) and emits (or byte-for-byte
  drift-checks) zero-dependency TypeScript, Rust, and Python kernels.
- `te-oracle eval-kernel <basis|duplex|compiler-regression>`: NDJSON stdin/stdout reference evaluator for
  cross-language differential testing (`Lean ↔ TS ↔ Rust ↔ Python`).
-/

open Lean (Json)
open TypedEndpoints.WireCore
open TypedEndpoints.ContractCore
open TypedEndpoints.KernelIR
open TypedEndpoints.Kernels.BasisKernelIR

namespace TypedEndpoints.OracleCLI

local instance : Inhabited WireVal := ⟨.null⟩
local instance : Inhabited Ty := ⟨.any⟩

/-- Fast-path recursion depth budget before handing off to `refEval`. -/
def defaultFastBudget : Nat := 16

/-- Reference evaluator recursion depth ceiling (`defaultFastBudget ≤ defaultEvalFuel`). -/
def defaultEvalFuel : Nat := 64

/-- Exact integer value of a `Lean.JsonNumber` when `10^exponent ∣ mantissa`
    (handles JSON Schema 2020-12 §4.2.1 integers written with zero fraction like `0.0`). -/
def jsonNumExactInt? (n : Lean.JsonNumber) : Option Int :=
  if n.exponent == 0 then
    some n.mantissa
  else
    let d : Int := (10 : Int) ^ n.exponent
    if n.mantissa % d == 0 then some (n.mantissa / d) else none

/-- Exact floor `⌊n⌋` of a `Lean.JsonNumber` using Euclidean division. -/
def jsonNumFloor (n : Lean.JsonNumber) : Int :=
  if n.exponent == 0 then
    n.mantissa
  else
    let d : Int := (10 : Int) ^ n.exponent
    Int.ediv n.mantissa d

/-- Exact ceiling `⌈n⌉` of a `Lean.JsonNumber` using Euclidean division. -/
def jsonNumCeil (n : Lean.JsonNumber) : Int :=
  if n.exponent == 0 then
    n.mantissa
  else
    let d : Int := (10 : Int) ^ n.exponent
    let q := Int.ediv n.mantissa d
    if Int.emod n.mantissa d == 0 then q else q + 1

/-- Compute exact combined effective integer `[min, max]` bounds from any
    combination of inclusive (`minimum`/`maximum`) and exclusive
    (`exclusiveMinimum`/`exclusiveMaximum`) JSON numbers, including zero-fraction
    (`0.0`) and fractional bounds (`exclusiveMinimum: -0.5` → `0`). -/
def effectiveIntBounds (j : Json) : Option Int × Option Int :=
  let lo1 : Option Int :=
    match j.getObjVal? "minimum" with
    | .ok (.num n) => some (jsonNumCeil n)
    | _ => none
  let lo2 : Option Int :=
    match j.getObjVal? "exclusiveMinimum" with
    | .ok (.num n) => some (jsonNumFloor n + 1)
    | _ => none
  let hi1 : Option Int :=
    match j.getObjVal? "maximum" with
    | .ok (.num n) => some (jsonNumFloor n)
    | _ => none
  let hi2 : Option Int :=
    match j.getObjVal? "exclusiveMaximum" with
    | .ok (.num n) => some (jsonNumCeil n - 1)
    | _ => none
  let effMin := match lo1, lo2 with
    | some a, some b => some (max a b)
    | some a, none => some a
    | none, some b => some b
    | none, none => none
  let effMax := match hi1, hi2 with
    | some a, some b => some (min a b)
    | some a, none => some a
    | none, some b => some b
    | none, none => none
  (effMin, effMax)

/-- Convert `Lean.Json` into `WireCore.WireVal`, preserving non-integer JSON
    numbers as `.dec` and normalizing exact zero-fraction integers (`1.0` → `.int 1`). -/
partial def jsonToWireVal (j : Json) : WireVal :=
  match j with
  | .null => .null
  | .bool b => .bool b
  | .num n =>
    match jsonNumExactInt? n with
    | some iv => .int iv
    | none => .dec n.mantissa n.exponent
  | .str s => .str s
  | .arr xs => .arr (xs.toList.map jsonToWireVal)
  | .obj kvs =>
    .obj (kvs.toList.map fun (k, v) => (k, jsonToWireVal v))

/-- Extract optional string field from a JSON object. -/
def getStr? (j : Json) (k : String) : Option String :=
  match j.getObjVal? k with
  | .ok (.str s) => some s
  | _ => none

def getBool? (j : Json) (k : String) : Option Bool :=
  match j.getObjVal? k with
  | .ok (.bool b) => some b
  | _ => none

def getInt? (j : Json) (k : String) : Option Int :=
  match j.getObjVal? k with
  | .ok (.num n) => jsonNumExactInt? n
  | _ => none

def getNat? (j : Json) (k : String) : Option Nat :=
  match getInt? j k with
  | some n => if n ≥ 0 then some n.toNat else none
  | none => none

/-- Unwrap nullability encoded in `TypeGraph` `TypeNode`s (`{ kind: "null" }` or
    `{ kind: "union", variants: [..., { kind: "null" }] }`), returning `(isNullable, innerJson)`
    so `FieldNode`s from `contract.definitions` preserve exact `Presence.null` semantics. -/
def unwrapNullableTypeNode (j : Json) : Bool × Json :=
  match getStr? j "kind" with
  | some "null" => (true, j)
  | some "union" =>
    match j.getObjVal? "variants" with
    | .ok (.arr vs) =>
      let hasNull := vs.any fun v => getStr? v "kind" == some "null"
      if !hasNull then
        (false, j)
      else
        let nonNull := vs.filter fun v => getStr? v "kind" != some "null"
        match nonNull.toList with
        | [single] => (true, single)
        | [] => (true, j)
        | rest =>
          let rebuilt :=
            match j with
            | .obj m => Json.obj (m.insert "variants" (Json.arr rest.toArray))
            | other => other
          (true, rebuilt)
    | _ => (false, j)
  | _ => (false, j)

/-- Parse a `TypeNode` from `DuplexContract.definitions` / frame JSON into `WireCore.Ty`. -/
partial def parseTypeNode (j : Json) : Ty :=
  match getStr? j "kind" with
  | some "null" => .null
  | some "boolean" => .bool
  | some "string" =>
    .str (getNat? j "minLength") (getNat? j "maxLength")
  | some "integer" =>
    let (effMin, effMax) := effectiveIntBounds j
    let width :=
      match effMin, effMax with
      | some lo, some hi =>
        if minSafeInt53 ≤ lo && hi ≤ maxSafeInt53 then .int53 else .unsafeU64
      | some lo, none =>
        if lo ≥ 0 then .unsafeU64 else .int53
      | none, some hi =>
        if hi ≤ maxSafeInt53 then .int53 else .unsafeU64
      | none, none => .int53
    .int width effMin effMax
  | some "number" => .number
  | some "literal" =>
    match j.getObjVal? "values" with
    | .ok (.arr #[.str s]) => .litStr s
    | .ok (.arr vals) =>
      let strVals := vals.toList.filterMap fun v =>
        match v with
        | .str s => some s
        | _ => none
      if strVals.length == vals.size && !strVals.isEmpty then
        .union none (strVals.zipIdx.map fun (s, idx) => (s!"lit{idx}", .litStr s))
      else
        .any
    | _ => .any
  | some "array" =>
    match j.getObjVal? "items" with
    | .ok itemJ => .array (parseTypeNode itemJ)
    | _ => .array .any
  | some "tuple" =>
    match j.getObjVal? "items" with
    | .ok (.arr items) => .tuple (items.toList.map parseTypeNode)
    | _ => .tuple []
  | some "map" | some "record" =>
    match j.getObjVal? "values" with
    | .ok valJ => .map (parseTypeNode valJ)
    | _ =>
      match j.getObjVal? "value" with
      | .ok valJ => .map (parseTypeNode valJ)
      | _ => .map .any
  | some "ref" =>
    match getStr? j "name" with
    | some name => .ref name
    | none => .any
  | some "union" =>
    let tag := getStr? j "discriminator" <|> getStr? j "tag"
    let variants :=
      match j.getObjVal? "variants" with
      | .ok (.arr vs) =>
        vs.toList.zipIdx.map fun (vj, idx) => (s!"v{idx}", parseTypeNode vj)
      | _ => []
    .union tag variants
  | some "object" =>
    let closed := (getBool? j "closed").getD false
    let fields :=
      match j.getObjVal? "fields" with
      | .ok (.arr fs) =>
        fs.toList.filterMap fun fj =>
          match getStr? fj "name", fj.getObjVal? "type" with
          | some fname, .ok tyJ =>
            let req := (getBool? fj "required").getD true
            let (tyNullable, innerTyJ) := unwrapNullableTypeNode tyJ
            let nullable := tyNullable || (getBool? fj "nullable").getD false
            let defVal :=
              match fj.getObjVal? "default" with
              | .ok dj =>
                match dj.getObjVal? "value" with
                | .ok vj => some (jsonToWireVal vj)
                | _ => none
              | _ => none
            some (mkField fname (parseTypeNode innerTyJ)
              (requiredOnWire := req) (nullable := nullable) (defaultVal := defVal))
          | _, _ => none
      | _ => []
    .record fields closed
  | _ => .any

/-- Parse a `Definition` entry from `DuplexContract.definitions` JSON. -/
def parseDefinition (j : Json) : Option (String × Ty) :=
  match getStr? j "kind", getStr? j "name" with
  | some "object", some name =>
    some (name, parseTypeNode j)
  | some "alias", some name =>
    match getStr? j "target" with
    | some target => some (name, .ref target)
    | none => none
  | some "named", some name =>
    match j.getObjVal? "type" with
    | .ok tyJ => some (name, parseTypeNode tyJ)
    | _ => none
  | _, _ => none

structure AuditFinding where
  severity : String -- "error" | "warn"
  category : String
  location : String
  message : String
  deriving Repr

def findingToJson (f : AuditFinding) : Json :=
  Json.mkObj [
    ("severity", Json.str f.severity),
    ("category", Json.str f.category),
    ("location", Json.str f.location),
    ("message", Json.str f.message)
  ]

def reportToJson (findings : List AuditFinding) : Json :=
  let errorCount := (findings.filter fun f => f.severity == "error").length
  let warningCount := (findings.filter fun f => f.severity == "warn").length
  Json.mkObj [
    ("ok", Json.bool (errorCount == 0)),
    ("errorCount", Json.num errorCount),
    ("warningCount", Json.num warningCount),
    ("findings", Json.arr (findings.map findingToJson).toArray)
  ]

/-- Determine whether an auto-generated `goldenInvalid` example exercises a
    constraint enforced directly by `WireCore.compiledEval` (structural typing,
    strict closed objects, presence/nullability, string length bounds, integer
    bounds/types, and string literals/enums). -/
def isWireCoreInvalidCase (intFieldNames : List String) (name : String) : Bool :=
  if name == "unknown_extra_field" then true
  else if name.startsWith "missing_" then true
  else if name.startsWith "null_" then true
  else if name.startsWith "wrong_type_" then true
  else if name.startsWith "empty_" then true
  else if name.startsWith "non_integer_" then true
  else if name.startsWith "invalid_enum_" then true
  else if name.startsWith "below_min_" then
    let fieldName := (name.drop 10).toString
    intFieldNames.contains fieldName
  else false

/-- Audit effective integer bounds `(effMin, effMax)` for cross-host IEEE-754 `Int53`
    fidelity (`[-(2^53-1), 2^53-1]`). Flags explicit bounds outside safe Int53 range,
    unbounded non-negative integers (`int53_unbounded_u64`), and unbounded signed
    integers (`int53_unbounded_i64`). -/
private def auditInt53Bounds (loc : String) (effMin effMax : Option Int) : List AuditFinding := Id.run do
  let mut out : List AuditFinding := []
  if let some lo := effMin then
    if lo < minSafeInt53 then
      out := out ++ [{
        severity := "warn"
        category := "int53_below_min"
        location := loc
        message := s!"Integer lower bound {lo} is below IEEE-754 MIN_SAFE_INTEGER ({minSafeInt53})"
      }]
  if let some hi := effMax then
    if hi > maxSafeInt53 then
      out := out ++ [{
        severity := "warn"
        category := "int53_exceeds_max"
        location := loc
        message := s!"Integer upper bound {hi} exceeds IEEE-754 MAX_SAFE_INTEGER ({maxSafeInt53})"
      }]
  match effMin, effMax with
  | some _, some _ => pure ()
  | some lo, none =>
    if lo ≥ 0 then
      out := out ++ [{
        severity := "warn"
        category := "int53_unbounded_u64"
        location := loc
        message := s!"Non-negative integer has effective minimum={lo} and no upper bound <= 2^53-1; Rust maps to u64 while JS JSON corrupts values > 9007199254740991"
      }]
    else
      out := out ++ [{
        severity := "warn"
        category := "int53_unbounded_i64"
        location := loc
        message := s!"Signed integer has effective minimum={lo} and no upper bound <= 2^53-1; Rust i64 / Python int can exceed JS MAX_SAFE_INTEGER (9007199254740991)"
      }]
  | none, some hi =>
    out := out ++ [{
      severity := "warn"
      category := "int53_unbounded_i64"
      location := loc
      message := s!"Signed integer has effective maximum={hi} and no lower bound >= -(2^53-1); Rust i64 / Python int can exceed JS MIN_SAFE_INTEGER (-9007199254740991)"
    }]
  | none, none =>
    out := out ++ [{
      severity := "warn"
      category := "int53_unbounded_i64"
      location := loc
      message := "Unbounded integer has no min/max bounds within [-(2^53-1), 2^53-1]; Rust i64 / Python int can lose precision across JS JSON"
    }]
  return out

/-- Least-fixed-point finite-value inhabitance check for a `WireCore.TypeGraph`. -/
private partial def tyInhabited (ok : Std.HashSet String) : Ty → Bool
  | .any | .null | .bool | .int _ _ _ | .number | .str _ _ | .litStr _
  | .array _ | .map _ => true
  | .ref id | .boxedRef id => ok.contains id
  | .tuple elems => elems.all (tyInhabited ok)
  | .record fields _ =>
    fields.all fun (_, t, m) => !m.requiredOnWire || m.nullable || tyInhabited ok t
  | .union _ variants =>
    variants.isEmpty || variants.any fun (_, t) => tyInhabited ok t

private def inhabitedNodes (g : TypeGraph) : Std.HashSet String := Id.run do
  let mut ok : Std.HashSet String := Std.HashSet.emptyWithCapacity g.defs.length
  for _ in List.range (g.defs.length + 1) do
    let mut changed := false
    for (id, ty) in g.defs do
      if !ok.contains id && tyInhabited ok ty then
        ok := ok.insert id
        changed := true
    if !changed then break
  return ok

/-- Audit a `WireCore.TypeGraph` for layout and finite-value inhabitance:
    - Heap-indirected or acyclic graphs: certified `WellFoundedLayout` (0 findings).
    - Uninhabited direct cycles (no finite JSON value can satisfy the schema):
      hard error (`uninhabited_cycle`).
    - Inhabited direct cycles (e.g. `Link { next?: Link }`, `Expr = Lit | Add`):
      certifies `WellFoundedLayout` after `Ty.boxRefsIn` and emits advisory warning
      (`boxed_indirection_required`) so value-type targets know to insert `Box<T>`. -/
private def auditGraphLayout (loc : String) (graph : TypeGraph) : List AuditFinding :=
  match computeLayoutRank graph with
  | some ranks =>
    let rankFn (id : String) : Nat :=
      match ranks.find? (fun p => p.1 == id) with
      | some (_, r) => r
      | none => 0
    if !checkRankCert graph rankFn then
      [{
        severity := "error"
        category := "layout_rank_cert_failed"
        location := loc
        message := "Computed layout rank failed certified WellFoundedLayout check"
      }]
    else []
  | none =>
    let inhabited := inhabitedNodes graph
    let uninhabited := graph.defs.filter fun (id, _) => !inhabited.contains id
    if !uninhabited.isEmpty then
      [{
        severity := "error"
        category := "uninhabited_cycle"
        location := loc
        message := "Uninhabited direct-containment cycle detected; no finite JSON value satisfies this schema"
      }]
    else
      let boxedGraph : TypeGraph := {
        defs := graph.defs.map fun (id, t) => (id, t.boxRefsIn (fun _ => true))
      }
      if !checkRankCert boxedGraph (fun _ => 0) then
        [{
          severity := "error"
          category := "layout_rank_cert_failed"
          location := loc
          message := "Boxed indirection failed certified WellFoundedLayout check"
        }]
      else
        [{
          severity := "warn"
          category := "boxed_indirection_required"
          location := loc
          message := "Inhabited direct-containment cycle requires Box<T> indirection in value-type targets (certified well-founded once boxed)"
        }]

/-- Recursively audit every nested `TypeNode` for cross-host `Int53` hazards. -/
partial def auditInt53InTypeNode (loc : String) (j : Json) : List AuditFinding := Id.run do
  let mut out : List AuditFinding := []
  match getStr? j "kind" with
  | some "integer" =>
    let (effMin, effMax) := effectiveIntBounds j
    out := out ++ auditInt53Bounds loc effMin effMax
  | some "array" =>
    if let .ok itemJ := j.getObjVal? "items" then
      out := out ++ auditInt53InTypeNode s!"{loc}[]" itemJ
  | some "tuple" =>
    if let .ok (.arr items) := j.getObjVal? "items" then
      for (itemJ, idx) in items.toList.zipIdx do
        out := out ++ auditInt53InTypeNode s!"{loc}[{idx}]" itemJ
  | some "union" =>
    if let .ok (.arr vs) := j.getObjVal? "variants" then
      for (vj, idx) in vs.toList.zipIdx do
        out := out ++ auditInt53InTypeNode s!"{loc}|v{idx}" vj
  | some "object" =>
    if let .ok (.arr fs) := j.getObjVal? "fields" then
      for fj in fs.toList do
        let fname := (getStr? fj "name").getD "<unnamed>"
        if let .ok tyJ := fj.getObjVal? "type" then
          out := out ++ auditInt53InTypeNode s!"{loc}.{fname}" tyJ
  | some "map" | some "record" =>
    match j.getObjVal? "values" with
    | .ok valJ => out := out ++ auditInt53InTypeNode s!"{loc}.*" valJ
    | _ =>
      if let .ok valJ := j.getObjVal? "value" then
        out := out ++ auditInt53InTypeNode s!"{loc}.*" valJ
  | _ => pure ()
  return out

/-- Audit a `DuplexContract` JSON document against `WireCore` theorems. -/
def auditDuplexContract (doc : Json) : List AuditFinding := Id.run do
  -- 0. Fail closed on missing/invalid contract envelope
  let kindOk := getStr? doc "kind" == some "duplex_websocket"
  let verOk := getNat? doc "version" == some 1
  let defsOk := match doc.getObjVal? "definitions" with | .ok (.arr _) => true | _ => false
  let c2sOk := match doc.getObjVal? "clientToServer" with | .ok (.obj _) => true | _ => false
  let s2cOk := match doc.getObjVal? "serverToClient" with | .ok (.obj _) => true | _ => false
  if !kindOk || !verOk || !defsOk || !c2sOk || !s2cOk then
    return [{
      severity := "error"
      category := "invalid_contract_envelope"
      location := "contract"
      message := "Expected DuplexContract JSON with version=1, kind=\"duplex_websocket\", array definitions, and object clientToServer/serverToClient catalogs"
    }]

  let mut findings : List AuditFinding := []

  -- 1. Build TypeGraph and certify layout / finite-value inhabitance (including inline tuples)
  let rawDefs : List Json :=
    match doc.getObjVal? "definitions" with
    | .ok (.arr arr) => arr.toList
    | _ => []
  let defs : List (String × Ty) := rawDefs.filterMap parseDefinition
  let graph : TypeGraph := { defs }
  findings := findings ++ auditGraphLayout "definitions" graph

  -- 2. Recursively audit all definitions for Int53 / Rust u64 hazards
  for defJ in rawDefs do
    let dname := (getStr? defJ "name").getD "<def>"
    match getStr? defJ "kind" with
    | some "object" =>
      findings := findings ++ auditInt53InTypeNode s!"definitions.{dname}" defJ
    | some "named" =>
      if let .ok tyJ := defJ.getObjVal? "type" then
        findings := findings ++ auditInt53InTypeNode s!"definitions.{dname}" tyJ
    | _ => pure ()

  -- 3. Audit every frame in `clientToServer` and `serverToClient`
  let protoMinVersion :=
    match doc.getObjVal? "protocol" with
    | .ok pj => (getNat? pj "minVersion").getD 1
    | _ => 1

  for dirName in ["clientToServer", "serverToClient"] do
    match doc.getObjVal? dirName with
    | .ok (.obj frameMap) =>
      for (frameName, frameJ) in frameMap.toList do
        let fieldRulesObj :=
          match frameJ.getObjVal? "fieldRules" with
          | .ok o => some o
          | _ => none

        let mut intFieldNames : List String := []

        -- 3a. Audit per-field rolling-upgrade rules & nested Int53 safety
        match frameJ.getObjVal? "fields" with
        | .ok (.arr fieldsArr) =>
          for fj in fieldsArr.toList do
            let fname := (getStr? fj "name").getD "<unnamed>"
            let loc := s!"{dirName}.{frameName}.{fname}"
            let reqOnWire := (getBool? fj "requiredOnWire").getD true
            let hasDef := (getBool? fj "hasDefault").getD false
            let sinceV := (getNat? fj "sinceVersion").getD protoMinVersion
            let onOlder := getStr? fj "onOlderPeer"
            let hasExplicitDefault :=
              match fieldRulesObj with
              | some ro =>
                match ro.getObjVal? fname with
                | .ok ruleJ =>
                  match ruleJ.getObjVal? "defaultValue" with
                  | .ok _ => true
                  | _ => false
                | _ => false
              | none => false

            if let .ok tyJ := fj.getObjVal? "type" then
              if getStr? tyJ "kind" == some "integer" then
                intFieldNames := fname :: intFieldNames

            -- Rolling-upgrade `omit_if_default` safety
            if sinceV > protoMinVersion then
              if onOlder == some "omit" then
                if reqOnWire then
                  findings := findings ++ [{
                    severity := "error"
                    category := "unsafe_omit_required"
                    location := loc
                    message := s!"Field has sinceVersion={sinceV} > minVersion={protoMinVersion} with onOlderPeer=omit, yet requiredOnWire=true"
                  }]
                else
                  findings := findings ++ [{
                    severity := "warn"
                    category := "unsafe_omit_silent_drift"
                    location := loc
                    message := s!"Field has sinceVersion={sinceV} with onOlderPeer=omit; unconditionally stripping non-default values silently alters semantics on older peers (prefer omit_if_default)"
                  }]
              else if onOlder == some "omit_if_default" then
                if reqOnWire then
                  findings := findings ++ [{
                    severity := "error"
                    category := "unsafe_omit_if_default_required"
                    location := loc
                    message := s!"Field has sinceVersion={sinceV} with onOlderPeer=omit_if_default, yet requiredOnWire=true"
                  }]
                else if !hasDef && !hasExplicitDefault then
                  findings := findings ++ [{
                    severity := "error"
                    category := "omit_if_default_missing_default"
                    location := loc
                    message := s!"Field has sinceVersion={sinceV} with onOlderPeer=omit_if_default but neither schema default nor fieldRules.defaultValue is configured"
                  }]

            -- Recursive Int53 audit on the field's type (only if not already checked via definitions)
            if let .ok tyJ := fj.getObjVal? "type" then
              if getStr? tyJ "kind" != some "ref" then
                findings := findings ++ auditInt53InTypeNode loc tyJ
        | _ => pure ()

        -- 3b. Two-sided golden verification against proved-sound `compiledEval`
        if let .ok rootTyJ := frameJ.getObjVal? "rootType" then
          let rootTy := parseTypeNode rootTyJ
          if let .ok (.arr goldens) := frameJ.getObjVal? "goldenValid" then
            for (gj, idx) in goldens.toList.zipIdx do
              let wv := jsonToWireVal gj
              match compiledEval defaultFastBudget defaultEvalFuel graph rootTy wv with
              | .ok _ => pure ()
              | .error err =>
                findings := findings ++ [{
                  severity := "error"
                  category := "golden_valid_rejected"
                  location := s!"{dirName}.{frameName}.goldenValid[{idx}]"
                  message := s!"goldenValid frame rejected by verified WireCore.compiledEval: {reprStr err}"
                }]
          if let .ok (.arr invalidGoldens) := frameJ.getObjVal? "goldenInvalid" then
            for entryJ in invalidGoldens.toList do
              let exName := (getStr? entryJ "name").getD ""
              if isWireCoreInvalidCase intFieldNames exName then
                if let .ok frameValJ := entryJ.getObjVal? "frame" then
                  let wv := jsonToWireVal frameValJ
                  match compiledEval defaultFastBudget defaultEvalFuel graph rootTy wv with
                  | .error _ => pure ()
                  | .ok _ =>
                    findings := findings ++ [{
                      severity := "error"
                      category := "golden_invalid_accepted"
                      location := s!"{dirName}.{frameName}.goldenInvalid.{exName}"
                      message := s!"WireCore-enforced goldenInvalid frame \"{exName}\" was unexpectedly accepted by compiledEval"
                    }]
    | _ => pure ()

  return findings

/-! ### HTTP `Contract` (Draft-2020-12 JSON Schema) Auditing -/

/-- Unescape RFC 6901 JSON Pointer segment (`~1` -> `/`, `~0` -> `~`). -/
private def unescapeJsonPointerSegment (seg : String) : String :=
  (seg.replace "~1" "/").replace "~0" "~"

/-- Canonical node ID for the root schema inside a per-part `WireCore.TypeGraph`
    (disjoint from all `def:<name>` IDs so `$defs["#"]` can never collide with `#`). -/
private def rootSchemaNodeId : String := "<root>"

private def defSchemaNodeId (name : String) : String := s!"def:{name}"

/-- Parsed local JSON Schema `$ref` target. Rejects non-local URLs, empty refs,
    and multi-segment deep pointers (e.g. `#/$defs/User/properties/id`). -/
private inductive LocalSchemaRef where
  | root
  | defName (name : String)
  | invalid (raw : String)

private def parseLocalSchemaRef (refStr : String) : LocalSchemaRef :=
  if refStr == "#" then
    .root
  else if refStr.startsWith "#/$defs/" then
    let seg := (refStr.drop 8).toString
    if seg.isEmpty || seg.contains '/' then .invalid refStr
    else .defName (unescapeJsonPointerSegment seg)
  else if refStr.startsWith "#/definitions/" then
    let seg := (refStr.drop 14).toString
    if seg.isEmpty || seg.contains '/' then .invalid refStr
    else .defName (unescapeJsonPointerSegment seg)
  else
    .invalid refStr

/-- Return true when a JSON Schema `type` keyword matches `target` (either as a
    single string `"integer"` or inside a type array `["integer", "null"]`). -/
private def jsonSchemaHasType (j : Json) (target : String) : Bool :=
  match j.getObjVal? "type" with
  | .ok (.str s) => s == target
  | .ok (.arr ts) => ts.any fun t => match t with | .str s => s == target | _ => false
  | _ => false

/-- Parse a draft-2020-12 JSON Schema node into `WireCore.Ty` for certified
    `WellFoundedLayout` cycle checking.

    All direct unboxed containment keywords on the same schema object (`$ref`
    siblings, `oneOf`, `anyOf`, `allOf`, `prefixItems`, `properties`,
    `dependentSchemas`, `if`/`then`/`else`) are collected **additively** so
    combined 2020-12 schemas (e.g. `properties` + `oneOf`, or `$ref` +
    `properties`) never hide an unboxed value-type cycle. Heap-indirected
    containers (`items` arrays and `additionalProperties` maps) still wrap
    their child type in `.array` / `.map`. -/
partial def parseJsonSchemaToTy (j : Json) : Ty := Id.run do
  match j with
  | .bool _ => return .any
  | .obj _ => pure ()
  | _ => return .any

  let mut directParts : List Ty := []

  if let some refStr := getStr? j "$ref" then
    match parseLocalSchemaRef refStr with
    | .root => directParts := directParts ++ [.ref rootSchemaNodeId]
    | .defName name => directParts := directParts ++ [.ref (defSchemaNodeId name)]
    | .invalid _ => pure ()

  if let .ok (.arr vs) := j.getObjVal? "oneOf" then
    directParts := directParts ++ [
      .union none (vs.toList.zipIdx.map fun (vj, idx) => (s!"v{idx}", parseJsonSchemaToTy vj))
    ]

  if let .ok (.arr vs) := j.getObjVal? "anyOf" then
    directParts := directParts ++ [
      .union none (vs.toList.zipIdx.map fun (vj, idx) => (s!"v{idx}", parseJsonSchemaToTy vj))
    ]

  if let .ok (.arr ms) := j.getObjVal? "allOf" then
    directParts := directParts ++ [.tuple (ms.toList.map parseJsonSchemaToTy)]

  if let .ok (.arr items) := j.getObjVal? "prefixItems" then
    directParts := directParts ++ [.tuple (items.toList.map parseJsonSchemaToTy)]

  if let .ok (.obj propMap) := j.getObjVal? "properties" then
    let reqNames : List String :=
      match j.getObjVal? "required" with
      | .ok (.arr rs) =>
        rs.toList.filterMap fun r => match r with | .str s => some s | _ => none
      | _ => []
    let closed :=
      match j.getObjVal? "additionalProperties" with
      | .ok (.bool false) => true
      | _ => false
    let fields := propMap.toList.map fun (fname, fschema) =>
      let req := reqNames.contains fname
      let nullable := jsonSchemaHasType fschema "null"
      mkField fname (parseJsonSchemaToTy fschema)
        (requiredOnWire := req) (nullable := nullable)
    directParts := directParts ++ [.record fields closed]

  if let .ok (.obj depMap) := j.getObjVal? "dependentSchemas" then
    directParts := directParts ++ [.tuple (depMap.toList.map fun (_, ds) => parseJsonSchemaToTy ds)]

  for kw in ["then", "else"] do
    if let .ok (sub@(.obj _)) := j.getObjVal? kw then
      directParts := directParts ++ [parseJsonSchemaToTy sub]

  match directParts with
  | [single] =>
    if jsonSchemaHasType j "null" then
      return .union none [("null", .null), ("val", single)]
    else
      return single
  | _ :: _ =>
    let combined := .tuple directParts
    if jsonSchemaHasType j "null" then
      return .union none [("null", .null), ("val", combined)]
    else
      return combined
  | [] =>
    -- No unboxed direct-containment combinators: check heap-indirected & scalar schemas
    if let .ok itemSchema := j.getObjVal? "items" then
      match itemSchema with
      | .obj _ => return .array (parseJsonSchemaToTy itemSchema)
      | _ => return .array .any
    if let .ok (valSchema@(.obj _)) := j.getObjVal? "additionalProperties" then
      return .map (parseJsonSchemaToTy valSchema)
    if jsonSchemaHasType j "integer" then
      let (effMin, effMax) := effectiveIntBounds j
      let width :=
        match effMin, effMax with
        | some lo, some hi =>
          if minSafeInt53 ≤ lo && hi ≤ maxSafeInt53 then .int53 else .unsafeU64
        | some lo, none =>
          if lo ≥ 0 then .unsafeU64 else .int53
        | none, some hi =>
          if hi ≤ maxSafeInt53 then .int53 else .unsafeU64
        | none, none => .int53
      return .int width effMin effMax
    else if jsonSchemaHasType j "number" then return .number
    else if jsonSchemaHasType j "boolean" then return .bool
    else if jsonSchemaHasType j "string" then
      match getStr? j "const" with
      | some s => return .litStr s
      | none => return .str (getNat? j "minLength") (getNat? j "maxLength")
    else if jsonSchemaHasType j "null" then return .null
    else return .any

/-- Audit a single numeric literal (`const` or `enum` member) for IEEE-754 `Int53` bounds. -/
private def auditInt53Literal (loc : String) (v : Json) : List AuditFinding :=
  match v with
  | .num n =>
    match jsonNumExactInt? n with
    | some iv =>
      if iv < minSafeInt53 then
        [{
          severity := "warn"
          category := "int53_below_min"
          location := loc
          message := s!"Integer literal {iv} is below IEEE-754 MIN_SAFE_INTEGER ({minSafeInt53})"
        }]
      else if iv > maxSafeInt53 then
        [{
          severity := "warn"
          category := "int53_exceeds_max"
          location := loc
          message := s!"Integer literal {iv} exceeds IEEE-754 MAX_SAFE_INTEGER ({maxSafeInt53})"
        }]
      else []
    | none => []
  | _ => []

/-- Recursively audit a draft-2020-12 JSON Schema node for cross-host `Int53` /
    Rust `u64` hazards and invalid/unresolved `$ref` references. -/
partial def auditJsonSchemaNode (definedNames : Std.HashSet String) (loc : String) (j : Json) : List AuditFinding := Id.run do
  match j with
  | .bool _ => return []
  | .obj _ => pure ()
  | _ => return []

  let mut out : List AuditFinding := []
  match j.getObjVal? "$ref" with
  | .ok (.str refStr) =>
    match parseLocalSchemaRef refStr with
    | .root => pure ()
    | .defName target =>
      if !definedNames.contains target then
        out := out ++ [{
          severity := "error"
          category := "unresolved_schema_ref"
          location := loc
          message := s!"JSON Schema $ref \"{refStr}\" references missing definition \"{target}\""
        }]
    | .invalid raw =>
      out := out ++ [{
        severity := "error"
        category := "unsupported_or_invalid_schema_ref"
        location := loc
        message := s!"JSON Schema $ref \"{raw}\" must be \"#\", \"#/$defs/<name>\", or \"#/definitions/<name>\""
      }]
  | .ok _ =>
    out := out ++ [{
      severity := "error"
      category := "unsupported_or_invalid_schema_ref"
      location := loc
      message := "JSON Schema $ref must be a string"
    }]
  | .error _ => pure ()

  if jsonSchemaHasType j "integer" then
    let (effMin, effMax) := effectiveIntBounds j
    out := out ++ auditInt53Bounds loc effMin effMax

  -- Check numeric `const` and `enum` literals even when `type` is omitted
  if let .ok cv := j.getObjVal? "const" then
    out := out ++ auditInt53Literal s!"{loc}.const" cv
  if let .ok (.arr evs) := j.getObjVal? "enum" then
    for (ev, idx) in evs.toList.zipIdx do
      out := out ++ auditInt53Literal s!"{loc}.enum[{idx}]" ev

  if let .ok (.obj propMap) := j.getObjVal? "properties" then
    for (fname, fschema) in propMap.toList do
      out := out ++ auditJsonSchemaNode definedNames s!"{loc}.{fname}" fschema

  if let .ok (.obj patMap) := j.getObjVal? "patternProperties" then
    for (pat, fschema) in patMap.toList do
      out := out ++ auditJsonSchemaNode definedNames s!"{loc}.patternProperties[{pat}]" fschema

  if let .ok (.obj depMap) := j.getObjVal? "dependentSchemas" then
    for (dk, fschema) in depMap.toList do
      out := out ++ auditJsonSchemaNode definedNames s!"{loc}.dependentSchemas.{dk}" fschema

  if let .ok (valSchema@(.obj _)) := j.getObjVal? "additionalProperties" then
    out := out ++ auditJsonSchemaNode definedNames s!"{loc}.*" valSchema

  if let .ok (unevalP@(.obj _)) := j.getObjVal? "unevaluatedProperties" then
    out := out ++ auditJsonSchemaNode definedNames s!"{loc}.unevaluatedProperties" unevalP

  if let .ok (itemSchema@(.obj _)) := j.getObjVal? "items" then
    out := out ++ auditJsonSchemaNode definedNames s!"{loc}[]" itemSchema

  if let .ok (unevalI@(.obj _)) := j.getObjVal? "unevaluatedItems" then
    out := out ++ auditJsonSchemaNode definedNames s!"{loc}.unevaluatedItems" unevalI

  if let .ok (contSchema@(.obj _)) := j.getObjVal? "contains" then
    out := out ++ auditJsonSchemaNode definedNames s!"{loc}.contains" contSchema

  if let .ok (pnSchema@(.obj _)) := j.getObjVal? "propertyNames" then
    out := out ++ auditJsonSchemaNode definedNames s!"{loc}.propertyNames" pnSchema

  if let .ok (.arr prefixItems) := j.getObjVal? "prefixItems" then
    for (itemJ, idx) in prefixItems.toList.zipIdx do
      out := out ++ auditJsonSchemaNode definedNames s!"{loc}[{idx}]" itemJ

  if let .ok (.arr vs) := j.getObjVal? "oneOf" then
    for (vj, idx) in vs.toList.zipIdx do
      out := out ++ auditJsonSchemaNode definedNames s!"{loc}|oneOf[{idx}]" vj

  if let .ok (.arr vs) := j.getObjVal? "anyOf" then
    for (vj, idx) in vs.toList.zipIdx do
      out := out ++ auditJsonSchemaNode definedNames s!"{loc}|anyOf[{idx}]" vj

  if let .ok (.arr ms) := j.getObjVal? "allOf" then
    for (mj, idx) in ms.toList.zipIdx do
      out := out ++ auditJsonSchemaNode definedNames s!"{loc}&allOf[{idx}]" mj

  for kw in ["if", "then", "else", "not"] do
    if let .ok (sub@(.obj _)) := j.getObjVal? kw then
      out := out ++ auditJsonSchemaNode definedNames s!"{loc}.{kw}" sub

  return out

/-- Audit one root JSON Schema document (`$defs` + root, or Draft 2020-12 boolean
    schema `true`/`false`) for certified `WellFoundedLayout`, unresolved/invalid
    `$ref`s, duplicate `$defs`/`definitions` keys, and cross-host `Int53` hazards. -/
private def auditHttpSchemaPart (loc : String) (schemaJ : Json) : List AuditFinding := Id.run do
  let mut findings : List AuditFinding := []
  match schemaJ with
  | .bool _ => return []
  | .obj _ => pure ()
  | _ =>
    return [{
      severity := "error"
      category := "invalid_schema_document"
      location := loc
      message := "Expected JSON Schema object or boolean"
    }]

  let mut rawDefs : List (String × Json) := []
  let mut definedNames : Std.HashSet String := Std.HashSet.emptyWithCapacity 8
  for defsKey in ["$defs", "definitions"] do
    match schemaJ.getObjVal? defsKey with
    | .ok (.obj defsMap) =>
      for (dname, dj) in defsMap.toList do
        if definedNames.contains dname then
          findings := findings ++ [{
            severity := "error"
            category := "duplicate_schema_definition"
            location := s!"{loc}.{defsKey}.{dname}"
            message := s!"Duplicate schema definition \"{dname}\" across $defs and definitions"
          }]
        else
          definedNames := definedNames.insert dname
          rawDefs := rawDefs ++ [(dname, dj)]
    | .ok _ =>
      findings := findings ++ [{
        severity := "error"
        category := "invalid_schema_document"
        location := s!"{loc}.{defsKey}"
        message := s!"Expected object for {defsKey}"
      }]
    | .error _ => pure ()

  -- 1. Build namespaced WireCore.TypeGraph for this schema document and audit layout/inhabitance
  let graphDefs : List (String × Ty) :=
    (rootSchemaNodeId, parseJsonSchemaToTy schemaJ) ::
      (rawDefs.map fun (dname, dj) => (defSchemaNodeId dname, parseJsonSchemaToTy dj))
  let graph : TypeGraph := { defs := graphDefs }
  findings := findings ++ auditGraphLayout loc graph

  -- 2. Recursively audit root + every $defs entry for Int53 hazards and unresolved/invalid $refs
  findings := findings ++ auditJsonSchemaNode definedNames loc schemaJ
  for (dname, dj) in rawDefs do
    findings := findings ++ auditJsonSchemaNode definedNames s!"{loc}.$defs.{dname}" dj

  return findings

private def validHttpMethods : List String :=
  ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]

/-- Extract ordered `(name, catchAll)` parameters from an RFC 6570 path template
    (`/api/users/{id}`, `/api/files/{+path}`). Fails on unclosed/empty braces or
    mid-path catch-all parameters. -/
private def parsePathTemplateParams (path : String) : Except String (List (String × Bool)) := Id.run do
  let chars := path.toList
  let mut out : List (String × Bool) := []
  let mut rest := chars
  while !rest.isEmpty do
    match rest with
    | '{' :: afterOpen =>
      let mut nameChars : List Char := []
      let mut cursor := afterOpen
      let mut closed := false
      while !cursor.isEmpty do
        match cursor with
        | '}' :: tail =>
          closed := true
          cursor := tail
          break
        | '{' :: _ =>
          return .error ("Nested '{' inside path template \"" ++ path ++ "\"")
        | ch :: tail =>
          nameChars := ch :: nameChars
          cursor := tail
        | [] => break
      if !closed then
        return .error ("Unclosed '{' in path template \"" ++ path ++ "\"")
      let rawSeg := String.ofList nameChars.reverse
      let (catchAll, paramName) :=
        if rawSeg.startsWith "+" then (true, (rawSeg.drop 1).toString)
        else (false, rawSeg)
      if paramName.isEmpty then
        return .error ("Empty path parameter placeholder in \"" ++ path ++ "\"")
      if catchAll && !cursor.isEmpty then
        return .error ("Catch-all parameter \"{+" ++ paramName ++ "}\" must be trailing in \"" ++ path ++ "\"")
      out := out ++ [(paramName, catchAll)]
      rest := cursor
    | '}' :: _ =>
      return .error ("Unmatched '}' in path template \"" ++ path ++ "\"")
    | _ :: tail =>
      rest := tail
    | [] => break
  return .ok out

/-- Canonicalize RFC 6570 path template placeholders (`{id}` -> `{}`, `{+path}` -> `{+}`)
    so colliding routes with different parameter names are detected as duplicates. -/
private def canonicalizeRoutePath (path : String) : String := Id.run do
  let mut out : List Char := []
  let mut rest := path.toList
  while !rest.isEmpty do
    match rest with
    | '{' :: tail =>
      let isCatchAll := match tail with | '+' :: _ => true | _ => false
      let mut cursor := tail
      let mut foundClose := false
      while !cursor.isEmpty do
        match cursor with
        | '}' :: afterClose =>
          foundClose := true
          cursor := afterClose
          break
        | _ :: next => cursor := next
        | [] => break
      if foundClose then
        out := out ++ (if isCatchAll then ['{', '+', '}'] else ['{', '}'])
        rest := cursor
      else
        out := out ++ ['{']
        rest := tail
    | c :: tail =>
      out := out ++ [c]
      rest := tail
    | [] => break
  return String.ofList out

/-- Audit an HTTP `Contract` JSON document emitted by `generateContract()`. -/
def auditHttpContract (doc : Json) : List AuditFinding := Id.run do
  -- 0. Fail closed on missing/invalid HTTP Contract envelope (or misrouted duplex contract)
  let verOk := getNat? doc "version" == some 1
  let notDuplex := getStr? doc "kind" != some "duplex_websocket"
  let opsArr? : Option (Array Json) :=
    match doc.getObjVal? "operations" with
    | .ok (.arr arr) => some arr
    | _ => none
  if !verOk || !notDuplex || opsArr?.isNone then
    return [{
      severity := "error"
      category := "invalid_contract_envelope"
      location := "contract"
      message := "Expected HTTP Contract JSON with version=1 and operations array"
    }]

  let ops := opsArr?.getD #[]
  let mut findings : List AuditFinding := []
  let mut seenOpIds : Std.HashSet String := Std.HashSet.emptyWithCapacity ops.size
  let mut seenRoutes : Std.HashSet String := Std.HashSet.emptyWithCapacity ops.size

  for (opJ, idx) in ops.toList.zipIdx do
    let opLoc := s!"operations[{idx}]"
    let opId? := getStr? opJ "operationId"
    let method? := getStr? opJ "method"
    let path? := getStr? opJ "path"
    let paramsArr? : Option (Array Json) :=
      match opJ.getObjVal? "pathParams" with
      | .ok (.arr arr) => some arr
      | _ => none

    match opId?, method?, path?, paramsArr? with
    | some opId, some method, some path, some pathParams =>
      if opId.isEmpty || method.isEmpty || path.isEmpty then
        findings := findings ++ [{
          severity := "error"
          category := "invalid_operation_entry"
          location := opLoc
          message := "Operation requires non-empty string operationId, method, and path"
        }]
      else
        if !validHttpMethods.contains method then
          findings := findings ++ [{
            severity := "error"
            category := "invalid_http_method"
            location := opId
            message := s!"HTTP method \"{method}\" must be one of {String.intercalate ", " validHttpMethods}"
          }]

        if seenOpIds.contains opId then
          findings := findings ++ [{
            severity := "error"
            category := "duplicate_operation_id"
            location := opId
            message := s!"Duplicate operationId \"{opId}\" in HTTP contract"
          }]
        else
          seenOpIds := seenOpIds.insert opId

        let routeKey := s!"{method} {canonicalizeRoutePath path}"
        if seenRoutes.contains routeKey then
          findings := findings ++ [{
            severity := "error"
            category := "duplicate_route"
            location := opId
            message := s!"Duplicate route \"{method} {path}\" (canonical \"{routeKey}\") in HTTP contract"
          }]
        else
          seenRoutes := seenRoutes.insert routeKey

        let mut parsedPathParams : List (String × Bool) := []
        let mut seenParamNames : Std.HashSet String := Std.HashSet.emptyWithCapacity pathParams.size
        let mut pathParamsValid := true
        for (ppJ, pIdx) in pathParams.toList.zipIdx do
          match getStr? ppJ "name", getBool? ppJ "catchAll" with
          | some ppName, some ppCatch =>
            if ppName.isEmpty then
              pathParamsValid := false
              findings := findings ++ [{
                severity := "error"
                category := "invalid_path_param"
                location := s!"{opId}.pathParams[{pIdx}]"
                message := "Each pathParams entry requires non-empty string name and boolean catchAll"
              }]
            else
              if seenParamNames.contains ppName then
                pathParamsValid := false
                findings := findings ++ [{
                  severity := "error"
                  category := "duplicate_path_param"
                  location := s!"{opId}.pathParams[{pIdx}]"
                  message := s!"Duplicate path parameter name \"{ppName}\""
                }]
              else
                seenParamNames := seenParamNames.insert ppName
              parsedPathParams := parsedPathParams ++ [(ppName, ppCatch)]
          | _, _ =>
            pathParamsValid := false
            findings := findings ++ [{
              severity := "error"
              category := "invalid_path_param"
              location := s!"{opId}.pathParams[{pIdx}]"
              message := "Each pathParams entry requires non-empty string name and boolean catchAll"
            }]

        match parsePathTemplateParams path with
        | .error err =>
          findings := findings ++ [{
            severity := "error"
            category := "invalid_path_template"
            location := opId
            message := err
          }]
        | .ok templateParams =>
          if pathParamsValid && parsedPathParams != templateParams then
            findings := findings ++ [{
              severity := "error"
              category := "path_params_mismatch"
              location := opId
              message := s!"Operation pathParams do not match placeholders in path \"{path}\""
            }]

        -- Single-schema operation parts
        for partName in ["params", "query", "requestHeaders", "body", "response"] do
          if let .ok partJ := opJ.getObjVal? partName then
            findings := findings ++ auditHttpSchemaPart s!"{opId}.{partName}" partJ

        -- Map-valued operation parts (status -> schema / event -> schema); fail closed on non-objects
        for mapName in ["successes", "headers", "errors", "events"] do
          match opJ.getObjVal? mapName with
          | .ok (.obj mapObj) =>
            for (k, partJ) in mapObj.toList do
              findings := findings ++ auditHttpSchemaPart s!"{opId}.{mapName}.{k}" partJ
          | .ok _ =>
            findings := findings ++ [{
              severity := "error"
              category := "invalid_schema_map"
              location := s!"{opId}.{mapName}"
              message := s!"Expected JSON object mapping keys to JSON Schemas for {mapName}"
            }]
          | .error _ => pure ()
    | _, _, _, _ =>
      findings := findings ++ [{
        severity := "error"
        category := "invalid_operation_entry"
        location := opLoc
        message := "Operation must be an object with string operationId, method, path, and array pathParams"
      }]

  return findings

/-- Compact `KernelIR` compiler regression module exercising lambda-scoped bindings,
    fresh temporary allocation against colliding user names, operator precedence
    across TS/Rust/Python, nested `satSub`/`satMul`/`satNeg`/`listLen` detection,
    `Option String` equality against `none`, non-`Copy` struct filter/ref calls,
    `i64::max`/`i64::min` on literals, non-const `optionUnwrapOr`, unused and
    closure-capturing `optionIsNoneOr`, `listMap` returning `some (structLit ...)`,
    negated equality/`isSome`, and user variables named `x`/`next`. -/
def compilerRegressionModule : KModule := {
  name := "compiler_regression"
  doc := "Internal `KernelIR` compiler regression suite."
  consts := [
    { name := "HEAVY_THRESHOLD", doc := "Weight threshold for heavy items.", ty := .int, val := .litInt 5 },
    { name := "DOUBLE_THRESHOLD", doc := "Doubled weight threshold.", ty := .int, val := .litInt 10 }
  ]
  enums := [
    { name := "Two", doc := "Two-variant enum for match/fold regression checks.", variants := ["A", "B"] }
  ]
  structs := [
    {
      name := "EdgeInp"
      doc := "Fold and emitter edge-case input."
      fields := [
        { name := "xs", doc := "Items.", ty := .list .int },
        { name := "opt", doc := "Optional int.", ty := .option .int },
        { name := "flag", doc := "Flag.", ty := .bool }
      ]
    },
    {
      name := "BoxedItem"
      doc := "Non-Copy item struct."
      fields := [
        { name := "tag", doc := "Item label.", ty := .string },
        { name := "val", doc := "Numeric weight.", ty := .int }
      ]
    },
    {
      name := "RegressionInput"
      doc := "Compiler regression test input."
      fields := [
        { name := "a", doc := "First int.", ty := .int },
        { name := "b", doc := "Second int.", ty := .int },
        { name := "flag", doc := "Boolean flag.", ty := .bool },
        { name := "opt_int", doc := "Optional int.", ty := .option .int },
        { name := "opt_bool", doc := "Optional bool.", ty := .option .bool },
        { name := "opt_str", doc := "Optional string.", ty := .option .string },
        { name := "opt_items", doc := "Optional non-Copy item list.", ty := .option (.list (.struct "BoxedItem")) },
        { name := "items", doc := "Non-Copy items.", ty := .list (.struct "BoxedItem") },
        { name := "tags", doc := "String tags.", ty := .list .string },
        { name := "first", doc := "First struct.", ty := .struct "BoxedItem" },
        { name := "second", doc := "Second struct.", ty := .struct "BoxedItem" }
      ]
    },
    {
      name := "RegressionOutput"
      doc := "Compiler regression test output."
      fields := [
        { name := "arith", doc := "Nested saturating arithmetic result.", ty := .int },
        { name := "minmax_sum", doc := "Literal min/max plus non-const `unwrap_or` result.", ty := .int },
        { name := "prec_ok", doc := "Operator precedence and option/negation check.", ty := .bool },
        { name := "opt_none", doc := "Optional string absence check.", ty := .bool },
        { name := "picked_val", doc := "Field access on inline if.", ty := .int },
        { name := "kept_count", doc := "Filtered non-Copy count.", ty := .int },
        { name := "rem_count", doc := "Remove-first-where count.", ty := .int },
        { name := "mapped_count", doc := "Mapped option-struct count.", ty := .int },
        { name := "opt_list_count", doc := "Unwrapped borrowed Vec loop + concat count.", ty := .int }
      ]
    }
  ]
  fns := [
    {
      name := "classify_edge"
      doc := "Classify edge input."
      isPublic := false
      paramStruct := "EdgeInp"
      retTy := .enum "Two"
      body := .ifThenElse (.field (.var "inp") "flag") (.enumLit "Two" "A") (.enumLit "Two" "B")
    },
    {
      name := "fold_edges"
      doc := "Exercise all-noop enum match, nested self-assign elif, sibling fold accumulators, and atomic hoisting of listEmpty."
      paramStruct := "EdgeInp"
      retTy := .int
      body :=
        .letIn "e_res"
          (.matchEnum "Two" (.call "classify_edge" (.var "inp")) [
            ("A", .litInt 1),
            ("B", .litInt 2)
          ])
          (.letIn "empty_fold"
            (.listFold (.listEmpty .int) (.var "e_res") "acc" "x" (.bin .add (.var "acc") (.var "x")))
            (.letIn "step1"
              (.listFold (.field (.var "inp") "xs") (.var "empty_fold") "acc" "x"
                (.ifThenElse (.field (.var "inp") "flag")
                  (.matchEnum "Two" (.enumLit "Two" "A") [
                    ("A", .var "acc"),
                    ("B", .var "acc")
                  ])
                  (.matchOption (.field (.var "inp") "opt")
                    (.ifThenElse (.bin .gt (.var "x") (.litInt 0)) (.bin .add (.var "acc") (.var "x")) (.var "acc"))
                    "unused_v"
                    (.var "acc"))))
              (.listFold (.field (.var "inp") "xs") (.var "step1") "acc" "x"
                (.ifThenElse (.bin .gt (.var "x") (.constRef "DOUBLE_THRESHOLD"))
                  (.bin .add (.var "acc") (.litInt 1))
                  (.ifThenElse (.bin .gt (.var "x") (.constRef "HEAVY_THRESHOLD"))
                    (.bin .add (.var "acc") (.litInt 2))
                    (.var "acc"))))))
    },
    {
      name := "fold_guard_edges"
      doc := "Exercise 1-kept-arm matchEnum guard fusion, else->matchOption, unused loop binder, and atomic hoisting of none."
      paramStruct := "EdgeInp"
      retTy := .int
      body :=
        .letIn "lit_none_ok"
          (.matchOption (.none .int) (.litBool true) "v" (.bin .gt (.var "v") (.litInt 0)))
          (.listFold (.field (.var "inp") "xs") (.litInt 0) "acc" "x"
            (.ifThenElse (.var "lit_none_ok")
              (.matchEnum "Two" (.call "classify_edge" (.var "inp")) [
                ("A", .bin .add (.var "acc") (.litInt 1)),
                ("B", .var "acc")
              ])
              (.matchOption (.field (.var "inp") "opt")
                (.bin .add (.var "acc") (.litInt 3))
                "unused_o"
                (.var "acc"))))
    },
    {
      name := "is_heavy"
      doc := "Check whether item weight exceeds threshold."
      isPublic := false
      paramStruct := "BoxedItem"
      retTy := .bool
      body := .bin .gt (.field (.var "inp") "val") (.constRef "HEAVY_THRESHOLD")
    },
    {
      name := "run_regression"
      doc := "Exercise `KernelIR` lowering and multi-target emission edge cases."
      paramStruct := "RegressionInput"
      retTy := .struct "RegressionOutput"
      body :=
        -- Deliberately collide with default loop temp names (`pruned_out`, `pruned_removed`)
        -- and former Rust temp names (`x`, `next`) to prove zero variable capture.
        .letIn "pruned_out"
          (.bin .sub
            (.bin .mul (.unary .neg (.field (.var "inp") "a")) (.field (.var "inp") "b"))
            (.listLen (.field (.var "inp") "tags")))
          (.letIn "x" (.litStr "a")
            (.letIn "next_tags" (.listPush (.listEmpty .string) (.var "x"))
              (.letIn "tags_ext" (.listConcat (.var "next_tags") (.listPush (.field (.var "inp") "tags") (.var "x")))
                (.letIn "minmax_sum"
                  (.bin .add
                    (.bin .add
                      (.bin .max (.litInt 0) (.field (.var "inp") "a"))
                      (.bin .min (.litInt (-5)) (.field (.var "inp") "b")))
                    (.matchOption (.field (.var "inp") "opt_int")
                      (.bin .add (.field (.var "inp") "a") (.litInt 1))
                      "v_nonconst" (.var "v_nonconst")))
                  (.letIn "pruned_removed"
                    (.bin .and
                      (.bin .eq
                        (.matchOption (.field (.var "inp") "opt_int") (.litInt 0) "v" (.var "v"))
                        (.litInt 0))
                      (.bin .and
                        (.bin .and
                          (.matchOption (.field (.var "inp") "opt_bool") (.litBool false) "ob" (.var "ob"))
                          (.field (.var "inp") "flag"))
                        (.bin .and
                          (.bin .and
                            (.bin .ne (.listContains (.field (.var "inp") "tags") (.litStr "x"))
                              (.field (.var "inp") "flag"))
                            (.listContains (.var "tags_ext") (.var "x")))
                          (.bin .and
                            (.bin .eq
                              (.bin .eq (.field (.var "inp") "a") (.field (.var "inp") "b"))
                              (.bin .eq (.field (.var "inp") "flag")
                                (.matchOption (.field (.var "inp") "opt_bool") (.litBool false) "ob2" (.var "ob2"))))
                            (.bin .and
                              (.matchOption (.field (.var "inp") "opt_str") (.litBool true) "unused_s"
                                (.field (.var "inp") "flag"))
                              (.bin .and
                                (.matchOption (.field (.var "inp") "opt_str") (.litBool true) "os"
                                  (.listAny (.field (.var "inp") "tags") "tg" (.bin .eq (.var "tg") (.var "os"))))
                                (.bin .and
                                  (.unary .not (.bin .ne (.field (.var "inp") "a") (.field (.var "inp") "b")))
                                  (.unary .not (.matchOption (.field (.var "inp") "opt_str")
                                    (.litBool false) "s_chk" (.litBool true))))))))))
                    (.letIn "opt_none"
                      (.bin .eq (.field (.var "inp") "opt_str") (.none .string))
                      (.letIn "picked_val"
                        (.field
                          (.ifThenElse (.field (.var "inp") "flag")
                            (.field (.var "inp") "first")
                            (.field (.var "inp") "second"))
                          "val")
                        (.letIn "heavy_items"
                          (.listFilter (.field (.var "inp") "items") "item"
                            (.letIn "doubled" (.bin .add (.field (.var "item") "val") (.field (.var "item") "val"))
                              (.bin .and
                                (.call "is_heavy" (.var "item"))
                                (.bin .gt (.var "doubled") (.constRef "DOUBLE_THRESHOLD")))))
                          (.letIn "pruned"
                            (.listRemoveFirstWhere (.field (.var "inp") "items") "ritem"
                              (.letIn "t" (.field (.var "ritem") "tag")
                                (.bin .eq (.var "t") (.litStr "drop"))))
                            (.letIn "wrapped_items"
                              (.listMap (.field (.var "inp") "items") "mi"
                                (.some (.structLit "BoxedItem" [
                                  ("tag", .field (.var "mi") "tag"),
                                  ("val", .field (.var "mi") "val")
                                ])))
                              (.letIn "opt_list_count"
                                (.matchOption (.field (.var "inp") "opt_items")
                                  (.litInt 0)
                                  "ys"
                                  (.letIn "ys_heavy"
                                    (.listFilter (.var "ys") "yi"
                                      (.letIn "w" (.field (.var "yi") "val")
                                        (.bin .and (.call "is_heavy" (.var "yi")) (.bin .gt (.var "w") (.litInt 0)))))
                                    (.letIn "ys_cat"
                                      (.listConcat (.var "ys_heavy") (.var "ys"))
                                      (.listLen (.var "ys_cat")))))
                                (.structLit "RegressionOutput" [
                                  ("arith", .var "pruned_out"),
                                  ("minmax_sum", .var "minmax_sum"),
                                  ("prec_ok", .var "pruned_removed"),
                                  ("opt_none", .var "opt_none"),
                                  ("picked_val", .var "picked_val"),
                                  ("kept_count", .listLen (.var "heavy_items")),
                                  ("rem_count", .listLen (.var "pruned")),
                                  ("mapped_count", .listLen (.var "wrapped_items")),
                                  ("opt_list_count", .var "opt_list_count")
                                ]))))))))))))
    }
  ]
}

/-- Struct literal with intentionally swapped field order (must be rejected by `checkModule`). -/
private def badFieldOrderModule : KModule := {
  name := "bad_field_order"
  doc := "Negative checkModule test."
  consts := []
  enums := []
  structs := [
    {
      name := "Pair"
      doc := "Ordered pair."
      fields := [
        { name := "first", doc := "First.", ty := .int },
        { name := "second", doc := "Second.", ty := .int }
      ]
    }
  ]
  fns := [
    {
      name := "swap_fields"
      doc := "Construct Pair with out-of-order fields."
      paramStruct := "Pair"
      retTy := .struct "Pair"
      body := .structLit "Pair" [
        ("second", .field (.var "inp") "second"),
        ("first", .field (.var "inp") "first")
      ]
    }
  ]
}

/-- Reserved emitter temporary identifier (`k_elem`) must be rejected by `checkModule`. -/
private def badReservedNameModule : KModule := {
  name := "bad_reserved_name"
  doc := "Negative reserved-name checkModule test."
  consts := []
  enums := []
  structs := [
    { name := "One", doc := "Single int.", fields := [{ name := "x", doc := "x", ty := .int }] }
  ]
  fns := [
    {
      name := "use_reserved"
      doc := "Bind reserved k_elem."
      paramStruct := "One"
      retTy := .int
      body := .letIn "k_elem" (.field (.var "inp") "x") (.var "k_elem")
    }
  ]
}

/-- Local binder shadowing a declared function name must be rejected by `checkModule`. -/
private def badFnShadowModule : KModule := {
  name := "bad_fn_shadow"
  doc := "Negative function-shadowing checkModule test."
  consts := []
  enums := []
  structs := [
    { name := "One", doc := "Single int.", fields := [{ name := "x", doc := "x", ty := .int }] }
  ]
  fns := [
    {
      name := "helper"
      doc := "Helper fn."
      isPublic := false
      paramStruct := "One"
      retTy := .int
      body := .field (.var "inp") "x"
    },
    {
      name := "shadow_helper"
      doc := "Bind variable with same name as helper."
      paramStruct := "One"
      retTy := .int
      body := .letIn "helper" (.call "helper" (.var "inp")) (.var "helper")
    }
  ]
}

private def strContainsSub (haystack needle : String) : Bool :=
  (haystack.splitOn needle).length > 1

/-- Run self-tests over all computable `WireCore`, `ContractCore`, and `KernelIR` kernels. -/
def runSelfTest : IO UInt32 := do
  -- 1. Layout ranker rejects cyclic unboxed structs & tuples, certifies boxed graph
  let badOk := (computeLayoutRank badCyclicGraph).isNone &&
    (computeLayoutRank badCyclicTupleGraph).isNone
  let goodOk :=
    match computeLayoutRank goodBoxedGraph with
    | some ranks =>
      checkRankCert goodBoxedGraph (fun id => (ranks.find? (fun p => p.1 == id)).map Prod.snd |>.getD 0)
    | none => false
  -- 2. Int53 corruption counterexample
  let int53Ok := crossHostIntRoundTrip .unsafeU64 9007199254740993 != 9007199254740993 &&
    crossHostIntRoundTrip .int53 9007199254740991 == 9007199254740991
  -- 3. 3-valued AOT compiledEval matches refEval (records, nullable, maps, enums, numbers, decimals)
  let canonTy : Ty := .record [
    mkField "x" (.int .int53 (some 1) (some 100)),
    mkField "ratio" .number,
    mkField "note" (.str none none) (nullable := true),
    mkField "counts" (.map (.int .int53)),
    mkField "mode" (.union none [("lit0", .litStr "fast"), ("lit1", .litStr "strict")]),
    mkField "tag" (.str none none) (requiredOnWire := false) (defaultVal := some (.str "first"))
  ] true
  let canonOk :=
    match compiledEval 4 12 { defs := [] } canonTy
      (.obj [("x", .int 1), ("ratio", .dec 15 1), ("note", .null), ("counts", .obj [("a", .int 2)]), ("mode", .str "strict")]) with
    | .ok v => wireValEq v
      (.obj [("x", .int 1), ("ratio", .dec 15 1), ("note", .null), ("counts", .obj [("a", .int 2)]), ("mode", .str "strict"), ("tag", .str "first")])
    | .error _ => false
  -- 3b. Non-integer JSON decimals (1.5) are NEVER accepted as int OR string
  let decSepOk :=
    match compiledEval 4 12 { defs := [] } (.int .int53) (.dec 15 1),
          compiledEval 4 12 { defs := [] } (.str none none) (.dec 15 1),
          compiledEval 4 12 { defs := [] } (.int .int53 (some 1) none) (.int 0) with
    | .error _, .error _, .error _ => true
    | _, _, _ => false
  -- 4. Duplicate selection merge fix
  let rawSelect : List SelectItem := [
    .field "author" (some [.field "id" none]),
    .field "author" (some [.field "name" none])
  ]
  let post : WireVal := .obj [
    ("id", .str "p1"),
    ("author", .obj [("id", .str "u1"), ("name", .str "Ada")])
  ]
  let merged := mergeSelectItems 3 rawSelect
  let selOk := wireValEq (applySelectVal merged post)
    (.obj [("author", .obj [("id", .str "u1"), ("name", .str "Ada")])])
  -- 5. Safe rolling upgrade rejects `dryRun: true`, accepts `dryRun: false`
  let dryRunSafe : FieldEntry := mkField "dryRun" .bool
    (requiredOnWire := false) (defaultVal := some (.bool false))
    (sinceVersion := 2) (onOlderPeer := .omitIfDefault)
  let upgOk :=
    match safeDowngradeFields 1 [dryRunSafe] [("dryRun", .bool true)],
          safeDowngradeFields 1 [dryRunSafe] [("dryRun", .bool false)] with
    | .error (.nonDefaultCannotOmit "dryRun"), .ok [] => true
    | _, _ => false
  -- 6. BasisKernel IR validation + evaluator + 3-target emission smoke test
  let kernelCheckOk :=
    match checkModule basisModule with
    | .ok () => true
    | .error _ => false
  let kernelEvalOk :=
    let inp : KVal := .structVal "AdvanceBasisInput" [
      ("basis_id", .str "b1"),
      ("basis_epoch", .int 1),
      ("facts", .listVal [
        .structVal "FactSlot" [
          ("name", .str "reviewed"),
          ("bound_to_basis", .bool true),
          ("basis_id", .str "b1"),
          ("basis_epoch", .some (.int 1)),
          ("origin", .enumVal "FactOrigin" "SetNext")
        ]
      ]),
      ("next_basis_id", .str "b2"),
      ("renewed_facts", .listVal [])
    ]
    match evalModuleFn basisModule "advance_basis" inp with
    | .ok (.structVal "AdvanceBasisOutput" fields) =>
      lookupVal fields "basis_epoch" == some (.int 2) &&
      lookupVal fields "facts" == some (.listVal [
        .structVal "FactSlot" [
          ("name", .str "reviewed"),
          ("bound_to_basis", .bool true),
          ("basis_id", .str "b1"),
          ("basis_epoch", .some (.int 1)),
          ("origin", .enumVal "FactOrigin" "KeepExisting")
        ]
      ]) &&
      lookupVal fields "changed" == some (.bool true)
    | _ => false
  let kernelEmitOk :=
    !(emitTypeScript basisModule).isEmpty &&
    !(emitRust basisModule).isEmpty &&
    !(emitPython basisModule).isEmpty
  let duplexCheckOk :=
    match checkModule TypedEndpoints.Kernels.DuplexKernelIR.duplexModule with
    | .ok () => true
    | .error _ => false
  let duplexEvalOk :=
    let inp : KVal := .structVal "NegotiateVersionInput" [
      ("local_min", .int 1),
      ("local_max", .int 3),
      ("peer_min", .some (.int 2)),
      ("peer_max", .int 5)
    ]
    match evalModuleFn TypedEndpoints.Kernels.DuplexKernelIR.duplexModule "negotiate_version" inp with
    | .ok (.some (.int 3)) => true
    | _ => false
  let duplexEmitOk :=
    !(emitTypeScript TypedEndpoints.Kernels.DuplexKernelIR.duplexModule).isEmpty &&
    !(emitRust TypedEndpoints.Kernels.DuplexKernelIR.duplexModule).isEmpty &&
    !(emitPython TypedEndpoints.Kernels.DuplexKernelIR.duplexModule).isEmpty
  -- 7. KernelIR compiler regression suite (lowering, scoping, precedence, and borrow guards)
  let badOrderRejected :=
    match checkModule badFieldOrderModule, checkModule badReservedNameModule, checkModule badFnShadowModule with
    | .error _, .error _, .error _ => true
    | _, _, _ => false
  let regCheckOk :=
    match checkModule compilerRegressionModule with
    | .ok () => true
    | .error _ => false
  let regEvalOk :=
    let mkItem (t : String) (v : Int) : KVal :=
      .structVal "BoxedItem" [("tag", .str t), ("val", .int v)]
    let inp : KVal := .structVal "RegressionInput" [
      ("a", .int 3),
      ("b", .int 3),
      ("flag", .bool true),
      ("opt_int", .none),
      ("opt_bool", .some (.bool true)),
      ("opt_str", .none),
      ("opt_items", .some (.listVal [mkItem "low" 1, mkItem "hi" 9])),
      ("items", .listVal [mkItem "drop" 2, mkItem "keep" 8, mkItem "drop" 9]),
      ("tags", .listVal [.str "a", .str "b"]),
      ("first", mkItem "f" 42),
      ("second", mkItem "s" 7)
    ]
    match evalModuleFn compilerRegressionModule "run_regression" inp with
    | .ok (.structVal "RegressionOutput" fields) =>
      lookupVal fields "arith" == some (.int (-11)) &&
      lookupVal fields "minmax_sum" == some (.int 2) &&
      lookupVal fields "prec_ok" == some (.bool true) &&
      lookupVal fields "opt_none" == some (.bool true) &&
      lookupVal fields "picked_val" == some (.int 42) &&
      lookupVal fields "kept_count" == some (.int 2) &&
      lookupVal fields "rem_count" == some (.int 2) &&
      lookupVal fields "mapped_count" == some (.int 3) &&
      lookupVal fields "opt_list_count" == some (.int 3)
    | _ => false
  let regFoldEvalOk :=
    let edgeInp : KVal := .structVal "EdgeInp" [
      ("xs", .listVal [.int (-1), .int 6, .int 12]),
      ("opt", .none),
      ("flag", .bool false)
    ]
    let edgeTrueInp : KVal := .structVal "EdgeInp" [
      ("xs", .listVal [.int 1, .int 2]),
      ("opt", .none),
      ("flag", .bool true)
    ]
    match evalModuleFn compilerRegressionModule "fold_edges" edgeInp,
          evalModuleFn compilerRegressionModule "fold_guard_edges" edgeTrueInp with
    | .ok (.int 23), .ok (.int 2) => true
    | _, _ => false
  let regTS := emitTypeScript compilerRegressionModule
  let regRust := emitRust compilerRegressionModule
  let regPy := emitPython compilerRegressionModule
  let regHelpersOk :=
    -- Nested helpers emitted in all 3 targets
    strContainsSub regTS "function satMul(" &&
    strContainsSub regTS "function satSub(" &&
    strContainsSub regTS "function satNeg(" &&
    strContainsSub regRust "fn sat_mul(" &&
    strContainsSub regRust "const fn sat_sub(" &&
    strContainsSub regRust "const fn sat_neg(" &&
    strContainsSub regPy "def _sat_mul(" &&
    strContainsSub regPy "def _sat_sub(" &&
    strContainsSub regPy "def _sat_neg("
  let regFreshOk :=
    -- Fresh temp allocation avoids colliding user names `pruned_out` / `pruned_removed`
    -- and Rust uses reserved `k_elem` / `k_next` so user `x` / `next` are never captured
    strContainsSub regTS "pruned_out_" &&
    strContainsSub regTS "pruned_removed_" &&
    !(strContainsSub regTS "const pruned_out: BoxedItem[]") &&
    !(strContainsSub regTS "let pruned_removed = false;") &&
    strContainsSub regRust "|k_elem| k_elem.as_str() == x.as_str()" &&
    strContainsSub regRust "let mut k_next ="
  let regOptStrOk :=
    -- Rust `Option<String>` == `none` emits `.is_none()` (satisfies `clippy::partialeq_to_none`),
    -- negated `is_some`/`!=` simplify cleanly (satisfies `clippy::nonminimal_bool`),
    -- plus `i64::max`/`i64::min` and `refVars`, `|_|`, `.unwrap_or_else`
    strContainsSub regRust "inp.opt_str.is_none()" &&
    !(strContainsSub regRust "None.as_deref()") &&
    !(strContainsSub regRust "!inp.opt_str.is_some()") &&
    !(strContainsSub regRust "!(inp.a != inp.b)") &&
    strContainsSub regRust "i64::max(0, inp.a)" &&
    strContainsSub regRust "i64::min(-5, inp.b)" &&
    strContainsSub regRust "inp.opt_int.unwrap_or_else(|| sat_add(inp.a, 1))" &&
    strContainsSub regRust "inp.opt_str.as_ref().is_none_or(|_| inp.flag)" &&
    strContainsSub regRust "is_heavy(item)" &&
    strContainsSub regRust "for yi in ys" &&
    strContainsSub regRust "k_next.extend_from_slice(ys)"
  let regTSPrecOk :=
    -- TS parenthesizes `??` inside `===` and `&&`, wraps `listMap` `.some (.structLit)`,
    -- and avoids lowering closure-using `matchOption` to `optionIsNoneOr`
    strContainsSub regTS "(inp.opt_int ?? 0) === 0" &&
    strContainsSub regTS "(inp.opt_bool ?? false) &&" &&
    strContainsSub regTS "=> ({\n" &&
    !(strContainsSub regTS "inp.opt_str === null || inp.tags.some")
  let regPyPrecOk :=
    -- Python parenthesizes nested comparisons and simplifies negated eq/isSome & `== None`
    strContainsSub regPy "(\"x\" in inp.tags) != inp.flag" &&
    strContainsSub regPy "(inp.a == inp.b) == (inp.flag == (inp.opt_bool if inp.opt_bool is not None else False))" &&
    strContainsSub regPy "inp.opt_str is None" &&
    !(strContainsSub regPy "== None") &&
    !(strContainsSub regPy "not (inp.opt_str is not None)") &&
    !(strContainsSub regPy "not (inp.a != inp.b)")
  let regRustPrecOk :=
    -- Rust parenthesizes chained comparisons and `.field` on inline `if`
    strContainsSub regRust "(inp.a == inp.b) == (inp.flag == inp.opt_bool.unwrap_or(false))" &&
    strContainsSub regRust "(if inp.flag { inp.first.clone() } else { inp.second.clone() }).val"
  let pyEdgeOk :=
    strContainsSub regPy "scrut_0 = _classify_edge(inp)" &&
    strContainsSub regPy "if not inp.flag and inp.opt is None and x > 0:" &&
    !(strContainsSub regPy "acc = acc") &&
    !(strContainsSub regPy "else:\n            if ") &&
    !(strContainsSub regPy ":\n    else:") &&
    !(strContainsSub regPy "None is None or None") &&
    !(strContainsSub regTS "null === null || null") &&
    !(strContainsSub regRust "in &Vec::new()") &&
    !(strContainsSub regRust "if let Some(v) = None") &&
    strContainsSub regTS "BigInt(clampInt53(a)) * BigInt(clampInt53(b))"

  let regEmitOk :=
    regHelpersOk && regFreshOk && regOptStrOk &&
    regTSPrecOk && regPyPrecOk && regRustPrecOk && pyEdgeOk

  -- 8. HTTP `auditHttpContract` smoke test:
  --    heap-indirected tree passes cleanly, inhabited recursive link warns boxed_indirection_required,
  --    uninhabited tuple cycle fails with error, unbounded u64/i64 warn.
  let httpCleanDoc := Json.mkObj [
    ("version", Json.num 1),
    ("operations", Json.arr #[
      Json.mkObj [
        ("operationId", Json.str "treesCreate"),
        ("method", Json.str "POST"),
        ("path", Json.str "/api/trees"),
        ("pathParams", Json.arr #[]),
        ("body", Json.mkObj [
          ("type", Json.str "object"),
          ("properties", Json.mkObj [
            ("children", Json.mkObj [
              ("type", Json.str "array"),
              ("items", Json.mkObj [("$ref", Json.str "#")])
            ])
          ]),
          ("required", Json.arr #[Json.str "children"])
        ])
      ]
    ])
  ]
  let httpBadDoc := Json.mkObj [
    ("version", Json.num 1),
    ("operations", Json.arr #[
      Json.mkObj [
        ("operationId", Json.str "badOp"),
        ("method", Json.str "POST"),
        ("path", Json.str "/api/bad"),
        ("pathParams", Json.arr #[]),
        ("body", Json.mkObj [
          ("type", Json.str "object"),
          ("properties", Json.mkObj [
            ("pair", Json.mkObj [
              ("prefixItems", Json.arr #[
                Json.mkObj [("$ref", Json.str "#")],
                Json.mkObj [("type", Json.str "integer"), ("minimum", Json.num 0)]
              ])
            ])
          ]),
          ("required", Json.arr #[Json.str "pair"])
        ])
      ]
    ])
  ]
  let httpBadFindings := auditHttpContract httpBadDoc
  let httpContractOk :=
    (auditHttpContract httpCleanDoc).isEmpty &&
    (httpBadFindings.any fun f => f.severity == "error" && f.category == "uninhabited_cycle") &&
    (httpBadFindings.any fun f => f.severity == "warn" && f.category == "int53_unbounded_u64")

  if badOk && goodOk && int53Ok && canonOk && decSepOk && selOk && upgOk &&
      kernelCheckOk && kernelEvalOk && kernelEmitOk &&
      duplexCheckOk && duplexEvalOk && duplexEmitOk &&
      badOrderRejected && regCheckOk && regEvalOk && regFoldEvalOk && regEmitOk && httpContractOk then
    IO.println "te-oracle self-test: PASS (layout+tuple, int53, compiledEval+dec, select-merge, omit-if-default, basis-kernel, duplex-kernel, kernelir-regression, http-contract)"
    return 0
  else
    IO.eprintln s!"te-oracle self-test: FAIL (bad={badOk} good={goodOk} int53={int53Ok} canon={canonOk} decSep={decSepOk} sel={selOk} upg={upgOk} kcheck={kernelCheckOk} keval={kernelEvalOk} kemit={kernelEmitOk} dcheck={duplexCheckOk} deval={duplexEvalOk} demit={duplexEmitOk} badOrd={badOrderRejected} rcheck={regCheckOk} reval={regEvalOk} rfold={regFoldEvalOk} rh={regHelpersOk} rf={regFreshOk} ro={regOptStrOk} rts={regTSPrecOk} rpy={regPyPrecOk} rrs={regRustPrecOk} pye={pyEdgeOk} http={httpContractOk})"
    return 1

def findKernelModule (name : String) : Option KModule :=
  match name with
  | "basis" => some basisModule
  | "duplex" => some TypedEndpoints.Kernels.DuplexKernelIR.duplexModule
  | "compiler-regression" => some compilerRegressionModule
  | _ => none

structure GenKernelArgs where
  tsPath : Option String := none
  rustPath : Option String := none
  pythonPath : Option String := none
  checkMode : Bool := false

def parseGenKernelArgs : List String → Except String GenKernelArgs
  | [] => .ok {}
  | "--check" :: rest => do
    let parsed ← parseGenKernelArgs rest
    pure { parsed with checkMode := true }
  | "--ts" :: p :: rest => do
    let parsed ← parseGenKernelArgs rest
    pure { parsed with tsPath := some p }
  | "--rust" :: p :: rest => do
    let parsed ← parseGenKernelArgs rest
    pure { parsed with rustPath := some p }
  | "--python" :: p :: rest => do
    let parsed ← parseGenKernelArgs rest
    pure { parsed with pythonPath := some p }
  | bad :: _ => .error s!"unexpected or incomplete argument '{bad}'"

def writeOrCheckFile (label : String) (path : String) (content : String) (checkMode : Bool) : IO Bool := do
  if checkMode then
    let existing? ← try
      let s ← IO.FS.readFile path
      pure (some s)
    catch _ =>
      pure none
    match existing? with
    | none =>
      IO.eprintln s!"gen-kernel --check FAIL ({label}): missing file '{path}'"
      return false
    | some existing =>
      if existing == content then
        return true
      else
        IO.eprintln s!"gen-kernel --check FAIL ({label}): '{path}' is out of date with Lean KernelIR"
        return false
  else
    IO.FS.writeFile path content
    return true

def runGenKernel (kernelName : String) (args : List String) : IO UInt32 := do
  let some mod := findKernelModule kernelName
    | do
      IO.eprintln s!"unknown kernel '{kernelName}' (expected: basis | duplex | compiler-regression)"
      return 2
  let parsed ← match parseGenKernelArgs args with
    | .ok p => pure p
    | .error err =>
      IO.eprintln s!"gen-kernel error: {err}"
      return 2
  if parsed.tsPath.isNone && parsed.rustPath.isNone && parsed.pythonPath.isNone then
    IO.eprintln "gen-kernel error: specify at least one of --ts, --rust, or --python"
    return 2
  match checkModule mod with
  | .error err =>
    IO.eprintln s!"gen-kernel error: checkModule failed for '{kernelName}': {err}"
    return 1
  | .ok () => pure ()

  let mut ok := true
  if let some p := parsed.tsPath then
    let r ← writeOrCheckFile "ts" p (emitTypeScript mod) parsed.checkMode
    ok := ok && r
  if let some p := parsed.rustPath then
    let r ← writeOrCheckFile "rust" p (emitRust mod) parsed.checkMode
    ok := ok && r
  if let some p := parsed.pythonPath then
    let r ← writeOrCheckFile "python" p (emitPython mod) parsed.checkMode
    ok := ok && r

  if ok then
    let mode := if parsed.checkMode then "CHECK PASS" else "GENERATED"
    IO.println s!"te-oracle gen-kernel {kernelName}: {mode}"
    return 0
  else
    return 1

def evalKernelRequestLine (mod : KModule) (line : String) : Json :=
  match Json.parse line with
  | .error err =>
    Json.mkObj [("ok", Json.bool false), ("error", Json.str s!"json parse error: {err}")]
  | .ok req =>
    match getStr? req "fn", req.getObjVal? "input" with
    | some fnName, .ok inpJson =>
      match mod.findFn fnName with
      | none =>
        Json.mkObj [("ok", Json.bool false), ("error", Json.str s!"unknown function '{fnName}'")]
      | some fd =>
        match decodeKVal mod (.struct fd.paramStruct) inpJson with
        | .error err =>
          Json.mkObj [("ok", Json.bool false), ("error", Json.str s!"decode error for '{fnName}': {err}")]
        | .ok argVal =>
          match evalModuleFn mod fnName argVal with
          | .error err =>
            Json.mkObj [("ok", Json.bool false), ("error", Json.str s!"eval error for '{fnName}': {err}")]
          | .ok outVal =>
            Json.mkObj [("ok", Json.bool true), ("output", encodeKVal outVal)]
    | _, _ =>
      Json.mkObj [("ok", Json.bool false), ("error", Json.str "expected JSON object with string 'fn' and 'input'")]

def runEvalKernel (kernelName : String) : IO UInt32 := do
  let some mod := findKernelModule kernelName
    | do
      IO.eprintln s!"unknown kernel '{kernelName}' (expected: basis | duplex | compiler-regression)"
      return 2
  let stdin ← IO.getStdin
  let stdout ← IO.getStdout
  repeat do
    let line ← stdin.getLine
    if line.isEmpty then
      break
    let trimmed := line.trimAscii.toString
    if trimmed.isEmpty then
      continue
    let resp := evalKernelRequestLine mod trimmed
    stdout.putStrLn resp.compress
    stdout.flush
  return 0

def readInputSource (path : String) : IO String := do
  if path == "-" then
    (← IO.getStdin).readToEnd
  else
    IO.FS.readFile path

def runAuditDuplex (jsonMode : Bool) (path : String) : IO UInt32 := do
  let raw ← readInputSource path
  match Json.parse raw with
  | .error err =>
    if jsonMode then
      let out := reportToJson [{
        severity := "error"
        category := "json_parse_error"
        location := path
        message := err
      }]
      IO.println out.compress
    else
      IO.eprintln s!"JSON parse error: {err}"
    return 2
  | .ok doc =>
    let findings := auditDuplexContract doc
    let hasError := findings.any fun f => f.severity == "error"
    if jsonMode then
      IO.println (reportToJson findings).compress
    else
      for f in findings do
        IO.println s!"[{f.severity}] ({f.category}) {f.location}: {f.message}"
      IO.println s!"te-oracle audit-duplex: {findings.length} finding(s)"
    return if hasError then 1 else 0

def runAuditContract (jsonMode : Bool) (path : String) : IO UInt32 := do
  let raw ← readInputSource path
  match Json.parse raw with
  | .error err =>
    if jsonMode then
      let out := reportToJson [{
        severity := "error"
        category := "json_parse_error"
        location := path
        message := err
      }]
      IO.println out.compress
    else
      IO.eprintln s!"JSON parse error: {err}"
    return 2
  | .ok doc =>
    let findings := auditHttpContract doc
    let hasError := findings.any fun f => f.severity == "error"
    if jsonMode then
      IO.println (reportToJson findings).compress
    else
      for f in findings do
        IO.println s!"[{f.severity}] ({f.category}) {f.location}: {f.message}"
      IO.println s!"te-oracle audit-contract: {findings.length} finding(s)"
    return if hasError then 1 else 0

end TypedEndpoints.OracleCLI

def main (args : List String) : IO UInt32 := do
  match args with
  | ["--self-test"] => TypedEndpoints.OracleCLI.runSelfTest
  | ["audit-duplex", "--json", path] => TypedEndpoints.OracleCLI.runAuditDuplex true path
  | ["audit-duplex", path] => TypedEndpoints.OracleCLI.runAuditDuplex false path
  | ["audit-contract", "--json", path] => TypedEndpoints.OracleCLI.runAuditContract true path
  | ["audit-contract", path] => TypedEndpoints.OracleCLI.runAuditContract false path
  | "gen-kernel" :: kernelName :: rest => TypedEndpoints.OracleCLI.runGenKernel kernelName rest
  | ["eval-kernel", kernelName] => TypedEndpoints.OracleCLI.runEvalKernel kernelName
  | _ =>
    IO.eprintln "Usage:\n  te-oracle --self-test\n  te-oracle audit-duplex [--json] <contract.json | ->\n  te-oracle audit-contract [--json] <contract.json | ->\n  te-oracle gen-kernel <basis|duplex|compiler-regression> [--ts <path>] [--rust <path>] [--python <path>] [--check]\n  te-oracle eval-kernel <basis|duplex|compiler-regression>"
    return 2
