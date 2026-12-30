/-! # KernelIR.Syntax — First-Order Portable Verified State-Machine IR

Flat, monomorphic, strictly terminating first-order IR designed for single-source
verification in Lean 4 and clean syntax-directed code generation to TypeScript,
Rust (`clippy::pedantic`, editions 2021 & 2024), and Python (`ruff --select ALL`,
`pyright --strict`).

Key design invariants (enforced statically by `KernelIR.Check`):
- Saturating `Int53` integer arithmetic (`[-9007199254740991, 9007199254740991]`)
  so JS IEEE-754 `number`, Rust `i64`, Python `int`, and Lean `Int` agree bit-for-bit.
- No `Option<Option<T>>` (guarantees isomorphism with TS `T | null`, Python `T | None`,
  Rust `Option<T>`, and JSON `null`).
- Every function takes a single non-`Copy` `KStruct` input parameter (eliminating
  Rust `ptr_arg`/`too_many_arguments` and Python `FBT`/`PLR0913` by construction).
- Strictly topologically ordered `structs` and `fns` (non-recursive structs, acyclic
  terminating call graph, eager Python 3.12 `@dataclass` safety).
-/

namespace TypedEndpoints.KernelIR

/-- IEEE-754 binary64 `Number.MAX_SAFE_INTEGER = 2^53 - 1`. -/
def maxInt53 : Int := 9007199254740991

/-- IEEE-754 binary64 `Number.MIN_SAFE_INTEGER = -(2^53 - 1)`. -/
def minInt53 : Int := -9007199254740991

/-- Saturating clamp into `[-2^53 + 1, 2^53 - 1]`. -/
def clampInt53 (n : Int) : Int :=
  if n > maxInt53 then maxInt53
  else if n < minInt53 then minInt53
  else n

/-- Saturating `Int53` arithmetic operations shared identically by Lean, TS, Rust, and Python. -/
def satAdd (a b : Int) : Int := clampInt53 (a + b)
def satSub (a b : Int) : Int := clampInt53 (a - b)
def satMul (a b : Int) : Int := clampInt53 (a * b)
def satNeg (a : Int) : Int := clampInt53 (-a)

/-- Flat monomorphic portable value types. -/
inductive KTy where
  | bool : KTy
  | int : KTy
  | string : KTy
  | enum (name : String) : KTy
  | struct (name : String) : KTy
  | option (inner : KTy) : KTy
  | list (elem : KTy) : KTy
  deriving DecidableEq, Repr, BEq, Inhabited

/-- Whether a type is a non-compound scalar (`bool`, `int`, `string`, `enum`). -/
def KTy.isScalar : KTy → Bool
  | .bool | .int | .string | .enum _ => true
  | _ => false

/-- Whether equality (`==`, `!=`, `listContains`) is value-identical across TS, Rust, Python, Lean.
    Excludes structs and lists because JS `===` uses reference identity on objects/arrays. -/
def KTy.isEqVal : KTy → Bool
  | .bool | .int | .string | .enum _ => true
  | .option inner => inner.isScalar
  | .struct _ | .list _ => false

/-- Whether the emitted Rust type implements `Copy`. -/
def KTy.isCopyRust : KTy → Bool
  | .bool | .int | .enum _ => true
  | .option inner => inner.isCopyRust
  | .string | .struct _ | .list _ => false

inductive KUnaryOp where
  | not : KUnaryOp
  | neg : KUnaryOp
  deriving DecidableEq, Repr, BEq

inductive KBinOp where
  | eq : KBinOp
  | ne : KBinOp
  | lt : KBinOp
  | le : KBinOp
  | gt : KBinOp
  | ge : KBinOp
  | add : KBinOp
  | sub : KBinOp
  | mul : KBinOp
  | and : KBinOp
  | or : KBinOp
  | max : KBinOp
  | min : KBinOp
  deriving DecidableEq, Repr, BEq

/-- First-order pure expression AST. -/
inductive KExpr where
  | litBool (b : Bool) : KExpr
  | litInt (n : Int) : KExpr
  | litStr (s : String) : KExpr
  | constRef (name : String) : KExpr
  | var (name : String) : KExpr
  | field (target : KExpr) (name : String) : KExpr
  | enumLit (enumName : String) (variant : String) : KExpr
  | structLit (structName : String) (fields : List (String × KExpr)) : KExpr
  | structUpdate (structName : String) (base : KExpr) (updates : List (String × KExpr)) : KExpr
  | none (innerTy : KTy) : KExpr
  | some (val : KExpr) : KExpr
  | matchOption (scrut : KExpr) (onNone : KExpr) (binder : String) (onSome : KExpr) : KExpr
  | matchEnum (enumName : String) (scrut : KExpr) (arms : List (String × KExpr)) : KExpr
  | unary (op : KUnaryOp) (e : KExpr) : KExpr
  | bin (op : KBinOp) (lhs rhs : KExpr) : KExpr
  | listEmpty (elemTy : KTy) : KExpr
  | listLen (xs : KExpr) : KExpr
  | listHead (xs : KExpr) : KExpr
  | listLast (xs : KExpr) : KExpr
  | listPush (xs : KExpr) (item : KExpr) : KExpr
  | listConcat (xs : KExpr) (ys : KExpr) : KExpr
  | listContains (xs : KExpr) (item : KExpr) : KExpr
  | listAny (xs : KExpr) (binder : String) (pred : KExpr) : KExpr
  | listAll (xs : KExpr) (binder : String) (pred : KExpr) : KExpr
  | listFilter (xs : KExpr) (binder : String) (pred : KExpr) : KExpr
  | listMap (xs : KExpr) (binder : String) (body : KExpr) : KExpr
  | listFind (xs : KExpr) (binder : String) (pred : KExpr) : KExpr
  | listRemoveFirstWhere (xs : KExpr) (binder : String) (pred : KExpr) : KExpr
  | listFold (xs : KExpr) (init : KExpr) (accBinder : String) (itemBinder : String) (body : KExpr) : KExpr
  | letIn (name : String) (rhs : KExpr) (body : KExpr) : KExpr
  | ifThenElse (cond : KExpr) (thenBranch : KExpr) (elseBranch : KExpr) : KExpr
  | call (fnName : String) (arg : KExpr) : KExpr
  deriving Repr, BEq

/-- Top-level scalar constant (avoids Python Ruff `PLR2004` magic-number comparisons). -/
structure KConstDecl where
  name : String
  doc : String
  ty : KTy
  val : KExpr
  deriving Repr, BEq

/-- Fieldless tagged enum (TS string-literal union, Rust `Copy` enum, Python PEP 695 `Literal`). -/
structure KEnumDecl where
  name : String
  doc : String
  variants : List String
  deriving Repr, BEq

/-- One field of an immutable `KStructDecl`. -/
structure KFieldDecl where
  name : String
  doc : String
  ty : KTy
  deriving Repr, BEq

/-- Immutable product struct (TS `readonly` interface, Rust `struct`, Python frozen `@dataclass`). -/
structure KStructDecl where
  name : String
  doc : String
  isPublic : Bool := true
  fields : List KFieldDecl
  deriving Repr, BEq

/-- Pure total function taking a single `KStruct` input parameter. -/
structure KFnDecl where
  name : String
  doc : String
  isPublic : Bool := true
  paramName : String := "inp"
  paramStruct : String
  retTy : KTy
  body : KExpr
  deriving Repr, BEq

/-- Complete self-contained verified kernel module. -/
structure KModule where
  name : String
  doc : String
  consts : List KConstDecl := []
  enums : List KEnumDecl := []
  structs : List KStructDecl := []
  fns : List KFnDecl := []
  deriving Repr, BEq

def KModule.findEnum (m : KModule) (name : String) : Option KEnumDecl :=
  m.enums.find? (fun e => e.name == name)

def KModule.findStruct (m : KModule) (name : String) : Option KStructDecl :=
  m.structs.find? (fun s => s.name == name)

def KModule.findConst (m : KModule) (name : String) : Option KConstDecl :=
  m.consts.find? (fun c => c.name == name)

def KModule.findFn (m : KModule) (name : String) : Option KFnDecl :=
  m.fns.find? (fun f => f.name == name)

def KStructDecl.findField (s : KStructDecl) (name : String) : Option KFieldDecl :=
  s.fields.find? (fun f => f.name == name)

end TypedEndpoints.KernelIR
