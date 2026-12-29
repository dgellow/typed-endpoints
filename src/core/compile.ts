/**
 * Single unified AOT fast-path compiler for Zod v4 schemas.
 *
 * Compiles both acyclic and recursive (`z.lazy` and ES getter-recursive)
 * schemas into a flat JavaScript validator/parser function. On any validation
 * rejection (`INVALID`) or fast-path bailout (`BAILOUT`), delegates to
 * `schema.safeParse(value)` so `ZodError` issues, error maps, locales, cyclic
 * JS object memoization, and edge-case semantics remain 100% identical to Zod.
 *
 * Design invariants:
 * - Zero `._zod` access here: all schema introspection goes through
 *   `./zod_internals.ts`.
 * - Two private unexported sentinels: `INVALID` (validation failure, catchable
 *   by union branches) and `BAILOUT` (thrown past unions/catches to the
 *   top-level wrapper for runtime fallback on deep nesting or JS cycles).
 * - Linear O(|V| + |E|) graph analysis with explicit compile-time node/depth
 *   budgets and runtime recursion depth + ancestor-stack cycle checks.
 * - Hoists shared and recursive sub-schemas into local helper functions and
 *   emits flat `if` branches for common optional/default fields (no per-field
 *   IIFE closures).
 * - Respects `z.config({ jitless: true })` and CSP / no-eval environments.
 *
 * @module
 */

import { z } from "zod";
import {
  type ObjectShapeSnapshot,
  resolveObjectShape,
  zodCheckFn,
  zodDef,
  zodDefaultInfo,
  zodHasTrait,
  zodIsJitless,
  zodLazyTarget,
  zodOptIn,
  zodOptOut,
  zodPattern,
  zodPropValues,
  zodSizeCaps,
  zodType,
  zodValues,
} from "./zod_internals.ts";

/** A fast-path `safeParse` wrapper with 100% Zod v4 semantic parity. */
export type FastSafeParse<T> = (value: unknown) => z.ZodSafeParseResult<T>;

/** Private sentinel for a genuine validation rejection (catchable by unions). */
const INVALID = Symbol("te.compile.invalid");

/**
 * Private sentinel thrown when the fast path cannot decide (e.g. recursion
 * depth overflow or a cyclic JS object reference). Caught ONLY at the
 * top-level `compileSchema` wrapper so enclosing unions or `.catch()` never
 * mistake a bailout for a branch rejection.
 */
const BAILOUT = Symbol("te.compile.bailout");

/** Compile-time bounds guarding against generative getter schemas. */
const MAX_COMPILE_NODES = 2048;
const MAX_COMPILE_DEPTH = 128;

/** Runtime recursion depth bound inside cyclic helper functions. */
const MAX_RUNTIME_DEPTH = 64;

// =============================================================================
// Defensively guarded Zod public runtime helpers (single source of truth)
// =============================================================================

const zUtil = z.util as unknown as Record<string, unknown> | undefined;
const zCore = z.core as unknown as Record<string, unknown> | undefined;

function optFn<T extends (...args: never[]) => unknown>(
  obj: Record<string, unknown> | undefined,
  name: string,
): T | undefined {
  const fn = obj?.[name];
  return typeof fn === "function" ? fn as T : undefined;
}

const zodCodePointLength = optFn<(s: string) => number>(
  zUtil,
  "codePointLength",
);
const zodFloatSafeRemainder = optFn<(val: number, step: number) => number>(
  zUtil,
  "floatSafeRemainder",
);
const zodIsPlainObject = optFn<(o: unknown) => boolean>(zUtil, "isPlainObject");
const zodShallowClone = optFn<(o: unknown) => unknown>(zUtil, "shallowClone");
const zodConstantCatch: string | symbol | undefined =
  typeof zUtil?.CONSTANT_CATCH === "string" ||
    typeof zUtil?.CONSTANT_CATCH === "symbol"
    ? zUtil.CONSTANT_CATCH as string | symbol
    : undefined;
const zodAllowsEval = zUtil?.allowsEval as
  | { readonly value?: boolean | undefined }
  | undefined;
const zodNumericRegex: RegExp | undefined =
  (z.regexes as unknown as Record<string, unknown> | undefined)
      ?.number instanceof
      RegExp
    ? (z.regexes as unknown as Record<string, RegExp>).number
    : (zCore?.regexes as Record<string, unknown> | undefined)?.number instanceof
        RegExp
    ? (zCore?.regexes as Record<string, RegExp>).number
    : undefined;

const zodMergeValues = optFn<
  (
    a: unknown,
    b: unknown,
  ) => { valid: true; data: unknown } | {
    valid: false;
    mergeErrorPath: (string | number)[];
  }
>(zCore, "mergeValues");

const zodAsyncErrorCtor = typeof zCore?.$ZodAsyncError === "function"
  ? zCore.$ZodAsyncError as new () => Error
  : undefined;

const zodFormatFns = {
  base64: optFn<(s: string) => boolean>(zCore, "isValidBase64"),
  base64url: optFn<(s: string) => boolean>(zCore, "isValidBase64URL"),
  jwt: optFn<(s: string, alg: string | null) => boolean>(zCore, "isValidJWT"),
  ipv6: optFn<(s: string) => boolean>(zCore, "isValidIPv6"),
  cidrv6: optFn<(s: string) => boolean>(zCore, "isValidCIDRv6"),
  credit_card: optFn<(s: string) => boolean>(zCore, "isValidCreditCard"),
  iban: optFn<(s: string) => boolean>(zCore, "isValidIBAN"),
  validateURL: optFn<(s: string, def: unknown) => URL | number>(
    zCore,
    "validateURL",
  ),
  urlHostnameOk: optFn<(u: URL, hostname: RegExp) => boolean>(
    zCore,
    "urlHostnameOk",
  ),
  urlProtocolOk: optFn<(u: URL, protocol: RegExp) => boolean>(
    zCore,
    "urlProtocolOk",
  ),
  stripTabAndNewline: optFn<(s: string) => string>(
    zCore,
    "stripTabAndNewline",
  ),
};

/**
 * Built-in string formats whose `def.pattern` IS the complete check.
 * Deliberately excludes `includes`, `starts_with`, and `ends_with` (which are
 * compiled directly to JS string methods to avoid Zod's regex position/newline
 * edge cases) and excludes formats with supplemental runtime checks (`base64`,
 * `ipv6`, `url`, `jwt`, `credit_card`, `iban`, ...).
 */
const PATTERN_IS_COMPLETE: ReadonlySet<string> = new Set([
  "cidrv4",
  "cuid",
  "cuid2",
  "date",
  "datetime",
  "duration",
  "e164",
  "email",
  "emoji",
  "guid",
  "ipv4",
  "ksuid",
  "lowercase",
  "mac",
  "nanoid",
  "regex",
  "time",
  "ulid",
  "uppercase",
  "uuid",
  "xid",
]);

const LENGTH_WHEN_CHECKS: ReadonlySet<string> = new Set([
  "min_length",
  "max_length",
  "length_equals",
]);

const SIZE_WHEN_CHECKS: ReadonlySet<string> = new Set([
  "min_size",
  "max_size",
  "size_equals",
]);

const NON_NULLISH_BASE_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "symbol",
  "date",
  "file",
  "template_literal",
  "object",
  "array",
  "tuple",
  "record",
  "map",
  "set",
]);

// =============================================================================
// Runtime helpers hoisted into compiled functions
// =============================================================================

function throwAsync(): never {
  if (zodAsyncErrorCtor) throw new zodAsyncErrorCtor();
  throw new Error("Async validation is not supported in synchronous parse");
}

/**
 * Lightweight context payload passed to compiled `.transform()` / `z.codec()`
 * and `superRefine` checks. Allocates no `addIssue` closure on the happy path
 * while binding `addIssue` lexically if user code destructures `{ addIssue }`,
 * and permitting Zod's `_superRefine` wrapper to reassign `payload.addIssue`.
 */
class TransformPayload {
  value: unknown;
  issues: unknown[] = [];
  #addIssue: ((issue: unknown) => void) | undefined;
  constructor(value: unknown) {
    this.value = value;
  }
  get addIssue(): (issue: unknown) => void {
    return (this.#addIssue ??= (issue: unknown) => {
      this.issues.push(issue);
    });
  }
  set addIssue(fn: (issue: unknown) => void) {
    this.#addIssue = fn;
  }
}

/**
 * Runs an islanded child schema via Zod's own `safeParse`. Synchronous throws
 * and `$ZodAsyncError` propagate untouched; validation failures return INVALID.
 */
function runIsland(schema: z.ZodType, value: unknown): unknown {
  const result = schema.safeParse(value);
  return result.success ? result.data : INVALID;
}

/** Runtime helper for compiled constant `z.catch()`: runs inner, falls back to catchValue on failure. */
function runCatch(
  innerSchema: z.ZodType,
  catchValue: () => unknown,
  value: unknown,
): unknown {
  const result = innerSchema.safeParse(value);
  return result.success ? result.data : catchValue();
}

function mergeIntersection(left: unknown, right: unknown): unknown {
  const merged = zodMergeValues!(left, right);
  if (!merged.valid) {
    throw new Error(
      `Unmergable intersection. Error path: ${
        JSON.stringify(merged.mergeErrorPath)
      }`,
    );
  }
  return merged.data;
}

function esc(str: string): string {
  return JSON.stringify(str)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isAsyncFunction(fn: unknown): boolean {
  return typeof fn === "function" && (
    fn.constructor.name === "AsyncFunction" ||
    (fn as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] ===
      "AsyncFunction"
  );
}

function isExactOptional(schema: unknown): boolean {
  return zodHasTrait(schema, "$ZodExactOptional");
}

function dropsWhenAbsent(schema: unknown): boolean {
  return zodOptIn(schema) === "optional" && zodOptOut(schema) === "optional";
}

function mayOmitUndefined(schema: unknown): boolean {
  return (zodOptIn(schema) !== "defaulted" ||
    zodOptOut(schema) === "optional") && mayOutputUndefined(schema, new Set());
}

function mayOutputUndefined(schema: unknown, seen: Set<unknown>): boolean {
  if (schema === null || typeof schema !== "object") return true;
  if (seen.has(schema)) return true;
  seen.add(schema);
  const def = zodDef(schema);
  // Overwrite or superRefine checks may rewrite `ctx.value` to `undefined`.
  if (Array.isArray(def.checks)) {
    for (const check of def.checks) {
      const cdef = zodDef(check);
      if (
        cdef.check === "overwrite" ||
        (cdef.check === "custom" && typeof cdef.fn !== "function")
      ) {
        return true;
      }
    }
  }
  switch (def.type) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "symbol":
    case "null":
    case "nan":
    case "date":
    case "object":
    case "array":
    case "tuple":
    case "record":
    case "map":
    case "set":
    case "file":
    case "template_literal":
    case "never":
    case "success":
      return false;
    case "literal":
      return Array.isArray(def.values) && def.values.includes(undefined);
    case "enum":
      return zodValues(schema)?.has(undefined) === true;
    case "optional":
      return true;
    case "nullable":
    case "readonly":
    case "nonoptional":
      return def.innerType ? mayOutputUndefined(def.innerType, seen) : true;
    case "union":
      return Array.isArray(def.options)
        ? def.options.some((o) => mayOutputUndefined(o, seen))
        : true;
    case "intersection":
      return !def.left || !def.right ||
        mayOutputUndefined(def.left, seen) ||
        mayOutputUndefined(def.right, seen);
    case "pipe":
      return def.out ? mayOutputUndefined(def.out, seen) : true;
    default:
      return true;
  }
}

function requiresPresenceCheck(schema: unknown): boolean {
  return zodOptIn(schema) === undefined &&
    fastPathAcceptsAbsence(schema, new Set());
}

function fastPathAcceptsAbsence(schema: unknown, seen: Set<unknown>): boolean {
  if (schema === null || typeof schema !== "object") return true;
  if (seen.has(schema)) return true;
  seen.add(schema);
  const def = zodDef(schema);
  if (def.coerce) return true;
  switch (def.type) {
    case "any":
    case "unknown":
    case "undefined":
    case "void":
    case "default":
    case "prefault":
    case "transform":
    case "custom":
    case "lazy":
    case "catch":
      return true;
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "symbol":
    case "null":
    case "never":
    case "nan":
    case "date":
    case "object":
    case "array":
    case "tuple":
    case "record":
    case "map":
    case "set":
    case "file":
    case "template_literal":
      return false;
    case "nonoptional":
      return def.innerType
        ? fastPathAcceptsAbsence(def.innerType, seen)
        : false;
    case "literal":
      return Array.isArray(def.values) && def.values.includes(undefined);
    case "enum":
      return zodValues(schema)?.has(undefined) === true;
    case "optional":
    case "nullable":
    case "readonly":
    case "success":
      return def.innerType ? fastPathAcceptsAbsence(def.innerType, seen) : true;
    case "union":
      return Array.isArray(def.options)
        ? def.options.some((o) => fastPathAcceptsAbsence(o, seen))
        : true;
    case "intersection":
      if (!def.left || !def.right) return true;
      return fastPathAcceptsAbsence(def.left, seen) &&
        fastPathAcceptsAbsence(def.right, seen);
    case "pipe":
      return def.in ? fastPathAcceptsAbsence(def.in, seen) : true;
    default:
      return true;
  }
}

class CompileRefusedError extends Error {
  readonly islandable: boolean;
  constructor(reason: string, islandable = true) {
    super(reason);
    this.islandable = islandable;
  }
}

// =============================================================================
// Phase 1: Linear O(|V| + |E|) Graph Snapshot & Cycle/Sharing Analysis
// =============================================================================

interface Analysis {
  readonly counts: Map<unknown, number>;
  readonly cycleTargets: Set<unknown>;
  readonly hoistTargets: Set<unknown>;
  readonly lazyTargets: Map<unknown, unknown>;
  readonly shapeSnapshots: Map<unknown, ObjectShapeSnapshot>;
  readonly propertiesSnapshots: Map<
    unknown,
    readonly (readonly [string | symbol, unknown])[]
  >;
}

/**
 * Object schemas with at least this many fields are hoisted into their own
 * named helper function so large composite roots (e.g. a workspace response
 * containing a dozen domain entities) stay well below V8 TurboFan's per-function
 * bytecode optimization limit.
 */
const HOIST_OBJECT_KEY_THRESHOLD = 6;

function analyzeGraph(rootSchema: unknown): Analysis {
  const counts = new Map<unknown, number>();
  const activeStack = new Set<unknown>();
  const cycleTargets = new Set<unknown>();
  const hoistTargets = new Set<unknown>();
  const lazyTargets = new Map<unknown, unknown>();
  const shapeSnapshots = new Map<unknown, ObjectShapeSnapshot>();
  const propertiesSnapshots = new Map<
    unknown,
    readonly (readonly [string | symbol, unknown])[]
  >();
  let visitedCount = 0;

  function visit(node: unknown, depth: number): void {
    if (node === null || typeof node !== "object") return;
    const prev = counts.get(node) ?? 0;
    counts.set(node, prev + 1);
    if (activeStack.has(node)) {
      cycleTargets.add(node);
      return;
    }
    if (prev > 0) return;

    visitedCount++;
    if (visitedCount > MAX_COMPILE_NODES || depth > MAX_COMPILE_DEPTH) {
      throw new CompileRefusedError(
        "schema graph exceeded compile budget",
        false,
      );
    }

    activeStack.add(node);
    try {
      const def = zodDef(node);
      const type = def.type as string | undefined;
      switch (type) {
        case "object": {
          let snap: ObjectShapeSnapshot | undefined;
          try {
            snap = resolveObjectShape(node);
          } catch {
            // Leave unsnapshotted so codegen islands this object cleanly.
          }
          if (snap) {
            shapeSnapshots.set(node, snap);
            if (snap.allKeys.length >= HOIST_OBJECT_KEY_THRESHOLD) {
              hoistTargets.add(node);
            }
            for (const field of snap.fields.values()) {
              visit(field, depth + 1);
            }
          }
          if (def.catchall) visit(def.catchall, depth + 1);
          break;
        }
        case "array": {
          const elemType = zodType(def.element);
          if (
            elemType === "object" || elemType === "union" ||
            elemType === "intersection" || elemType === "record" ||
            elemType === "tuple"
          ) {
            hoistTargets.add(def.element);
          }
          visit(def.element, depth + 1);
          break;
        }
        case "tuple":
          if (Array.isArray(def.items)) {
            for (const item of def.items) visit(item, depth + 1);
          }
          if (def.rest) visit(def.rest, depth + 1);
          break;
        case "record":
        case "map":
          visit(def.keyType, depth + 1);
          visit(def.valueType, depth + 1);
          break;
        case "set":
          visit(def.valueType, depth + 1);
          break;
        case "union":
          if (Array.isArray(def.options)) {
            for (const opt of def.options) visit(opt, depth + 1);
          }
          break;
        case "intersection":
          visit(def.left, depth + 1);
          visit(def.right, depth + 1);
          break;
        case "optional":
        case "nullable":
        case "default":
        case "prefault":
        case "catch":
        case "readonly":
        case "nonoptional":
        case "success":
          visit(def.innerType, depth + 1);
          break;
        case "pipe":
          visit(def.in, depth + 1);
          visit(def.out, depth + 1);
          break;
        case "lazy": {
          let target: unknown;
          try {
            target = zodLazyTarget(node);
          } catch {
            break;
          }
          if (target !== undefined) {
            lazyTargets.set(node, target);
            hoistTargets.add(target);
            visit(target, depth + 1);
          }
          break;
        }
      }

      const checks = def.checks;
      if (Array.isArray(checks)) {
        for (const check of checks) {
          const cdef = zodDef(check);
          if (cdef.check === "property" && cdef.schema) {
            visit(cdef.schema, depth + 1);
          } else if (
            cdef.check === "properties" &&
            typeof cdef.shape === "object" &&
            cdef.shape !== null
          ) {
            let entries = propertiesSnapshots.get(check);
            if (!entries) {
              const pShape = cdef.shape as Record<string | symbol, unknown>;
              const snapEntries: [string | symbol, unknown][] = [];
              let snapOk = true;
              try {
                for (const key of Reflect.ownKeys(pShape)) {
                  snapEntries.push([key, pShape[key]]);
                }
              } catch {
                snapOk = false;
              }
              if (snapOk) {
                entries = snapEntries;
                propertiesSnapshots.set(check, entries);
              }
            }
            if (entries) {
              for (const [, propSchema] of entries) {
                visit(propSchema, depth + 1);
              }
            }
          }
        }
      }
    } finally {
      activeStack.delete(node);
    }
  }

  visit(rootSchema, 0);
  return {
    counts,
    cycleTargets,
    hoistTargets,
    lazyTargets,
    shapeSnapshots,
    propertiesSnapshots,
  };
}

// =============================================================================
// Phase 2: Code Generation
// =============================================================================

interface EmitCtx {
  readonly analysis: Analysis;
  readonly hasCycles: boolean;
  readonly constants: Map<string, unknown>;
  readonly constByValue: Map<unknown, string>;
  constantCounter: number;
  varCounter: number;
  fnCounter: number;
  readonly schemaFns: Map<unknown, string>;
  readonly probeFns: Map<unknown, string>;
  readonly getterDefaultsCache: Map<unknown, boolean>;
  readonly canProbeCache: Map<unknown, boolean>;
  readonly fnDefs: string[];
}

function addConst(ctx: EmitCtx, value: unknown): string {
  const existing = ctx.constByValue.get(value);
  if (existing !== undefined) return existing;
  const name = `c${ctx.constantCounter++}`;
  ctx.constants.set(name, value);
  ctx.constByValue.set(value, name);
  return name;
}

function freshVar(ctx: EmitCtx, prefix = "v"): string {
  return `${prefix}${ctx.varCounter++}`;
}

function numericOperand(value: unknown, label: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new CompileRefusedError(`${label} bound of type ${typeof value}`);
  }
  return `${value}`;
}

function comparisonOperand(ctx: EmitCtx, value: unknown): string {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new CompileRefusedError("non-finite comparison bound");
    }
    return `${value}`;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new CompileRefusedError("Invalid Date comparison bound");
    }
    return addConst(ctx, value);
  }
  throw new CompileRefusedError(`comparison bound of type ${typeof value}`);
}

function literalEquality(
  ctx: EmitCtx,
  accessor: string,
  value: unknown,
): string {
  if (typeof value === "string") return `${accessor} === ${esc(value)}`;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return `Number.isNaN(${accessor})`;
    return `${accessor} === ${value}`;
  }
  if (typeof value === "boolean") return `${accessor} === ${value}`;
  if (value === null) return `${accessor} === null`;
  if (value === undefined) return `${accessor} === undefined`;
  if (typeof value === "bigint") return `${accessor} === ${value}n`;
  if (typeof value === "symbol") {
    return `${accessor} === ${addConst(ctx, value)}`;
  }
  throw new CompileRefusedError(`literal value of type ${typeof value}`);
}

function shouldHoist(ctx: EmitCtx, schema: unknown): boolean {
  if (
    ctx.analysis.cycleTargets.has(schema) ||
    ctx.analysis.hoistTargets.has(schema)
  ) {
    return true;
  }
  if ((ctx.analysis.counts.get(schema) ?? 0) <= 1) return false;
  const type = zodType(schema);
  return type === "object" || type === "union" || type === "intersection" ||
    type === "record" || type === "tuple";
}

function hasUserCallbacksOrIntersection(
  ctx: EmitCtx,
  schema: unknown,
  allowGetterDefaults = false,
  seen = new Set<unknown>(),
): boolean {
  if (schema === null || typeof schema !== "object") return false;
  if (seen.has(schema)) return false;
  seen.add(schema);
  const def = zodDef(schema);
  const type = def.type as string | undefined;
  if (
    type === "transform" || type === "custom" || type === "intersection" ||
    type === "pipe" || type === "catch"
  ) {
    return true;
  }
  if (type === "string" && typeof def.fn === "function") return true;
  const checks = def.checks;
  if (Array.isArray(checks)) {
    for (const check of checks) {
      const cdef = zodDef(check);
      const kind = cdef.check as string | undefined;
      if (
        kind === "custom" || kind === "overwrite" ||
        typeof cdef.fn === "function"
      ) {
        return true;
      }
      if (typeof cdef.when === "function") {
        const isDefaultWhen = (LENGTH_WHEN_CHECKS.has(kind ?? "") &&
          cdef.when.name === "_whenHasLength") ||
          (SIZE_WHEN_CHECKS.has(kind ?? "") &&
            cdef.when.name === "_whenHasSize");
        if (!isDefaultWhen) return true;
      }
      // Verify the base schema proves the check's receiver domain so built-in
      // checks cannot throw synchronously on mismatched input types (e.g.
      // `z.any().check(z.property(...))` or `z.any().check(z.multipleOf(3))`).
      switch (kind) {
        case "min_length":
        case "max_length":
        case "length_equals":
          if (type !== "string" && type !== "array" && type !== "tuple") {
            return true;
          }
          break;
        case "min_size":
        case "max_size":
        case "size_equals":
          if (type !== "map" && type !== "set") return true;
          break;
        case "greater_than":
        case "less_than":
          if (type !== "number" && type !== "bigint" && type !== "date") {
            return true;
          }
          break;
        case "multiple_of":
          if (
            !(type === "number" && typeof cdef.value === "number") &&
            !(type === "bigint" && typeof cdef.value === "bigint")
          ) {
            return true;
          }
          break;
        case "number_format":
          if (type !== "number") return true;
          break;
        case "bigint_format":
          if (type !== "bigint") return true;
          break;
        case "mime_type":
          if (type !== "file") return true;
          break;
        case "string_format":
          if (type !== "string") return true;
          break;
        case "property":
          if (!NON_NULLISH_BASE_TYPES.has(type ?? "") || !cdef.schema) {
            return true;
          }
          if (
            hasUserCallbacksOrIntersection(
              ctx,
              cdef.schema,
              allowGetterDefaults,
              seen,
            )
          ) {
            return true;
          }
          break;
        case "properties": {
          const entries = ctx.analysis.propertiesSnapshots.get(check);
          if (!entries) return true;
          for (const [, propSchema] of entries) {
            if (
              hasUserCallbacksOrIntersection(
                ctx,
                propSchema,
                allowGetterDefaults,
                seen,
              )
            ) {
              return true;
            }
          }
          break;
        }
        default:
          return true;
      }
    }
  }
  switch (type) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "symbol":
    case "undefined":
    case "void":
    case "null":
    case "nan":
    case "never":
    case "any":
    case "unknown":
    case "date":
    case "file":
    case "template_literal":
    case "literal":
    case "enum":
      return false;
    case "object": {
      const snap = ctx.analysis.shapeSnapshots.get(schema);
      if (!snap) return true;
      for (const field of snap.fields.values()) {
        if (
          hasUserCallbacksOrIntersection(ctx, field, allowGetterDefaults, seen)
        ) {
          return true;
        }
      }
      return def.catchall
        ? hasUserCallbacksOrIntersection(
          ctx,
          def.catchall,
          allowGetterDefaults,
          seen,
        )
        : false;
    }
    case "array":
      return hasUserCallbacksOrIntersection(
        ctx,
        def.element,
        allowGetterDefaults,
        seen,
      );
    case "tuple":
      return (Array.isArray(def.items) &&
        def.items.some((i) =>
          hasUserCallbacksOrIntersection(ctx, i, allowGetterDefaults, seen)
        )) ||
        (def.rest
          ? hasUserCallbacksOrIntersection(
            ctx,
            def.rest,
            allowGetterDefaults,
            seen,
          )
          : false);
    case "record":
    case "map":
      return hasUserCallbacksOrIntersection(
        ctx,
        def.keyType,
        allowGetterDefaults,
        seen,
      ) ||
        hasUserCallbacksOrIntersection(
          ctx,
          def.valueType,
          allowGetterDefaults,
          seen,
        );
    case "set":
      return hasUserCallbacksOrIntersection(
        ctx,
        def.valueType,
        allowGetterDefaults,
        seen,
      );
    case "union":
      return Array.isArray(def.options) &&
        def.options.some((o) =>
          hasUserCallbacksOrIntersection(ctx, o, allowGetterDefaults, seen)
        );
    case "optional":
    case "nullable":
    case "readonly":
    case "nonoptional":
    case "success":
      return hasUserCallbacksOrIntersection(
        ctx,
        def.innerType,
        allowGetterDefaults,
        seen,
      );
    case "default":
    case "prefault": {
      // Only a plain data-property default is guaranteed not to run a throwing
      // user factory; Zod classic wraps every `.default()` / `.prefault()` in a
      // `defaultValue` getter. Callers that set `allowGetterDefaults = true`
      // must pair it with `canProbeGetterDefaults` + `ensureDefaultProbe`.
      if (!allowGetterDefaults) {
        const info = zodDefaultInfo(schema);
        if (info && !info.isDataProp) return true;
      }
      return hasUserCallbacksOrIntersection(
        ctx,
        def.innerType,
        allowGetterDefaults,
        seen,
      );
    }
    case "lazy": {
      const target = ctx.analysis.lazyTargets.get(schema);
      return target
        ? hasUserCallbacksOrIntersection(ctx, target, allowGetterDefaults, seen)
        : true;
    }
    default:
      // Conservatively treat unknown or throwing types (e.g. `promise`) as
      // callback/throw-bearing so implicit union dispatch never skips them.
      return true;
  }
}

function hasGetterDefaults(ctx: EmitCtx, schema: unknown): boolean {
  if (schema === null || typeof schema !== "object") return false;
  const cached = ctx.getterDefaultsCache.get(schema);
  if (cached !== undefined) return cached;

  const active = new Set<unknown>();
  const visitedFalseInCall = new Set<unknown>();

  function visit(node: unknown): { result: boolean; hitCycle: boolean } {
    if (node === null || typeof node !== "object") {
      return { result: false, hitCycle: false };
    }
    const memo = ctx.getterDefaultsCache.get(node);
    if (memo !== undefined) return { result: memo, hitCycle: false };
    if (active.has(node) || visitedFalseInCall.has(node)) {
      return { result: false, hitCycle: true };
    }

    active.add(node);
    let result = false;
    let hitCycle = false;
    const checkChild = (child: unknown): boolean => {
      const r = visit(child);
      if (r.hitCycle) hitCycle = true;
      if (r.result) {
        result = true;
        return true;
      }
      return false;
    };

    try {
      const def = zodDef(node);
      const checks = def.checks;
      if (Array.isArray(checks)) {
        for (const check of checks) {
          const cdef = zodDef(check);
          if (cdef.check === "property" && cdef.schema) {
            if (checkChild(cdef.schema)) break;
          } else if (cdef.check === "properties") {
            const entries = ctx.analysis.propertiesSnapshots.get(check);
            if (!entries) {
              result = true;
              break;
            }
            for (const [, propSchema] of entries) {
              if (checkChild(propSchema)) break;
            }
            if (result) break;
          }
        }
      }
      if (!result) {
        switch (def.type) {
          case "default":
          case "prefault": {
            const info = zodDefaultInfo(node);
            if (info && !info.isDataProp) {
              result = true;
            } else {
              checkChild(def.innerType);
            }
            break;
          }
          case "optional":
          case "nullable":
          case "readonly":
          case "nonoptional":
          case "success":
          case "catch":
            checkChild(def.innerType);
            break;
          case "object": {
            const snap = ctx.analysis.shapeSnapshots.get(node);
            if (!snap) {
              result = true;
              break;
            }
            for (const field of snap.fields.values()) {
              if (checkChild(field)) break;
            }
            if (!result && def.catchall) checkChild(def.catchall);
            break;
          }
          case "array":
            checkChild(def.element);
            break;
          case "tuple":
            if (Array.isArray(def.items)) {
              for (const item of def.items) {
                if (checkChild(item)) break;
              }
            }
            if (!result && def.rest) checkChild(def.rest);
            break;
          case "record":
          case "map":
            if (!checkChild(def.keyType)) checkChild(def.valueType);
            break;
          case "set":
            checkChild(def.valueType);
            break;
          case "union":
            if (Array.isArray(def.options)) {
              for (const opt of def.options) {
                if (checkChild(opt)) break;
              }
            }
            break;
          case "intersection":
            if (!checkChild(def.left)) checkChild(def.right);
            break;
          case "pipe":
            if (!checkChild(def.in)) checkChild(def.out);
            break;
          case "lazy": {
            const target = ctx.analysis.lazyTargets.get(node);
            if (target === undefined) result = true;
            else checkChild(target);
            break;
          }
        }
      }
      if (result || !hitCycle) {
        ctx.getterDefaultsCache.set(node, result);
      } else {
        visitedFalseInCall.add(node);
      }
      return { result, hitCycle };
    } finally {
      active.delete(node);
    }
  }

  return visit(schema).result;
}

function canProbeGetterDefaults(ctx: EmitCtx, schema: unknown): boolean {
  if (schema === null || typeof schema !== "object") return true;
  const cached = ctx.canProbeCache.get(schema);
  if (cached !== undefined) return cached;

  const active = new Set<unknown>();

  function visit(node: unknown): { ok: boolean; hitCycle: boolean } {
    if (!hasGetterDefaults(ctx, node)) {
      if (node !== null && typeof node === "object") {
        ctx.canProbeCache.set(node, true);
      }
      return { ok: true, hitCycle: false };
    }
    if (node === null || typeof node !== "object") {
      return { ok: false, hitCycle: false };
    }
    const memo = ctx.canProbeCache.get(node);
    if (memo !== undefined) return { ok: memo, hitCycle: false };
    if (active.has(node)) return { ok: false, hitCycle: true };

    active.add(node);
    try {
      const def = zodDef(node);
      const checks = def.checks;
      if (Array.isArray(checks)) {
        for (const check of checks) {
          const cdef = zodDef(check);
          if (
            cdef.check === "property" && cdef.schema &&
            hasGetterDefaults(ctx, cdef.schema)
          ) {
            ctx.canProbeCache.set(node, false);
            return { ok: false, hitCycle: false };
          }
          if (cdef.check === "properties") {
            const entries = ctx.analysis.propertiesSnapshots.get(check);
            if (!entries) {
              ctx.canProbeCache.set(node, false);
              return { ok: false, hitCycle: false };
            }
            for (const [, propSchema] of entries) {
              if (hasGetterDefaults(ctx, propSchema)) {
                ctx.canProbeCache.set(node, false);
                return { ok: false, hitCycle: false };
              }
            }
          }
        }
      }
      let res: { ok: boolean; hitCycle: boolean };
      switch (def.type) {
        case "default": {
          const info = zodDefaultInfo(node);
          if (
            info && !info.isDataProp &&
            mayOutputUndefined(def.innerType, new Set())
          ) {
            res = { ok: false, hitCycle: false };
          } else {
            res = visit(def.innerType);
          }
          break;
        }
        case "prefault":
        case "optional":
        case "nullable":
        case "readonly":
        case "nonoptional":
        case "success":
          res = visit(def.innerType);
          break;
        case "object": {
          const snap = ctx.analysis.shapeSnapshots.get(node);
          if (
            !snap || snap.hasProtoKey ||
            (def.catchall && hasGetterDefaults(ctx, def.catchall))
          ) {
            res = { ok: false, hitCycle: false };
            break;
          }
          res = { ok: true, hitCycle: false };
          for (const field of snap.fields.values()) {
            const r = visit(field);
            if (!r.ok) {
              res = r;
              break;
            }
          }
          break;
        }
        case "array":
          res = visit(def.element);
          break;
        default:
          res = { ok: false, hitCycle: false };
          break;
      }
      if (res.ok || !res.hitCycle) {
        ctx.canProbeCache.set(node, res.ok);
      }
      return res;
    } finally {
      active.delete(node);
    }
  }

  return visit(schema).ok;
}

function isStrictObjectOrConstrainedRecord(
  ctx: EmitCtx,
  schema: unknown,
  seen = new Set<unknown>(),
): boolean {
  if (schema === null || typeof schema !== "object") return false;
  if (seen.has(schema)) return false;
  seen.add(schema);
  const def = zodDef(schema);
  switch (def.type) {
    case "object":
      return def.catchall !== undefined && zodType(def.catchall) === "never";
    case "record":
      return def.mode !== "loose";
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "catch":
    case "readonly":
    case "nonoptional":
      return isStrictObjectOrConstrainedRecord(ctx, def.innerType, seen);
    case "pipe":
      return isStrictObjectOrConstrainedRecord(ctx, def.in, seen) ||
        isStrictObjectOrConstrainedRecord(ctx, def.out, seen);
    case "lazy": {
      const target = ctx.analysis.lazyTargets.get(schema);
      return target
        ? isStrictObjectOrConstrainedRecord(ctx, target, seen)
        : true;
    }
    case "intersection":
      return isStrictObjectOrConstrainedRecord(ctx, def.left, seen) ||
        isStrictObjectOrConstrainedRecord(ctx, def.right, seen);
    case "union":
      return Array.isArray(def.options) &&
        def.options.some((o) =>
          isStrictObjectOrConstrainedRecord(ctx, o, seen)
        );
    default:
      return false;
  }
}

function compileToFn(rootSchema: z.ZodType): (input: unknown) => unknown {
  const analysis = analyzeGraph(rootSchema);
  const hasCycles = analysis.cycleTargets.size > 0;
  const ctx: EmitCtx = {
    analysis,
    hasCycles,
    constants: new Map(),
    constByValue: new Map(),
    constantCounter: 0,
    varCounter: 0,
    fnCounter: 0,
    schemaFns: new Map(),
    probeFns: new Map(),
    getterDefaultsCache: new Map(),
    canProbeCache: new Map(),
    fnDefs: [],
  };

  function emitDefaultProbeBody(
    lines: string[],
    schema: unknown,
    accessor: string,
    inOwnFn = false,
  ): void {
    if (!hasGetterDefaults(ctx, schema)) return;
    if (
      !inOwnFn && zodType(schema) === "object" &&
      (ctx.analysis.counts.get(schema) ?? 0) > 1
    ) {
      const fnName = ensureDefaultProbe(schema);
      lines.push(`${fnName}(${accessor});`);
      return;
    }
    const def = zodDef(schema);
    switch (def.type) {
      case "default": {
        const info = zodDefaultInfo(schema);
        const innerHas = hasGetterDefaults(ctx, def.innerType);
        if (info && !info.isDataProp) {
          const fnConst = addConst(ctx, info.getter);
          if (!innerHas) {
            lines.push(`if (${accessor} === undefined) ${fnConst}();`);
          } else {
            lines.push(
              `if (${accessor} === undefined) { ${fnConst}(); } else {`,
            );
            emitDefaultProbeBody(lines, def.innerType, accessor);
            lines.push(`}`);
          }
        } else if (innerHas) {
          lines.push(`if (${accessor} !== undefined) {`);
          emitDefaultProbeBody(lines, def.innerType, accessor);
          lines.push(`}`);
        }
        break;
      }
      case "prefault": {
        const info = zodDefaultInfo(schema);
        const innerHas = hasGetterDefaults(ctx, def.innerType);
        if (info && !info.isDataProp) {
          const fnConst = addConst(ctx, info.getter);
          if (!innerHas) {
            lines.push(`if (${accessor} === undefined) ${fnConst}();`);
          } else {
            const pv = freshVar(ctx, "pv");
            lines.push(
              `const ${pv} = ${accessor} === undefined ? ${fnConst}() : ${accessor};`,
            );
            emitDefaultProbeBody(lines, def.innerType, pv);
          }
        } else if (innerHas) {
          if (info) {
            const fnConst = addConst(ctx, info.getter);
            const pv = freshVar(ctx, "pv");
            lines.push(
              `const ${pv} = ${accessor} === undefined ? ${fnConst}() : ${accessor};`,
            );
            emitDefaultProbeBody(lines, def.innerType, pv);
          } else {
            emitDefaultProbeBody(lines, def.innerType, accessor);
          }
        }
        break;
      }
      case "optional": {
        if (
          isExactOptional(schema) || zodOptIn(def.innerType) === "defaulted"
        ) {
          emitDefaultProbeBody(lines, def.innerType, accessor);
        } else {
          lines.push(`if (${accessor} !== undefined) {`);
          emitDefaultProbeBody(lines, def.innerType, accessor);
          lines.push(`}`);
        }
        break;
      }
      case "nullable": {
        lines.push(`if (${accessor} !== null) {`);
        emitDefaultProbeBody(lines, def.innerType, accessor);
        lines.push(`}`);
        break;
      }
      case "readonly":
      case "nonoptional":
      case "success":
        emitDefaultProbeBody(lines, def.innerType, accessor);
        break;
      case "object": {
        const snap = ctx.analysis.shapeSnapshots.get(schema);
        if (!snap) return;
        const fieldsWithDefaults: [string | symbol, unknown][] = [];
        for (const k of snap.allKeys) {
          const f = snap.fields.get(k);
          if (hasGetterDefaults(ctx, f)) fieldsWithDefaults.push([k, f]);
        }
        if (fieldsWithDefaults.length === 0) return;
        lines.push(
          `if (typeof ${accessor} === "object" && ${accessor} !== null && !Array.isArray(${accessor})) {`,
        );
        for (const [k, f] of fieldsWithDefaults) {
          const kx = typeof k === "symbol" ? addConst(ctx, k) : esc(k);
          const fv = freshVar(ctx, "pf");
          lines.push(`const ${fv} = ${accessor}[${kx}];`);
          emitDefaultProbeBody(lines, f, fv);
        }
        lines.push(`}`);
        break;
      }
      case "array": {
        const iv = freshVar(ctx, "pi");
        const ev = freshVar(ctx, "pe");
        lines.push(`if (Array.isArray(${accessor})) {`);
        lines.push(
          `for (let ${iv} = 0; ${iv} < ${accessor}.length; ${iv}++) {`,
        );
        lines.push(`const ${ev} = ${accessor}[${iv}];`);
        emitDefaultProbeBody(lines, def.element, ev);
        lines.push(`}`);
        lines.push(`}`);
        break;
      }
    }
  }

  function ensureDefaultProbe(schema: unknown): string {
    const existing = ctx.probeFns.get(schema);
    if (existing !== undefined) return existing;
    const fnName = `dp${ctx.fnCounter++}`;
    ctx.probeFns.set(schema, fnName);
    const body: string[] = [];
    emitDefaultProbeBody(body, schema, "x", true);
    ctx.fnDefs.push(`function ${fnName}(x) {\n${body.join("\n")}\n}`);
    return fnName;
  }

  function helperCall(
    fnName: string,
    accessor: string,
    depthExpr: string,
  ): string {
    return ctx.hasCycles
      ? `${fnName}(${accessor}, ${depthExpr}, stk)`
      : `${fnName}(${accessor})`;
  }

  function ensureHelper(schema: unknown): string {
    const existing = ctx.schemaFns.get(schema);
    if (existing !== undefined) return existing;
    const fnId = ctx.fnCounter++;
    const fnName = `fn${fnId}`;
    ctx.schemaFns.set(schema, fnName);

    const body: string[] = [];
    const isCycleEntry = ctx.analysis.cycleTargets.has(schema);
    const nextDepth = isCycleEntry ? "d + 1" : "d";
    if (isCycleEntry) {
      // Track interleaved `[fnId, x]` ancestor pairs so two distinct cyclic
      // helpers inspecting the same object (e.g. a union and its branch) do not
      // trigger false BAILOUT while any true `(fnId, x)` cycle bails at depth 1.
      body.push(`if (d > ${MAX_RUNTIME_DEPTH}) throw BAILOUT;`);
      body.push(
        `if (typeof x === "object" && x !== null) { const _end = d * 2; for (let _s = 0; _s < _end; _s += 2) { if (stk[_s + 1] === x && stk[_s] === ${fnId}) throw BAILOUT; } stk[_end] = ${fnId}; stk[_end + 1] = x; } else { stk[d * 2] = -1; }`,
      );
    }

    const outExpr = emitChild(body, schema, "x", nextDepth, true);
    body.push(`return ${outExpr};`);

    const params = ctx.hasCycles ? "x, d, stk" : "x";
    ctx.fnDefs.push(`function ${fnName}(${params}) {\n${body.join("\n")}\n}`);
    return fnName;
  }

  function emitIsland(
    lines: string[],
    schema: unknown,
    accessor: string,
  ): string {
    const schemaConst = addConst(ctx, schema);
    const islandConst = addConst(ctx, runIsland);
    const outVar = freshVar(ctx, "isl");
    lines.push(
      `const ${outVar} = ${islandConst}(${schemaConst}, ${accessor});`,
    );
    lines.push(`if (${outVar} === INVALID) return INVALID;`);
    return outVar;
  }

  function emitChild(
    lines: string[],
    schema: unknown,
    accessor: string,
    depthExpr: string,
    inOwnFn = false,
  ): string {
    if (!inOwnFn && shouldHoist(ctx, schema)) {
      const fnName = ensureHelper(schema);
      const outVar = freshVar(ctx, "r");
      lines.push(
        `const ${outVar} = ${helperCall(fnName, accessor, depthExpr)};`,
      );
      lines.push(`if (${outVar} === INVALID) return INVALID;`);
      return outVar;
    }

    const savedLines = lines.length;
    const savedConstCount = ctx.constants.size;
    const savedConstCounter = ctx.constantCounter;
    const savedVarCounter = ctx.varCounter;
    const savedFnDefsLen = ctx.fnDefs.length;
    const savedSchemaFnsSize = ctx.schemaFns.size;
    const savedProbeFnsSize = ctx.probeFns.size;
    const savedFnCounter = ctx.fnCounter;
    try {
      return emitNode(lines, schema, accessor, depthExpr);
    } catch (err) {
      if (!(err instanceof CompileRefusedError) || !err.islandable) throw err;
      lines.length = savedLines;
      if (ctx.constants.size > savedConstCount) {
        const trailing = Array.from(ctx.constants.keys()).slice(
          savedConstCount,
        );
        for (const k of trailing) {
          const val = ctx.constants.get(k);
          ctx.constants.delete(k);
          ctx.constByValue.delete(val);
        }
      }
      if (ctx.schemaFns.size > savedSchemaFnsSize) {
        const trailingFns = Array.from(ctx.schemaFns.keys()).slice(
          savedSchemaFnsSize,
        );
        for (const s of trailingFns) ctx.schemaFns.delete(s);
      }
      if (ctx.probeFns.size > savedProbeFnsSize) {
        const trailingProbes = Array.from(ctx.probeFns.keys()).slice(
          savedProbeFnsSize,
        );
        for (const s of trailingProbes) ctx.probeFns.delete(s);
      }
      ctx.fnDefs.length = savedFnDefsLen;
      ctx.fnCounter = savedFnCounter;
      ctx.constantCounter = savedConstCounter;
      ctx.varCounter = savedVarCounter;
      return emitIsland(lines, schema, accessor);
    }
  }

  type KnownDomain = "string" | "array" | "sizable" | "number" | "bigint";

  function emitChecks(
    lines: string[],
    schema: unknown,
    accessor: string,
    depthExpr: string,
    initialDomain?: KnownDomain,
  ): string {
    const checks = zodDef(schema).checks;
    if (!Array.isArray(checks) || checks.length === 0) return accessor;
    let cur = accessor;
    let domain: KnownDomain | undefined = initialDomain;
    for (const check of checks) {
      const cdef = zodDef(check);
      const kind = cdef.check as string | undefined;
      if (typeof cdef.when === "function") {
        const isDefaultWhen = (LENGTH_WHEN_CHECKS.has(kind ?? "") &&
          cdef.when.name === "_whenHasLength") ||
          (SIZE_WHEN_CHECKS.has(kind ?? "") &&
            cdef.when.name === "_whenHasSize");
        if (!isDefaultWhen) {
          throw new CompileRefusedError(`check with custom "when"`);
        }
      }
      switch (kind) {
        case "greater_than": {
          // Negate positive comparison so IEEE-754 NaN / non-numeric values reject!
          const op = cdef.inclusive ? ">=" : ">";
          lines.push(
            `if (!(${cur} ${op} ${
              comparisonOperand(ctx, cdef.value)
            })) return INVALID;`,
          );
          break;
        }
        case "less_than": {
          const op = cdef.inclusive ? "<=" : "<";
          lines.push(
            `if (!(${cur} ${op} ${
              comparisonOperand(ctx, cdef.value)
            })) return INVALID;`,
          );
          break;
        }
        case "multiple_of": {
          if (typeof cdef.value === "bigint") {
            if (domain !== "bigint" || cdef.value === 0n) {
              throw new CompileRefusedError("unsupported bigint multiple_of");
            }
            lines.push(`if (${cur} % ${cdef.value}n !== 0n) return INVALID;`);
          } else if (
            typeof cdef.value === "number" && Number.isFinite(cdef.value) &&
            cdef.value !== 0
          ) {
            if (domain !== "number" || !zodFloatSafeRemainder) {
              throw new CompileRefusedError("unsupported float multiple_of");
            }
            const remConst = addConst(ctx, zodFloatSafeRemainder);
            lines.push(
              `if (${remConst}(${cur}, ${cdef.value}) !== 0) return INVALID;`,
            );
          } else {
            throw new CompileRefusedError("unsupported multiple_of bound");
          }
          break;
        }
        case "number_format":
          emitNumberFormatCheck(lines, cdef.format as string | undefined, cur);
          break;
        case "bigint_format":
          emitBigIntFormatCheck(lines, cdef.format as string | undefined, cur);
          break;
        case "min_length": {
          const min = numericOperand(cdef.minimum, "min_length");
          const minNum = cdef.minimum as number;
          const knownHasLen = domain === "string" || domain === "array";
          if (!knownHasLen) {
            lines.push(`if (${cur} != null && ${cur}.length !== undefined) {`);
          }
          if (minNum <= 1) {
            // Only strings/arrays are guaranteed non-negative integer `.length`;
            // negate `>=` so `NaN` / non-numeric / negative `.length` reject.
            if (!(minNum === 0 && knownHasLen)) {
              lines.push(`if (!(${cur}.length >= ${min})) return INVALID;`);
            }
          } else {
            const len = emitCodePointLengthVar(
              lines,
              cur,
              `${cur}.length >= ${min} && ${cur}.length < ${minNum * 2}`,
              domain === "string",
            );
            lines.push(`if (!(${len} >= ${min})) return INVALID;`);
          }
          if (!knownHasLen) lines.push(`}`);
          break;
        }
        case "max_length": {
          const max = numericOperand(cdef.maximum, "max_length");
          const knownHasLen = domain === "string" || domain === "array";
          if (!knownHasLen) {
            lines.push(`if (${cur} != null && ${cur}.length !== undefined) {`);
          }
          const len = emitCodePointLengthVar(
            lines,
            cur,
            `${cur}.length > ${max}`,
            domain === "string",
          );
          lines.push(`if (!(${len} <= ${max})) return INVALID;`);
          if (!knownHasLen) lines.push(`}`);
          break;
        }
        case "length_equals": {
          const exact = numericOperand(cdef.length, "length_equals");
          const exactNum = cdef.length as number;
          const knownHasLen = domain === "string" || domain === "array";
          if (!knownHasLen) {
            lines.push(`if (${cur} != null && ${cur}.length !== undefined) {`);
          }
          if (exactNum === 0) {
            lines.push(`if (${cur}.length !== 0) return INVALID;`);
          } else {
            const len = emitCodePointLengthVar(
              lines,
              cur,
              `${cur}.length >= ${exact} && ${cur}.length <= ${exactNum * 2}`,
              domain === "string",
            );
            lines.push(`if (${len} !== ${exact}) return INVALID;`);
          }
          if (!knownHasLen) lines.push(`}`);
          break;
        }
        case "min_size": {
          const bound = numericOperand(cdef.minimum, "min_size");
          if (domain === "sizable") {
            lines.push(`if (!(${cur}.size >= ${bound})) return INVALID;`);
          } else {
            lines.push(
              `if (${cur} != null && ${cur}.size !== undefined && !(${cur}.size >= ${bound})) return INVALID;`,
            );
          }
          break;
        }
        case "max_size": {
          const bound = numericOperand(cdef.maximum, "max_size");
          if (domain === "sizable") {
            lines.push(`if (!(${cur}.size <= ${bound})) return INVALID;`);
          } else {
            lines.push(
              `if (${cur} != null && ${cur}.size !== undefined && !(${cur}.size <= ${bound})) return INVALID;`,
            );
          }
          break;
        }
        case "size_equals": {
          const bound = numericOperand(cdef.size, "size_equals");
          if (domain === "sizable") {
            lines.push(`if (${cur}.size !== ${bound}) return INVALID;`);
          } else {
            lines.push(
              `if (${cur} != null && ${cur}.size !== undefined && ${cur}.size !== ${bound}) return INVALID;`,
            );
          }
          break;
        }
        case "mime_type": {
          const mimes = cdef.mime;
          if (Array.isArray(mimes) && mimes.length > 0) {
            const setConst = addConst(ctx, new Set(mimes));
            lines.push(`if (!${setConst}.has(${cur}.type)) return INVALID;`);
          }
          break;
        }
        case "string_format":
          cur = emitStringFormatCheck(lines, cdef, cur);
          break;
        case "overwrite": {
          const tx = cdef.tx;
          if (typeof tx !== "function" || isAsyncFunction(tx)) {
            throw new CompileRefusedError("unsupported overwrite transform");
          }
          const txConst = addConst(ctx, tx);
          const nextVar = freshVar(ctx, "ow");
          lines.push(`const ${nextVar} = ${txConst}(${cur});`);
          cur = nextVar;
          domain = undefined;
          break;
        }
        case "custom":
          cur = emitCustomRefineCheck(lines, check, cdef, cur);
          if (typeof cdef.fn !== "function") domain = undefined;
          break;
        case "property": {
          const prop = cdef.property;
          const propSchema = cdef.schema;
          if (
            (typeof prop !== "string" && typeof prop !== "symbol") ||
            !propSchema
          ) {
            throw new CompileRefusedError("unsupported property check");
          }
          const keyExpr = typeof prop === "symbol"
            ? addConst(ctx, prop)
            : esc(prop);
          const propVar = freshVar(ctx, "pr");
          lines.push(`const ${propVar} = ${cur}[${keyExpr}];`);
          emitChild(lines, propSchema, propVar, depthExpr);
          break;
        }
        case "properties": {
          const entries = ctx.analysis.propertiesSnapshots.get(check);
          if (!entries) {
            throw new CompileRefusedError("unsupported properties check");
          }
          lines.push(`if (${cur} == null) return INVALID;`);
          for (const [key, propSchema] of entries) {
            const keyExpr = typeof key === "symbol"
              ? addConst(ctx, key)
              : esc(key);
            const propVar = freshVar(ctx, "pr");
            lines.push(`const ${propVar} = ${cur}[${keyExpr}];`);
            emitChild(lines, propSchema, propVar, depthExpr);
          }
          break;
        }
        default:
          throw new CompileRefusedError(`check type ${String(kind)}`);
      }
    }
    return cur;
  }

  function emitCodePointLengthVar(
    lines: string[],
    accessor: string,
    inDoubt: string,
    knownString: boolean,
  ): string {
    if (!zodCodePointLength) {
      throw new CompileRefusedError("missing codePointLength helper");
    }
    const cpConst = addConst(ctx, zodCodePointLength);
    const v = freshVar(ctx, "len");
    const cond = knownString
      ? inDoubt
      : `typeof ${accessor} === "string" && ${inDoubt}`;
    lines.push(
      `const ${v} = ${cond} ? ${cpConst}(${accessor}) : ${accessor}.length;`,
    );
    return v;
  }

  function emitNumberFormatCheck(
    lines: string[],
    format: string | undefined,
    accessor: string,
  ): void {
    switch (format) {
      case "safeint":
        lines.push(`if (!Number.isSafeInteger(${accessor})) return INVALID;`);
        break;
      case "int32":
        lines.push(
          `if (!Number.isInteger(${accessor}) || ${accessor} < -2147483648 || ${accessor} > 2147483647) return INVALID;`,
        );
        break;
      case "uint32":
        lines.push(
          `if (!Number.isInteger(${accessor}) || ${accessor} < 0 || ${accessor} > 4294967295) return INVALID;`,
        );
        break;
      case "float32":
        lines.push(
          `if (!Number.isFinite(${accessor}) || ${accessor} < -3.4028234663852886e38 || ${accessor} > 3.4028234663852886e38) return INVALID;`,
        );
        break;
      case "float64":
        lines.push(`if (!Number.isFinite(${accessor})) return INVALID;`);
        break;
      default:
        throw new CompileRefusedError(`number format ${String(format)}`);
    }
  }

  function emitBigIntFormatCheck(
    lines: string[],
    format: string | undefined,
    accessor: string,
  ): void {
    if (!format) return;
    switch (format) {
      case "int64":
        lines.push(
          `if (${accessor} < -9223372036854775808n || ${accessor} > 9223372036854775807n) return INVALID;`,
        );
        break;
      case "uint64":
        lines.push(
          `if (${accessor} < 0n || ${accessor} > 18446744073709551615n) return INVALID;`,
        );
        break;
      default:
        throw new CompileRefusedError(`bigint format ${format}`);
    }
  }

  function emitCustomRefineCheck(
    lines: string[],
    check: unknown,
    cdef: Record<string, unknown>,
    accessor: string,
  ): string {
    if (typeof cdef.fn === "function") {
      if (isAsyncFunction(cdef.fn)) {
        throw new CompileRefusedError("async refine predicate");
      }
      const fnConst = addConst(ctx, cdef.fn);
      const asyncConst = addConst(ctx, throwAsync);
      const resVar = freshVar(ctx, "rf");
      lines.push(`const ${resVar} = ${fnConst}(${accessor});`);
      lines.push(`if (${resVar} instanceof Promise) ${asyncConst}();`);
      lines.push(`if (!${resVar}) return INVALID;`);
      return accessor;
    }
    const checkFn = zodCheckFn(check);
    if (checkFn) {
      if (isAsyncFunction(checkFn)) {
        throw new CompileRefusedError("async superRefine check");
      }
      const chkConst = addConst(ctx, checkFn);
      const payloadConst = addConst(ctx, TransformPayload);
      const asyncConst = addConst(ctx, throwAsync);
      const pVar = freshVar(ctx, "sp");
      const rVar = freshVar(ctx, "sr");
      lines.push(`const ${pVar} = new ${payloadConst}(${accessor});`);
      lines.push(`const ${rVar} = ${chkConst}(${pVar});`);
      lines.push(`if (${rVar} instanceof Promise) ${asyncConst}();`);
      lines.push(`if (${pVar}.issues.length !== 0) return INVALID;`);
      return `${pVar}.value`;
    }
    throw new CompileRefusedError("custom check without fn or check");
  }

  function emitStringFormatCheck(
    lines: string[],
    def: Record<string, unknown>,
    accessor: string,
  ): string {
    const fmt = def.format as string | undefined;

    // 1. Custom `z.stringFormat(name, fn)` predicate ALWAYS takes precedence
    // over built-in format names (`url`, `jwt`, `base64`, `includes`, ...).
    if (typeof def.fn === "function") {
      if (isAsyncFunction(def.fn)) {
        throw new CompileRefusedError(`async string format ${String(fmt)}`);
      }
      const fnConst = addConst(ctx, def.fn);
      const asyncConst = addConst(ctx, throwAsync);
      const resVar = freshVar(ctx, "sf");
      lines.push(`const ${resVar} = ${fnConst}(${accessor});`);
      lines.push(`if (${resVar} instanceof Promise) ${asyncConst}();`);
      lines.push(`if (!${resVar}) return INVALID;`);
      return accessor;
    }

    // 2. URL formats transform the string (trim/strip/normalize) — thread output.
    if (
      fmt === "url" || fmt === "httpurl" || def.normalize ||
      def.hostname !== undefined || def.protocol !== undefined
    ) {
      const validateURL = zodFormatFns.validateURL;
      const stripTabAndNewline = zodFormatFns.stripTabAndNewline;
      if (!validateURL || !stripTabAndNewline) {
        throw new CompileRefusedError("missing URL format helpers");
      }
      if (def.hostname !== undefined && !zodFormatFns.urlHostnameOk) {
        throw new CompileRefusedError("missing urlHostnameOk helper");
      }
      if (def.protocol !== undefined && !zodFormatFns.urlProtocolOk) {
        throw new CompileRefusedError("missing urlProtocolOk helper");
      }
      const parseConst = addConst(ctx, validateURL);
      const defConst = addConst(ctx, def);
      const trimVar = freshVar(ctx, "ut");
      const urlVar = freshVar(ctx, "uu");
      lines.push(`const ${trimVar} = ${accessor}.trim();`);
      lines.push(`const ${urlVar} = ${parseConst}(${trimVar}, ${defConst});`);
      lines.push(`if (typeof ${urlVar} === "number") return INVALID;`);
      if (def.hostname !== undefined) {
        const hostConst = addConst(ctx, zodFormatFns.urlHostnameOk!);
        lines.push(
          `if (!${hostConst}(${urlVar}, ${defConst}.hostname)) return INVALID;`,
        );
      }
      if (def.protocol !== undefined) {
        const protoConst = addConst(ctx, zodFormatFns.urlProtocolOk!);
        lines.push(
          `if (!${protoConst}(${urlVar}, ${defConst}.protocol)) return INVALID;`,
        );
      }
      const outVar = freshVar(ctx, "uo");
      if (def.normalize) {
        lines.push(`const ${outVar} = ${urlVar}.href;`);
      } else {
        const stripConst = addConst(ctx, stripTabAndNewline);
        lines.push(`const ${outVar} = ${stripConst}(${trimVar});`);
      }
      return outVar;
    }

    // 3. Supplemental runtime validators (shape-only pattern is not sufficient).
    if (
      fmt === "base64" || fmt === "base64url" || fmt === "ipv6" ||
      fmt === "cidrv6" || fmt === "credit_card" || fmt === "iban"
    ) {
      const fn = zodFormatFns[fmt];
      if (!fn) throw new CompileRefusedError(`missing validator for ${fmt}`);
      const fnConst = addConst(ctx, fn);
      lines.push(`if (!${fnConst}(${accessor})) return INVALID;`);
      return accessor;
    }
    if (fmt === "jwt") {
      if (!zodFormatFns.jwt) {
        throw new CompileRefusedError("missing isValidJWT");
      }
      const fnConst = addConst(ctx, zodFormatFns.jwt);
      const algConst = addConst(ctx, def.alg ?? null);
      lines.push(`if (!${fnConst}(${accessor}, ${algConst})) return INVALID;`);
      return accessor;
    }

    // 4. Substring checks via native JS string methods (exact parity with
    // `$ZodCheckIncludes`/`StartsWith`/`EndsWith`, avoiding regex position/newline bugs).
    if (fmt === "includes") {
      if (typeof def.includes !== "string") {
        throw new CompileRefusedError("includes without string operand");
      }
      const pos = def.position;
      if (typeof pos === "number") {
        if (!Number.isFinite(pos)) {
          throw new CompileRefusedError("non-finite includes position");
        }
        lines.push(
          `if (!${accessor}.includes(${
            esc(def.includes)
          }, ${pos})) return INVALID;`,
        );
      } else {
        lines.push(
          `if (!${accessor}.includes(${esc(def.includes)})) return INVALID;`,
        );
      }
      return accessor;
    }
    if (fmt === "starts_with") {
      if (typeof def.prefix !== "string") {
        throw new CompileRefusedError("starts_with without string prefix");
      }
      lines.push(
        `if (!${accessor}.startsWith(${esc(def.prefix)})) return INVALID;`,
      );
      return accessor;
    }
    if (fmt === "ends_with") {
      if (typeof def.suffix !== "string") {
        throw new CompileRefusedError("ends_with without string suffix");
      }
      lines.push(
        `if (!${accessor}.endsWith(${esc(def.suffix)})) return INVALID;`,
      );
      return accessor;
    }

    // 5. Built-in formats whose `def.pattern` IS the complete check (including
    // Zod's ASCII `/^[^A-Z]*$/` & `/^[^a-z]*$/` for `lowercase`/`uppercase`).
    if (
      fmt !== undefined && PATTERN_IS_COMPLETE.has(fmt) &&
      def.pattern instanceof RegExp
    ) {
      const patConst = addConst(ctx, def.pattern);
      lines.push(`${patConst}.lastIndex = 0;`);
      lines.push(`if (!${patConst}.test(${accessor})) return INVALID;`);
      return accessor;
    }

    throw new CompileRefusedError(`string format ${String(fmt)}`);
  }

  function emitSizeGates(
    lines: string[],
    schema: unknown,
    sizeExpr: string,
    domain: "length" | "size",
  ): void {
    for (const [max] of zodSizeCaps(schema, domain)) {
      lines.push(`if (${sizeExpr} > ${max}) return INVALID;`);
    }
  }

  function emitOwnKeys(
    lines: string[],
    accessor: string,
    kVar: string,
    emitBody: (d: string[]) => void,
    onSymbol?: string,
  ): void {
    const isEnumConst = addConst(ctx, Object.prototype.propertyIsEnumerable);
    const symsVar = freshVar(ctx, "sy");
    const keysVar = freshVar(ctx, "ks");
    const iVar = freshVar(ctx, "i");
    lines.push(`const ${symsVar} = Object.getOwnPropertySymbols(${accessor});`);
    lines.push(`const ${keysVar} = Object.getOwnPropertyNames(${accessor});`);
    lines.push(
      `for (let ${iVar} = 0; ${iVar} < ${keysVar}.length; ${iVar}++) {`,
    );
    lines.push(`const ${kVar} = ${keysVar}[${iVar}];`);
    lines.push(
      `if (${kVar} === "__proto__" || !${isEnumConst}.call(${accessor}, ${kVar})) continue;`,
    );
    emitBody(lines);
    lines.push(`}`);
    lines.push(
      `for (let ${iVar} = 0; ${iVar} < ${symsVar}.length; ${iVar}++) {`,
    );
    lines.push(`const ${kVar} = ${symsVar}[${iVar}];`);
    lines.push(`if (!${isEnumConst}.call(${accessor}, ${kVar})) continue;`);
    if (onSymbol !== undefined) {
      lines.push(onSymbol);
    } else {
      emitBody(lines);
    }
    lines.push(`}`);
  }

  function findImplicitTaggedUnion(
    options: readonly unknown[],
  ): {
    readonly key: string;
    readonly branches:
      readonly (readonly [string | number | boolean | null, unknown])[];
    readonly trailingPreprocess?: unknown | undefined;
    readonly trailingLiteral?: string | number | boolean | null | undefined;
  } | null {
    if (options.length < 2) return null;

    // Arms 0..k-1 must be direct callback-free ZodObjects; at most one trailing
    // arm (last option) may be a `pipe(transform, ZodObject)` (e.g. z.preprocess).
    const shapes: ObjectShapeSnapshot[] = [];
    let hasTrailingPreprocess = false;
    for (let i = 0; i < options.length; i++) {
      const opt = options[i]!;
      const odef = zodDef(opt);
      if (odef.coerce) return null;
      if (odef.type === "object") {
        const snap = ctx.analysis.shapeSnapshots.get(opt);
        if (!snap || snap.hasProtoKey) return null;
        if (hasUserCallbacksOrIntersection(ctx, opt, true)) return null;
        if (!canProbeGetterDefaults(ctx, opt)) return null;
        shapes.push(snap);
      } else if (
        i === options.length - 1 &&
        odef.type === "pipe" &&
        zodType(odef.in) === "transform" &&
        zodType(odef.out) === "object" &&
        !zodDef(odef.out).coerce
      ) {
        const snap = ctx.analysis.shapeSnapshots.get(odef.out);
        if (!snap || snap.hasProtoKey) return null;
        hasTrailingPreprocess = true;
        shapes.push(snap);
      } else {
        return null;
      }
    }

    const firstSnap = shapes[0]!;
    for (const key of firstSnap.stringKeys) {
      const seen = new Set<unknown>();
      const branches: [string | number | boolean | null, unknown][] = [];
      let trailingLiteral: string | number | boolean | null | undefined;
      let valid = true;
      for (let i = 0; i < options.length; i++) {
        const field = shapes[i]!.fields.get(key);
        if (!field || zodType(field) !== "literal") {
          valid = false;
          break;
        }
        const fdef = zodDef(field);
        if (Array.isArray(fdef.checks) && fdef.checks.length > 0) {
          valid = false;
          break;
        }
        const vals = fdef.values;
        if (!Array.isArray(vals) || vals.length !== 1) {
          valid = false;
          break;
        }
        const lit = vals[0];
        if (
          (typeof lit !== "string" && typeof lit !== "number" &&
            typeof lit !== "boolean" && lit !== null) ||
          (typeof lit === "number" && Number.isNaN(lit)) ||
          seen.has(lit)
        ) {
          valid = false;
          break;
        }
        seen.add(lit);
        if (hasTrailingPreprocess && i === options.length - 1) {
          trailingLiteral = lit;
        } else {
          branches.push([lit, options[i]!]);
        }
      }
      if (valid) {
        return {
          key,
          branches,
          trailingPreprocess: hasTrailingPreprocess
            ? options[options.length - 1]
            : undefined,
          trailingLiteral,
        };
      }
    }
    return null;
  }

  function emitNode(
    lines: string[],
    schema: unknown,
    accessor: string,
    depthExpr: string,
  ): string {
    const def = zodDef(schema);
    const type = def.type as string | undefined;
    if (def.coerce) {
      throw new CompileRefusedError(`coercion (${String(type)})`);
    }

    let typeAccessor: string;
    let knownDomain: KnownDomain | undefined;

    switch (type) {
      case "string": {
        knownDomain = "string";
        lines.push(`if (typeof ${accessor} !== "string") return INVALID;`);
        if (def.format !== undefined) {
          if (typeof def.when === "function") {
            throw new CompileRefusedError("string format with custom when");
          }
          typeAccessor = emitStringFormatCheck(lines, def, accessor);
        } else {
          typeAccessor = accessor;
        }
        break;
      }
      case "number": {
        knownDomain = "number";
        lines.push(
          `if (typeof ${accessor} !== "number" || !Number.isFinite(${accessor})) return INVALID;`,
        );
        if (def.check === "number_format" && typeof def.format === "string") {
          emitNumberFormatCheck(lines, def.format, accessor);
        }
        typeAccessor = accessor;
        break;
      }
      case "boolean":
        lines.push(`if (typeof ${accessor} !== "boolean") return INVALID;`);
        typeAccessor = accessor;
        break;
      case "bigint": {
        knownDomain = "bigint";
        lines.push(`if (typeof ${accessor} !== "bigint") return INVALID;`);
        if (typeof def.format === "string") {
          emitBigIntFormatCheck(lines, def.format, accessor);
        }
        typeAccessor = accessor;
        break;
      }
      case "symbol":
        lines.push(`if (typeof ${accessor} !== "symbol") return INVALID;`);
        typeAccessor = accessor;
        break;
      case "undefined":
      case "void":
        lines.push(`if (${accessor} !== undefined) return INVALID;`);
        typeAccessor = accessor;
        break;
      case "null":
        lines.push(`if (${accessor} !== null) return INVALID;`);
        typeAccessor = accessor;
        break;
      case "nan":
        lines.push(
          `if (typeof ${accessor} !== "number" || !Number.isNaN(${accessor})) return INVALID;`,
        );
        typeAccessor = accessor;
        break;
      case "never":
        lines.push(`return INVALID;`);
        typeAccessor = accessor;
        break;
      case "any":
      case "unknown":
        typeAccessor = accessor;
        break;
      case "date":
        lines.push(
          `if (!(${accessor} instanceof Date) || Number.isNaN(${accessor}.getTime())) return INVALID;`,
        );
        typeAccessor = accessor;
        break;
      case "file":
        lines.push(
          `if (typeof File === "undefined" || !(${accessor} instanceof File)) return INVALID;`,
        );
        typeAccessor = accessor;
        break;
      case "template_literal": {
        knownDomain = "string";
        lines.push(`if (typeof ${accessor} !== "string") return INVALID;`);
        const pat = zodPattern(schema);
        if (pat) {
          const patConst = addConst(ctx, pat);
          lines.push(`${patConst}.lastIndex = 0;`);
          lines.push(`if (!${patConst}.test(${accessor})) return INVALID;`);
        }
        typeAccessor = accessor;
        break;
      }
      case "literal": {
        const vals = def.values;
        if (!Array.isArray(vals)) {
          throw new CompileRefusedError("literal without values");
        }
        if (
          vals.length !== 1 ||
          (typeof vals[0] === "number" && Number.isNaN(vals[0]))
        ) {
          const setConst = addConst(ctx, new Set(vals));
          lines.push(`if (!${setConst}.has(${accessor})) return INVALID;`);
        } else {
          const v = vals[0];
          if (typeof v === "string") {
            lines.push(`if (${accessor} !== ${esc(v)}) return INVALID;`);
          } else if (typeof v === "number" || typeof v === "boolean") {
            lines.push(`if (${accessor} !== ${v}) return INVALID;`);
          } else if (v === null) {
            lines.push(`if (${accessor} !== null) return INVALID;`);
          } else if (v === undefined) {
            lines.push(`if (${accessor} !== undefined) return INVALID;`);
          } else if (typeof v === "bigint") {
            lines.push(`if (${accessor} !== ${v}n) return INVALID;`);
          } else {
            throw new CompileRefusedError(`literal type ${typeof v}`);
          }
        }
        typeAccessor = accessor;
        break;
      }
      case "enum": {
        const values = zodValues(schema);
        if (!values) {
          throw new CompileRefusedError("enum without values");
        }
        const setConst = addConst(ctx, values);
        lines.push(`if (!${setConst}.has(${accessor})) return INVALID;`);
        typeAccessor = accessor;
        break;
      }
      case "optional": {
        if (isExactOptional(schema)) {
          typeAccessor = emitChild(lines, def.innerType, accessor, depthExpr);
        } else if (zodOptIn(def.innerType) === "defaulted") {
          const outVar = freshVar(ctx, "op");
          const brVar = freshVar(ctx, "br");
          lines.push(`let ${outVar};`);
          lines.push(`if (${accessor} === undefined) {`);
          lines.push(`const ${brVar} = (() => {`);
          const innerOut = emitChild(lines, def.innerType, accessor, depthExpr);
          lines.push(`return ${innerOut};`);
          lines.push(`})();`);
          lines.push(`if (${brVar} !== INVALID) ${outVar} = ${brVar};`);
          if (hasUserCallbacksOrIntersection(ctx, def.innerType)) {
            lines.push(`else throw BAILOUT;`);
          }
          lines.push(`} else {`);
          const innerDefOut = emitChild(
            lines,
            def.innerType,
            accessor,
            depthExpr,
          );
          lines.push(`${outVar} = ${innerDefOut};`);
          lines.push(`}`);
          typeAccessor = outVar;
        } else {
          const outVar = freshVar(ctx, "op");
          lines.push(`let ${outVar};`);
          lines.push(`if (${accessor} !== undefined) {`);
          const innerOut = emitChild(lines, def.innerType, accessor, depthExpr);
          lines.push(`${outVar} = ${innerOut};`);
          lines.push(`}`);
          typeAccessor = outVar;
        }
        break;
      }
      case "nullable": {
        const outVar = freshVar(ctx, "nb");
        lines.push(`let ${outVar} = null;`);
        lines.push(`if (${accessor} !== null) {`);
        const innerOut = emitChild(lines, def.innerType, accessor, depthExpr);
        lines.push(`${outVar} = ${innerOut};`);
        lines.push(`}`);
        typeAccessor = outVar;
        break;
      }
      case "default":
      case "prefault": {
        const info = zodDefaultInfo(schema);
        const cloneExpr = (callExpr: string): string => {
          if (!info?.isDataProp) return callExpr;
          if (!zodShallowClone) {
            throw new CompileRefusedError("missing shallowClone helper");
          }
          const cloneConst = addConst(ctx, zodShallowClone);
          return `${cloneConst}(${callExpr})`;
        };
        if (type === "prefault") {
          if (!info) {
            typeAccessor = emitChild(lines, def.innerType, accessor, depthExpr);
          } else {
            const defConst = addConst(ctx, info.getter);
            const inVar = freshVar(ctx, "pf");
            lines.push(`let ${inVar} = ${accessor};`);
            lines.push(
              `if (${accessor} === undefined) ${inVar} = ${
                cloneExpr(`${defConst}()`)
              };`,
            );
            typeAccessor = emitChild(lines, def.innerType, inVar, depthExpr);
          }
        } else if (info) {
          const defConst = addConst(ctx, info.getter);
          const outVar = freshVar(ctx, "df");
          lines.push(`let ${outVar};`);
          lines.push(`if (${accessor} === undefined) {`);
          lines.push(`${outVar} = ${cloneExpr(`${defConst}()`)};`);
          lines.push(`} else {`);
          const innerOut = emitChild(lines, def.innerType, accessor, depthExpr);
          lines.push(
            `${outVar} = ${innerOut} === undefined ? ${
              cloneExpr(`${defConst}()`)
            } : ${innerOut};`,
          );
          lines.push(`}`);
          typeAccessor = outVar;
        } else {
          const outVar = freshVar(ctx, "df");
          lines.push(`let ${outVar};`);
          lines.push(`if (${accessor} !== undefined) {`);
          const innerOut = emitChild(lines, def.innerType, accessor, depthExpr);
          lines.push(`${outVar} = ${innerOut};`);
          lines.push(`}`);
          typeAccessor = outVar;
        }
        break;
      }
      case "nonoptional": {
        const innerOut = emitChild(lines, def.innerType, accessor, depthExpr);
        const outVar = freshVar(ctx, "no");
        lines.push(`const ${outVar} = ${innerOut};`);
        lines.push(`if (${outVar} === undefined) return INVALID;`);
        typeAccessor = outVar;
        break;
      }
      case "readonly": {
        const innerOut = emitChild(lines, def.innerType, accessor, depthExpr);
        const outVar = freshVar(ctx, "ro");
        lines.push(`const ${outVar} = Object.freeze(${innerOut});`);
        typeAccessor = outVar;
        break;
      }
      case "success": {
        emitChild(lines, def.innerType, accessor, depthExpr);
        typeAccessor = "true";
        break;
      }
      case "catch": {
        const catchValue = def.catchValue as
          | ((() => unknown) & Record<string | symbol, unknown>)
          | undefined;
        if (
          typeof catchValue !== "function" ||
          zodConstantCatch === undefined ||
          !catchValue[zodConstantCatch]
        ) {
          // Callback catch reads error context/maps and succeeds on failure, so
          // it cannot be islanded (must fall back whole root to runtime).
          throw new CompileRefusedError(
            "catch with callback requires runtime error context",
            false,
          );
        }
        const outVar = freshVar(ctx, "ct");
        lines.push(`let ${outVar} = (() => {`);
        const innerOut = emitChild(lines, def.innerType, accessor, depthExpr);
        lines.push(`return ${innerOut};`);
        lines.push(`})();`);
        const innerConst = addConst(ctx, def.innerType);
        const catchValConst = addConst(ctx, catchValue);
        const catchHelperConst = addConst(ctx, runCatch);
        lines.push(`if (${outVar} === INVALID) {`);
        lines.push(
          `${outVar} = ${catchHelperConst}(${innerConst}, ${catchValConst}, ${accessor});`,
        );
        lines.push(`}`);
        typeAccessor = outVar;
        break;
      }
      case "array": {
        knownDomain = "array";
        lines.push(`if (!Array.isArray(${accessor})) return INVALID;`);
        emitSizeGates(lines, schema, `${accessor}.length`, "length");
        const outVar = freshVar(ctx, "arr");
        const lenVar = freshVar(ctx, "al");
        const iVar = freshVar(ctx, "i");
        const elVar = freshVar(ctx, "el");
        lines.push(`const ${lenVar} = ${accessor}.length;`);
        lines.push(`const ${outVar} = new Array(${lenVar});`);
        lines.push(`for (let ${iVar} = 0; ${iVar} < ${lenVar}; ${iVar}++) {`);
        lines.push(`const ${elVar} = ${accessor}[${iVar}];`);
        const elOut = emitChild(lines, def.element, elVar, depthExpr);
        lines.push(`${outVar}[${iVar}] = ${elOut};`);
        lines.push(`}`);
        typeAccessor = outVar;
        break;
      }
      case "object": {
        typeAccessor = emitObject(lines, schema, accessor, depthExpr);
        break;
      }
      case "tuple": {
        knownDomain = "array";
        typeAccessor = emitTuple(lines, schema, accessor, depthExpr);
        break;
      }
      case "record": {
        typeAccessor = emitRecord(lines, schema, accessor, depthExpr);
        break;
      }
      case "map": {
        knownDomain = "sizable";
        lines.push(`if (!(${accessor} instanceof Map)) return INVALID;`);
        emitSizeGates(lines, schema, `${accessor}.size`, "size");
        const outVar = freshVar(ctx, "mp");
        const kVar = freshVar(ctx, "mk");
        const vVar = freshVar(ctx, "mv");
        lines.push(`const ${outVar} = new Map();`);
        lines.push(`for (const [${kVar}, ${vVar}] of ${accessor}) {`);
        const kOut = emitChild(lines, def.keyType, kVar, depthExpr);
        const vOut = emitChild(lines, def.valueType, vVar, depthExpr);
        lines.push(`${outVar}.set(${kOut}, ${vOut});`);
        lines.push(`}`);
        typeAccessor = outVar;
        break;
      }
      case "set": {
        knownDomain = "sizable";
        lines.push(`if (!(${accessor} instanceof Set)) return INVALID;`);
        emitSizeGates(lines, schema, `${accessor}.size`, "size");
        const outVar = freshVar(ctx, "st");
        const vVar = freshVar(ctx, "sv");
        lines.push(`const ${outVar} = new Set();`);
        lines.push(`for (const ${vVar} of ${accessor}) {`);
        const vOut = emitChild(lines, def.valueType, vVar, depthExpr);
        lines.push(`${outVar}.add(${vOut});`);
        lines.push(`}`);
        typeAccessor = outVar;
        break;
      }
      case "union": {
        typeAccessor = emitUnion(lines, schema, accessor, depthExpr);
        break;
      }
      case "intersection": {
        if (
          !zodMergeValues ||
          isStrictObjectOrConstrainedRecord(ctx, def.left) ||
          isStrictObjectOrConstrainedRecord(ctx, def.right)
        ) {
          throw new CompileRefusedError(
            "intersection requires runtime key reconciliation or mergeValues",
          );
        }
        // Run both arms; if either rejects, delegate to `runIsland(schema, accessor)`
        // so right-arm throws and `Unmergable intersection` on non-aborting check
        // failures behave identically to Zod even inside an enclosing `z.union`.
        const leftVar = freshVar(ctx, "il");
        const rightVar = freshVar(ctx, "ir");
        const mergedVar = freshVar(ctx, "mg");
        const mergeConst = addConst(ctx, mergeIntersection);
        const interSchemaConst = addConst(ctx, schema);
        const islandConst = addConst(ctx, runIsland);
        lines.push(`const ${leftVar} = (() => {`);
        const leftOut = emitChild(lines, def.left, accessor, depthExpr);
        lines.push(`return ${leftOut};`);
        lines.push(`})();`);
        lines.push(`let ${mergedVar};`);
        lines.push(`if (${leftVar} === INVALID) {`);
        lines.push(
          `${mergedVar} = ${islandConst}(${interSchemaConst}, ${accessor});`,
        );
        lines.push(`if (${mergedVar} === INVALID) return INVALID;`);
        lines.push(`} else {`);
        lines.push(`const ${rightVar} = (() => {`);
        const rightOut = emitChild(lines, def.right, accessor, depthExpr);
        lines.push(`return ${rightOut};`);
        lines.push(`})();`);
        lines.push(`if (${rightVar} === INVALID) {`);
        lines.push(
          `${mergedVar} = ${islandConst}(${interSchemaConst}, ${accessor});`,
        );
        lines.push(`if (${mergedVar} === INVALID) return INVALID;`);
        lines.push(`} else {`);
        lines.push(`${mergedVar} = ${mergeConst}(${leftVar}, ${rightVar});`);
        lines.push(`}`);
        lines.push(`}`);
        typeAccessor = mergedVar;
        break;
      }
      case "pipe": {
        const inOut = emitChild(lines, def.in, accessor, depthExpr);
        if (typeof def.transform === "function") {
          if (isAsyncFunction(def.transform)) {
            throw new CompileRefusedError("async pipe transform");
          }
          const tfConst = addConst(ctx, def.transform);
          const payloadConst = addConst(ctx, TransformPayload);
          const asyncConst = addConst(ctx, throwAsync);
          const pVar = freshVar(ctx, "pp");
          const trVar = freshVar(ctx, "tr");
          lines.push(`const ${pVar} = new ${payloadConst}(${inOut});`);
          lines.push(`const ${trVar} = ${tfConst}(${inOut}, ${pVar});`);
          lines.push(`if (${trVar} instanceof Promise) ${asyncConst}();`);
          lines.push(`if (${pVar}.issues.length !== 0) return INVALID;`);
          typeAccessor = emitChild(lines, def.out, trVar, depthExpr);
        } else {
          typeAccessor = emitChild(lines, def.out, inOut, depthExpr);
        }
        break;
      }
      case "transform": {
        if (
          typeof def.transform !== "function" || isAsyncFunction(def.transform)
        ) {
          throw new CompileRefusedError("unsupported transform");
        }
        const tfConst = addConst(ctx, def.transform);
        const payloadConst = addConst(ctx, TransformPayload);
        const asyncConst = addConst(ctx, throwAsync);
        const pVar = freshVar(ctx, "tp");
        const trVar = freshVar(ctx, "tr");
        lines.push(`const ${pVar} = new ${payloadConst}(${accessor});`);
        lines.push(`const ${trVar} = ${tfConst}(${accessor}, ${pVar});`);
        lines.push(`if (${trVar} instanceof Promise) ${asyncConst}();`);
        lines.push(`if (${pVar}.issues.length !== 0) return INVALID;`);
        typeAccessor = trVar;
        break;
      }
      case "custom": {
        if (typeof def.when === "function" || typeof def.fn !== "function") {
          throw new CompileRefusedError("unsupported custom schema");
        }
        if (isAsyncFunction(def.fn)) {
          throw new CompileRefusedError("async custom schema");
        }
        const fnConst = addConst(ctx, def.fn);
        const asyncConst = addConst(ctx, throwAsync);
        const resVar = freshVar(ctx, "cs");
        lines.push(`const ${resVar} = ${fnConst}(${accessor});`);
        lines.push(`if (${resVar} instanceof Promise) ${asyncConst}();`);
        lines.push(`if (!${resVar}) return INVALID;`);
        typeAccessor = accessor;
        break;
      }
      case "lazy": {
        const target = ctx.analysis.lazyTargets.get(schema);
        if (target === undefined) {
          throw new CompileRefusedError("unresolved lazy schema");
        }
        const fnName = ensureHelper(target);
        const outVar = freshVar(ctx, "lz");
        lines.push(
          `const ${outVar} = ${helperCall(fnName, accessor, depthExpr)};`,
        );
        lines.push(`if (${outVar} === INVALID) return INVALID;`);
        typeAccessor = outVar;
        break;
      }
      case "promise": {
        // `z.promise` always triggers `$ZodAsyncError` (or Promise fastpass
        // throw) under sync `safeParse`, even when sibling fields fail or keys
        // are absent; refuse whole-root compilation so Zod's exact sync throw
        // behavior is preserved everywhere.
        throw new CompileRefusedError("promise schema", false);
      }
      default:
        throw new CompileRefusedError(`schema type ${String(type)}`);
    }

    // Run checks attached to this node (including `ZodLazy`'s own checks!).
    return emitChecks(lines, schema, typeAccessor, depthExpr, knownDomain);
  }

  function emitObject(
    lines: string[],
    schema: unknown,
    accessor: string,
    depthExpr: string,
  ): string {
    const snap = ctx.analysis.shapeSnapshots.get(schema);
    if (!snap) throw new CompileRefusedError("object without shape snapshot");
    if (snap.hasProtoKey) {
      throw new CompileRefusedError('object shape key "__proto__"');
    }

    lines.push(
      `if (typeof ${accessor} !== "object" || ${accessor} === null || Array.isArray(${accessor})) return INVALID;`,
    );

    const keyExpr = (k: string | symbol): string =>
      typeof k === "symbol" ? addConst(ctx, k) : esc(k);
    const propKey = (k: string | symbol): string =>
      typeof k === "symbol" ? `[${keyExpr(k)}]` : esc(k);

    const propOutputs = new Map<string | symbol, string>();
    const propHasFlag = new Map<string | symbol, string>();
    const propPlainOpt = new Set<string | symbol>();

    for (const key of snap.allKeys) {
      const propSchema = snap.fields.get(key);
      const kx = keyExpr(key);
      const pDef = zodDef(propSchema);
      const pOptIn = zodOptIn(propSchema);
      const pOptOut = zodOptOut(propSchema);
      const pChecksLen = Array.isArray(pDef.checks) ? pDef.checks.length : 0;

      if (
        !shouldHoist(ctx, propSchema) &&
        pOptIn === "optional" && pOptOut === "optional" &&
        pChecksLen === 0 && isExactOptional(propSchema) &&
        !hasUserCallbacksOrIntersection(ctx, pDef.innerType)
      ) {
        // Flat zero-IIFE exactOptional: absent key skipped, present key validated.
        const hasVar = freshVar(ctx, "hk");
        const outVar = freshVar(ctx, "eo");
        lines.push(`const ${hasVar} = ${kx} in ${accessor};`);
        lines.push(`let ${outVar};`);
        lines.push(`if (${hasVar}) {`);
        const inVar = freshVar(ctx, "p");
        lines.push(`const ${inVar} = ${accessor}[${kx}];`);
        const innerOut = emitChild(lines, pDef.innerType, inVar, depthExpr);
        lines.push(`${outVar} = ${innerOut};`);
        lines.push(`}`);
        propOutputs.set(key, outVar);
        propHasFlag.set(key, hasVar);
      } else if (
        !shouldHoist(ctx, propSchema) &&
        pOptIn === "optional" && pOptOut === "optional" &&
        pChecksLen === 0 && pDef.type === "optional" &&
        !isExactOptional(propSchema) &&
        zodOptIn(pDef.innerType) !== "defaulted"
      ) {
        // Flat zero-IIFE standard `.optional()` (no closure allocation!).
        const inVar = freshVar(ctx, "p");
        const outVar = freshVar(ctx, "op");
        lines.push(`const ${inVar} = ${accessor}[${kx}];`);
        lines.push(`let ${outVar};`);
        lines.push(`if (${inVar} !== undefined) {`);
        const innerOut = emitChild(lines, pDef.innerType, inVar, depthExpr);
        lines.push(`${outVar} = ${innerOut};`);
        lines.push(`}`);
        propOutputs.set(key, outVar);
        propPlainOpt.add(key);
      } else if (pOptIn !== undefined && pOptOut !== "optional") {
        // Flat zero-IIFE defaulted/prefaulted required output (errors never swallowed).
        const inVar = freshVar(ctx, "p");
        lines.push(`const ${inVar} = ${accessor}[${kx}];`);
        const outExpr = emitChild(lines, propSchema, inVar, depthExpr);
        propOutputs.set(key, outExpr);
      } else if (pOptIn !== undefined) {
        // Rare compositional `optin` + `optout === "optional"` (e.g. `.optional().refine(...)`
        // or `.default(v).optional()`): preserve Zod's exact absent-key error suppression.
        const inVar = freshVar(ctx, "p");
        const outVar = freshVar(ctx, "co");
        lines.push(`const ${inVar} = ${accessor}[${kx}];`);
        lines.push(`let ${outVar} = (() => {`);
        const innerOut = emitChild(lines, propSchema, inVar, depthExpr);
        lines.push(`return ${innerOut};`);
        lines.push(`})();`);
        lines.push(`if (${outVar} === INVALID) {`);
        lines.push(`if (${kx} in ${accessor}) return INVALID;`);
        if (hasUserCallbacksOrIntersection(ctx, propSchema)) {
          lines.push(`throw BAILOUT;`);
        } else {
          lines.push(`${outVar} = undefined;`);
        }
        lines.push(`}`);
        propOutputs.set(key, outVar);
      } else {
        // Required property (`optin === undefined`). Match Zod's `$ZodObject`
        // order: run the property schema first (so throws on `undefined`
        // propagate), then reject absent keys when `fastPathAcceptsAbsence`.
        const inVar = freshVar(ctx, "p");
        lines.push(`const ${inVar} = ${accessor}[${kx}];`);
        const outExpr = emitChild(lines, propSchema, inVar, depthExpr);
        if (requiresPresenceCheck(propSchema)) {
          lines.push(`if (!(${kx} in ${accessor})) return INVALID;`);
        }
        propOutputs.set(key, outExpr);
      }
    }

    // Catchall handling
    const catchall = zodDef(schema).catchall;
    let unknownKeysMode: "none" | "passthrough" | "schema" = "none";
    if (catchall) {
      const catchType = zodType(catchall);
      const catchChecks = zodDef(catchall).checks;
      if (catchType === "never") {
        if (snap.stringKeys.length === 0) {
          lines.push(`for (const _k in ${accessor}) { return INVALID; }`);
        } else if (snap.stringKeys.length <= 8) {
          const cond = snap.stringKeys.map((k) => `_k !== ${esc(k)}`).join(
            " && ",
          );
          lines.push(
            `for (const _k in ${accessor}) { if (${cond}) return INVALID; }`,
          );
        } else {
          const knownConst = addConst(ctx, new Set(snap.stringKeys));
          lines.push(
            `for (const _k in ${accessor}) { if (!${knownConst}.has(_k)) return INVALID; }`,
          );
        }
      } else if (
        (catchType === "unknown" || catchType === "any") &&
        (!Array.isArray(catchChecks) || catchChecks.length === 0)
      ) {
        unknownKeysMode = "passthrough";
      } else {
        unknownKeysMode = "schema";
      }
    }

    const hasConditionalKeys = snap.allKeys.some((k) => {
      const p = snap.fields.get(k);
      return dropsWhenAbsent(p) || mayOmitUndefined(p);
    });
    const outVar = freshVar(ctx, "obj");

    if (!hasConditionalKeys) {
      const entries = snap.allKeys.map((k) =>
        `${propKey(k)}: ${propOutputs.get(k)}`
      ).join(", ");
      lines.push(`const ${outVar} = { ${entries} };`);
    } else {
      lines.push(`const ${outVar} = {};`);
      for (const k of snap.allKeys) {
        const kx = keyExpr(k);
        const out = propOutputs.get(k)!;
        const propSchema = snap.fields.get(k);
        const hasFlag = propHasFlag.get(k);
        if (hasFlag !== undefined) {
          lines.push(`if (${hasFlag}) ${outVar}[${kx}] = ${out};`);
        } else if (propPlainOpt.has(k)) {
          lines.push(
            `if (${out} !== undefined || ${kx} in ${accessor}) ${outVar}[${kx}] = ${out};`,
          );
        } else if (dropsWhenAbsent(propSchema)) {
          lines.push(`if (${kx} in ${accessor}) ${outVar}[${kx}] = ${out};`);
        } else if (mayOmitUndefined(propSchema)) {
          lines.push(
            `if (${out} !== undefined || ${kx} in ${accessor}) ${outVar}[${kx}] = ${out};`,
          );
        } else {
          lines.push(`${outVar}[${kx}] = ${out};`);
        }
      }
    }

    if (unknownKeysMode !== "none") {
      const knownSet = snap.stringKeys.length > 0
        ? addConst(ctx, new Set(snap.stringKeys))
        : null;
      const kVar = freshVar(ctx, "uk");
      lines.push(`for (const ${kVar} in ${accessor}) {`);
      lines.push(`if (${kVar} === "__proto__") continue;`);
      if (knownSet) lines.push(`if (${knownSet}.has(${kVar})) continue;`);
      if (unknownKeysMode === "passthrough") {
        lines.push(`${outVar}[${kVar}] = ${accessor}[${kVar}];`);
      } else {
        const valVar = freshVar(ctx, "uv");
        lines.push(`const ${valVar} = ${accessor}[${kVar}];`);
        const catchOut = emitChild(lines, catchall, valVar, depthExpr);
        lines.push(`${outVar}[${kVar}] = ${catchOut};`);
      }
      lines.push(`}`);
    }

    return outVar;
  }

  function getTupleOptStart(
    items: readonly unknown[],
    key: "optin" | "optout",
  ): number {
    for (let i = items.length - 1; i >= 0; i--) {
      const omittable = key === "optin"
        ? zodOptIn(items[i]) !== undefined
        : zodOptOut(items[i]) === "optional";
      if (!omittable) return i + 1;
    }
    return 0;
  }

  function emitTuple(
    lines: string[],
    schema: unknown,
    accessor: string,
    depthExpr: string,
  ): string {
    const def = zodDef(schema);
    const items = (Array.isArray(def.items) ? def.items : []) as unknown[];
    const rest = def.rest;
    lines.push(`if (!Array.isArray(${accessor})) return INVALID;`);

    const optinStart = getTupleOptStart(items, "optin");
    const optoutStart = getTupleOptStart(items, "optout");
    if (rest) {
      lines.push(`if (${accessor}.length < ${optinStart}) return INVALID;`);
    } else {
      lines.push(
        `if (${accessor}.length < ${optinStart} || ${accessor}.length > ${items.length}) return INVALID;`,
      );
    }

    // Zod evaluates every `0 <= i < items.length` before truncating absent
    // optional-out tail slots; bail out when a truncated tail contains user
    // callbacks or getter-backed defaults so throws/side effects stay identical.
    if (
      items.length > optoutStart &&
      items.slice(optoutStart).some((it) =>
        hasUserCallbacksOrIntersection(ctx, it)
      )
    ) {
      lines.push(`if (${accessor}.length < ${items.length}) throw BAILOUT;`);
    }

    const outVar = freshVar(ctx, "tup");
    const stoppedVar = items.length > optoutStart ? freshVar(ctx, "ts") : null;
    lines.push(`const ${outVar} = [];`);
    if (stoppedVar) lines.push(`let ${stoppedVar} = false;`);

    for (let i = 0; i < items.length; i++) {
      const itemSchema = items[i]!;
      if (i >= optoutStart) {
        lines.push(`if (!${stoppedVar}) {`);
        lines.push(`if (${i} < ${accessor}.length) {`);
        const elVar = freshVar(ctx, "te");
        lines.push(`const ${elVar} = ${accessor}[${i}];`);
        const elOut = emitChild(lines, itemSchema, elVar, depthExpr);
        lines.push(`${outVar}[${i}] = ${elOut};`);
        lines.push(`} else {`);
        if (dropsWhenAbsent(itemSchema)) {
          lines.push(`${stoppedVar} = true;`);
        } else {
          const elVar = freshVar(ctx, "te");
          const brVar = freshVar(ctx, "tb");
          lines.push(`const ${elVar} = undefined;`);
          lines.push(`const ${brVar} = (() => {`);
          const elOut = emitChild(lines, itemSchema, elVar, depthExpr);
          lines.push(`return ${elOut};`);
          lines.push(`})();`);
          lines.push(`if (${brVar} === INVALID) { ${stoppedVar} = true; }`);
          lines.push(`else { ${outVar}[${i}] = ${brVar}; }`);
        }
        lines.push(`}`);
        lines.push(`}`);
      } else {
        const elVar = freshVar(ctx, "te");
        lines.push(`const ${elVar} = ${accessor}[${i}];`);
        const elOut = emitChild(lines, itemSchema, elVar, depthExpr);
        lines.push(`${outVar}[${i}] = ${elOut};`);
      }
    }

    // Trim trailing `undefined`s produced by absent optional-out tail slots
    // (preserving earlier `undefined` slots followed by non-undefined defaults!).
    if (items.length > optoutStart) {
      lines.push(
        `while (${outVar}.length > ${accessor}.length && ${outVar}.length > ${optoutStart} && ${outVar}[${outVar}.length - 1] === undefined) { ${outVar}.pop(); }`,
      );
    }

    if (rest) {
      const iVar = freshVar(ctx, "ri");
      const elVar = freshVar(ctx, "re");
      lines.push(
        `for (let ${iVar} = ${items.length}; ${iVar} < ${accessor}.length; ${iVar}++) {`,
      );
      lines.push(`const ${elVar} = ${accessor}[${iVar}];`);
      const elOut = emitChild(lines, rest, elVar, depthExpr);
      lines.push(`${outVar}[${iVar}] = ${elOut};`);
      lines.push(`}`);
    }

    return outVar;
  }

  function emitRecord(
    lines: string[],
    schema: unknown,
    accessor: string,
    depthExpr: string,
  ): string {
    if (!zodIsPlainObject) {
      throw new CompileRefusedError("missing isPlainObject helper");
    }
    const def = zodDef(schema);
    const isPlainConst = addConst(ctx, zodIsPlainObject);
    lines.push(`if (!${isPlainConst}(${accessor})) return INVALID;`);

    const outVar = freshVar(ctx, "rec");
    const kVar = freshVar(ctx, "rk");
    lines.push(`const ${outVar} = {};`);

    const keyValues = def.partial ? undefined : zodValues(def.keyType);
    if (keyValues) {
      // Exhaustive record: every enumerated key must be present & valid.
      const inputKeys: (string | symbol)[] = [];
      for (const key of keyValues) {
        if (
          typeof key !== "string" && typeof key !== "number" &&
          typeof key !== "symbol"
        ) {
          throw new CompileRefusedError(`record key value ${String(key)}`);
        }
        const inputKey = typeof key === "number" ? key.toString() : key;
        if (inputKey === "__proto__") {
          throw new CompileRefusedError('record key "__proto__"');
        }
        inputKeys.push(inputKey);
        const keyConst = addConst(ctx, key);
        const outKey = emitChild(lines, def.keyType, keyConst, depthExpr);
        const propAccess = typeof inputKey === "string"
          ? esc(inputKey)
          : addConst(ctx, inputKey);
        const valVar = freshVar(ctx, "rv");
        lines.push(`const ${valVar} = ${accessor}[${propAccess}];`);
        const valOut = emitChild(lines, def.valueType, valVar, depthExpr);
        // Guard post-transform `__proto__` to prevent prototype pollution.
        lines.push(
          `if (${outKey} !== "__proto__") ${outVar}[${outKey}] = ${valOut};`,
        );
      }
      const knownConst = addConst(ctx, new Set(inputKeys));
      lines.push(`for (const ${kVar} in ${accessor}) {`);
      lines.push(`if (${knownConst}.has(${kVar})) continue;`);
      if (def.mode === "loose") {
        lines.push(
          `if (${kVar} !== "__proto__") ${outVar}[${kVar}] = ${accessor}[${kVar}];`,
        );
      } else {
        lines.push(`return INVALID;`);
      }
      lines.push(`}`);
      return outVar;
    }

    const keyDef = zodDef(def.keyType);
    const keyIsBareString = keyDef.type === "string" &&
      keyDef.format === undefined && !keyDef.coerce &&
      (!Array.isArray(keyDef.checks) || keyDef.checks.length === 0);

    if (!keyIsBareString) {
      if (!zodNumericRegex) {
        throw new CompileRefusedError("missing numeric regex for record keys");
      }
      const isLoose = def.mode === "loose";
      const keyFn = compileToFn(def.keyType as z.ZodType);
      const keyFastConst = addConst(ctx, keyFn);
      const numReConst = addConst(ctx, zodNumericRegex);
      const outKeyVar = freshVar(ctx, "ok");

      emitOwnKeys(lines, accessor, kVar, (d) => {
        d.push(`let ${outKeyVar} = ${keyFastConst}(${kVar});`);
        d.push(
          `if (${outKeyVar} === INVALID && typeof ${kVar} === "string" && ${numReConst}.test(${kVar})) ${outKeyVar} = ${keyFastConst}(Number(${kVar}));`,
        );
        if (isLoose) {
          d.push(
            `if (${outKeyVar} === INVALID) { ${outVar}[${kVar}] = ${accessor}[${kVar}]; continue; }`,
          );
        } else {
          d.push(`if (${outKeyVar} === INVALID) return INVALID;`);
        }
        d.push(`if (${outKeyVar} === "__proto__") continue;`);
        const valVar = freshVar(ctx, "rv");
        d.push(`const ${valVar} = ${accessor}[${kVar}];`);
        const valOut = emitChild(d, def.valueType, valVar, depthExpr);
        d.push(`${outVar}[${outKeyVar}] = ${valOut};`);
      });
      return outVar;
    }

    // Bare `z.string()` keys: loose mode passes symbol keys through unchanged.
    const onSymbol = def.mode === "loose"
      ? `${outVar}[${kVar}] = ${accessor}[${kVar}];`
      : `return INVALID;`;
    emitOwnKeys(lines, accessor, kVar, (d) => {
      const valVar = freshVar(ctx, "rv");
      d.push(`const ${valVar} = ${accessor}[${kVar}];`);
      const valOut = emitChild(d, def.valueType, valVar, depthExpr);
      d.push(`${outVar}[${kVar}] = ${valOut};`);
    }, onSymbol);
    return outVar;
  }

  function emitDiscriminatedUnion(
    lines: string[],
    def: Record<string, unknown>,
    accessor: string,
    depthExpr: string,
  ): string {
    if (def.unionFallback) {
      throw new CompileRefusedError("discriminated union with unionFallback");
    }
    const options =
      (Array.isArray(def.options) ? def.options : []) as unknown[];
    if (options.length === 0) {
      lines.push(`return INVALID;`);
      return accessor;
    }

    const disc = def.discriminator as string;
    // Match `$ZodDiscriminatedUnion`: only non-null non-array objects route.
    lines.push(
      `if (typeof ${accessor} !== "object" || ${accessor} === null || Array.isArray(${accessor})) return INVALID;`,
    );

    const discVar = freshVar(ctx, "dv");
    const outVar = freshVar(ctx, "du");
    lines.push(`const ${discVar} = ${accessor}[${esc(disc)}];`);
    lines.push(`let ${outVar};`);

    // Build discriminator map mirroring `schemas.js`: `undefined` collisions
    // simply make `undefined` unroutable; non-`undefined` collisions refuse.
    const claimed = new Map<unknown, unknown>();
    let undefinedCollided = false;
    for (const opt of options) {
      const propValues = zodPropValues(opt);
      const values = propValues?.[disc];
      if (!values || values.size === 0) {
        throw new CompileRefusedError(
          "discriminated union option without static discriminator values",
        );
      }
      for (const value of values) {
        if (claimed.has(value)) {
          if (value === undefined) {
            undefinedCollided = true;
          } else {
            throw new CompileRefusedError(
              `duplicate discriminator value ${String(value)}`,
            );
          }
        } else {
          claimed.set(value, opt);
        }
      }
    }
    if (undefinedCollided) claimed.delete(undefined);

    // Group claimed values back by option so each option emits once.
    const byOption = new Map<unknown, unknown[]>();
    for (const [val, opt] of claimed) {
      let arr = byOption.get(opt);
      if (!arr) {
        arr = [];
        byOption.set(opt, arr);
      }
      arr.push(val);
    }

    let first = true;
    for (const [opt, values] of byOption) {
      const cond = values.map((v) => literalEquality(ctx, discVar, v)).join(
        " || ",
      );
      lines.push(`${first ? "if" : "else if"} (${cond}) {`);
      const brOut = emitChild(lines, opt, accessor, depthExpr);
      lines.push(`${outVar} = ${brOut};`);
      lines.push(`}`);
      first = false;
    }
    lines.push(first ? `return INVALID;` : `else { return INVALID; }`);
    return outVar;
  }

  function emitUnion(
    lines: string[],
    schema: unknown,
    accessor: string,
    depthExpr: string,
  ): string {
    const def = zodDef(schema);
    // MUST check `def.discriminator` BEFORE `def.inclusive === false` because
    // Zod sets `def.inclusive = false` on every `$ZodDiscriminatedUnion`!
    if (typeof def.discriminator === "string") {
      return emitDiscriminatedUnion(lines, def, accessor, depthExpr);
    }
    if (def.inclusive === false) {
      throw new CompileRefusedError("exclusive union (z.xor)");
    }

    const options =
      (Array.isArray(def.options) ? def.options : []) as unknown[];
    if (options.length === 0) {
      lines.push(`return INVALID;`);
      return accessor;
    }
    if (options.length === 1) {
      return emitChild(lines, options[0], accessor, depthExpr);
    }

    // All bare check-free literals -> single Set.has check.
    const allLiterals = options.every((opt) => {
      const odef = zodDef(opt);
      return odef.type === "literal" &&
        (!Array.isArray(odef.checks) || odef.checks.length === 0);
    });
    if (allLiterals) {
      const values = new Set<unknown>();
      for (const opt of options) {
        const vals = zodDef(opt).values;
        if (Array.isArray(vals)) {
          for (const v of vals) values.add(v);
        }
      }
      const setConst = addConst(ctx, values);
      lines.push(`if (!${setConst}.has(${accessor})) return INVALID;`);
      return accessor;
    }

    // Sound implicit tagged `z.union` O(1) switch dispatch (e.g. DocumentBlockSchema).
    const implicit = findImplicitTaggedUnion(options);
    if (implicit) {
      const outVar = freshVar(ctx, "iu");
      const branchProbes: (string | null)[] = implicit.branches.map(([, opt]) =>
        hasGetterDefaults(ctx, opt) ? ensureDefaultProbe(opt) : null
      );
      const anyEarlierDefaults = branchProbes.some((p) => p !== null);

      if (implicit.trailingPreprocess === undefined) {
        lines.push(
          `if (typeof ${accessor} !== "object" || ${accessor} === null || Array.isArray(${accessor})) return INVALID;`,
        );
        const dv = freshVar(ctx, "dv");
        lines.push(`const ${dv} = ${accessor}[${esc(implicit.key)}];`);
        lines.push(`let ${outVar};`);
        lines.push(`switch (${dv}) {`);
        for (let b = 0; b < implicit.branches.length; b++) {
          const [litVal, opt] = implicit.branches[b]!;
          const caseLit = typeof litVal === "string"
            ? esc(litVal)
            : String(litVal);
          lines.push(`case ${caseLit}: {`);
          // Preserve exact Zod throw/side-effect semantics for getter-backed
          // `.default()` / `.prefault()` fields on earlier skipped arms.
          for (let j = 0; j < b; j++) {
            const p = branchProbes[j];
            if (p !== null) lines.push(`${p}(${accessor});`);
          }
          const brOut = emitChild(lines, opt, accessor, depthExpr);
          lines.push(`${outVar} = ${brOut}; break; }`);
        }
        lines.push(`default: return INVALID; }`);
        return outVar;
      }

      // When a trailing `pipe(transform, ZodObject)` (`z.preprocess`) arm is
      // present, non-object inputs, unmatched tags, and failed earlier arms
      // must still try the trailing preprocess arm so enclosing unions never
      // observe a spurious rejection.
      const dv = freshVar(ctx, "dv");
      const isObjVar = freshVar(ctx, "io");
      const matchedVar = anyEarlierDefaults ? freshVar(ctx, "mt") : null;
      lines.push(`let ${outVar} = INVALID;`);
      lines.push(
        `const ${isObjVar} = typeof ${accessor} === "object" && ${accessor} !== null && !Array.isArray(${accessor});`,
      );
      if (matchedVar) lines.push(`let ${matchedVar} = false;`);
      lines.push(`if (${isObjVar}) {`);
      lines.push(`const ${dv} = ${accessor}[${esc(implicit.key)}];`);
      lines.push(`switch (${dv}) {`);
      for (let b = 0; b < implicit.branches.length; b++) {
        const [litVal, opt] = implicit.branches[b]!;
        const caseLit = typeof litVal === "string"
          ? esc(litVal)
          : String(litVal);
        lines.push(`case ${caseLit}: {`);
        if (matchedVar) lines.push(`${matchedVar} = true;`);
        for (let j = 0; j < b; j++) {
          const p = branchProbes[j];
          if (p !== null) lines.push(`${p}(${accessor});`);
        }
        lines.push(`${outVar} = (() => {`);
        const brOut = emitChild(lines, opt, accessor, depthExpr);
        lines.push(`return ${brOut};`);
        lines.push(`})(); break; }`);
      }
      lines.push(`}`);
      lines.push(`}`);
      lines.push(`if (${outVar} === INVALID) {`);
      if (anyEarlierDefaults) {
        lines.push(`if (${matchedVar}) throw BAILOUT;`);
        lines.push(`if (${isObjVar}) {`);
        for (const p of branchProbes) {
          if (p !== null) lines.push(`${p}(${accessor});`);
        }
        lines.push(`}`);
      }
      const trailOut = emitChild(
        lines,
        implicit.trailingPreprocess,
        accessor,
        depthExpr,
      );
      lines.push(`${outVar} = ${trailOut};`);
      lines.push(`}`);
      return outVar;
    }

    // General sequential union trial. `throw BAILOUT`, sync throws, and
    // `$ZodAsyncError` naturally propagate out of the IIFE untouched. If a
    // non-last arm contains user callbacks/intersections and short-circuits to
    // `INVALID`, bail out to `schema.safeParse` so Zod's non-short-circuiting
    // sibling-field evaluation (e.g. throwing defaults/refines after an earlier
    // failing field) cannot be masked by a later matching arm.
    const outVar = freshVar(ctx, "un");
    lines.push(`let ${outVar};`);
    for (let i = 0; i < options.length; i++) {
      lines.push(
        i === 0
          ? `${outVar} = (() => {`
          : `if (${outVar} === INVALID) ${outVar} = (() => {`,
      );
      const brOut = emitChild(lines, options[i], accessor, depthExpr);
      lines.push(`return ${brOut};`);
      lines.push(`})();`);
      if (
        i < options.length - 1 &&
        hasUserCallbacksOrIntersection(ctx, options[i])
      ) {
        lines.push(`if (${outVar} === INVALID) throw BAILOUT;`);
      }
    }
    lines.push(`if (${outVar} === INVALID) return INVALID;`);
    return outVar;
  }

  const rootLines: string[] = [];
  const rootOut = emitChild(rootLines, rootSchema, "input", "0");
  rootLines.push(`return ${rootOut};`);

  const constNames = ["INVALID", "BAILOUT", ...ctx.constants.keys()];
  const constValues: unknown[] = [INVALID, BAILOUT, ...ctx.constants.values()];
  const entryBody = ctx.hasCycles
    ? `const stk = [];\n${rootLines.join("\n")}`
    : rootLines.join("\n");
  const source = `${
    ctx.fnDefs.join("\n\n")
  }\nreturn (input) => {\n${entryBody}\n};`;

  const factory = new Function(...constNames, source);
  return factory(...constValues) as (input: unknown) => unknown;
}

// =============================================================================
// Public Internal Entry Point (WeakMap-cached)
// =============================================================================

const compiledCache = new WeakMap<object, FastSafeParse<unknown>>();

/**
 * Compile `schema` into a fast-path `safeParse` function, cached per schema
 * instance. Falls back transparently to `schema.safeParse` in `jitless` / CSP
 * environments, on unsupported root constructs, or whenever input fails or
 * triggers a fast-path bailout.
 */
export function compileSchema<T extends z.ZodType>(
  schema: T,
): FastSafeParse<z.output<T>> {
  const fallback: FastSafeParse<z.output<T>> = (value) =>
    schema.safeParse(value);

  // Respect runtime `z.config({ jitless: true })` without caching the fallback,
  // so toggling `jitless` back to `false` can still compile later.
  if (zodIsJitless()) return fallback;

  const cached = compiledCache.get(schema);
  if (cached !== undefined) return cached as FastSafeParse<z.output<T>>;

  if (zodAllowsEval?.value === false) {
    compiledCache.set(schema, fallback as FastSafeParse<unknown>);
    return fallback;
  }

  let fastFn: (input: unknown) => unknown;
  try {
    fastFn = compileToFn(schema);
  } catch {
    compiledCache.set(schema, fallback as FastSafeParse<unknown>);
    return fallback;
  }

  const wrapped: FastSafeParse<z.output<T>> = (value) => {
    if (zodIsJitless()) return schema.safeParse(value);
    try {
      const out = fastFn(value);
      if (out !== INVALID) {
        return { success: true, data: out as z.output<T> };
      }
    } catch (err) {
      if (err !== BAILOUT) throw err;
    }
    return schema.safeParse(value);
  };

  compiledCache.set(schema, wrapped as FastSafeParse<unknown>);
  return wrapped;
}
