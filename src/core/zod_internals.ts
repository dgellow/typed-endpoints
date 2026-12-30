/**
 * Readers for Zod v4 schema internals (`schema._zod`).
 *
 * Every place that inspects a schema instead of running it goes through this
 * module, so a change in Zod's internal layout is fixed in one file.
 *
 * Imported by URL into a subprocess by the type generator, so this module
 * must not import anything.
 *
 * @module
 */

/** A schema definition: `schema._zod.def`. */
export type ZodDef = Record<string, unknown>;

/** Whether the value is a Zod v4 schema. */
export function isZodSchema(value: unknown): boolean {
  return typeof value === "object" && value !== null && "_zod" in value;
}

/** `schema._zod`, or an empty object for a value that is not a Zod schema. */
export function zodInternals(schema: unknown): Record<string, unknown> {
  const zod = (schema as
    | { _zod?: Record<string, unknown> | undefined }
    | null
    | undefined)
    ?._zod;
  return zod ?? {};
}

/** `schema._zod.def`, or an empty object for a value that is not a schema. */
export function zodDef(schema: unknown): ZodDef {
  return (zodInternals(schema).def ?? {}) as ZodDef;
}

/** The schema type tag (`"object"`, `"string"`, ...), if there is one. */
export function zodType(schema: unknown): string | undefined {
  const type = zodDef(schema).type;
  return typeof type === "string" ? type : undefined;
}

/**
 * The keys of an object schema, in their order; `undefined` for a schema
 * that is not an object.
 */
export function objectKeys(schema: unknown): string[] | undefined {
  return objectFields(schema)?.map(([key]) => key);
}

/**
 * The fields of an object schema, each with its schema, in their order;
 * `undefined` for a schema that is not an object. Wrappers, pipes and lazy
 * getters are looked through (`unwrapSchema()`), to the side `side` names:
 * by default the output, the object a value is once it is parsed.
 */
export function objectFields(
  schema: unknown,
  side: "input" | "output" = "output",
): [string, unknown][] | undefined {
  const object = unwrapSchema(schema, side);
  if (zodType(object) !== "object") return undefined;
  const shape = zodDef(object).shape;
  return typeof shape === "object" && shape !== null
    ? Object.entries(shape)
    : [];
}

/**
 * The definitions of the checks on a schema (`min_length`, `greater_than`,
 * `string_format`, ...), in the order they were added. A format schema such
 * as `z.email()` is its own check and comes first.
 */
export function zodChecks(schema: unknown): ZodDef[] {
  const def = zodDef(schema);
  const own = typeof def.check === "string" ? [def] : [];
  const added = Array.isArray(def.checks) ? def.checks.map(zodDef) : [];
  return [...own, ...added];
}

/** Wrapper schema types that carry the described type in `innerType`. */
const WRAPPERS: ReadonlySet<string> = new Set([
  "optional",
  "nullable",
  "default",
  "prefault",
  "catch",
  "readonly",
  "nonoptional",
]);

/**
 * One step of unwrapping a wrapper, pipe, or lazy schema. Returns `schema`
 * unchanged when it is not a wrapper, pipe, or lazy schema.
 */
export function unwrapOneStep(
  schema: unknown,
  side: "input" | "output",
): unknown {
  const def = zodDef(schema);
  const type = def.type as string | undefined;
  if (type !== undefined && WRAPPERS.has(type)) return def.innerType;
  if (type === "pipe") return side === "input" ? def.in : def.out;
  if (type === "lazy") return zodLazyTarget(schema);
  return schema;
}

/**
 * The schema that describes the value itself: wrappers, pipes and lazy
 * getters removed. `side` picks which end of a pipe describes the value.
 */
export function unwrapSchema(
  schema: unknown,
  side: "input" | "output",
): unknown {
  let current = schema;
  let steps = 0;
  let seen: Set<unknown> | undefined;
  while (true) {
    const next = unwrapOneStep(current, side);
    if (next === current) return current;
    current = next;
    steps++;
    if (steps > 16) {
      seen ??= new Set();
      if (seen.has(current)) return current;
      seen.add(current);
    }
  }
}

/**
 * The target schema of a `z.lazy()` schema, resolving `def.getter()` safely
 * before touching Zod's `defineLazy` `innerType` accessor so a throwing getter
 * (e.g. during TDZ) never permanently traps `_zod.innerType` in `EVALUATING`.
 * Caches on `def._cachedInner` so Zod's own runtime shares the single call.
 */
export function zodLazyTarget(schema: unknown): unknown {
  const def = zodDef(schema);
  if (def._cachedInner !== undefined) return def._cachedInner;
  if (typeof def.getter === "function") {
    const target = (def.getter as () => unknown)();
    def._cachedInner = target;
    return target;
  }
  return zodInternals(schema).innerType;
}

/** Input optionality rung on a schema (`"optional"`, `"defaulted"`, or `undefined`). */
export function zodOptIn(
  schema: unknown,
): "optional" | "defaulted" | undefined {
  const optin = zodInternals(schema).optin;
  return optin === "optional" || optin === "defaulted" ? optin : undefined;
}

/** Output optionality rung on a schema (`"optional"` or `undefined`). */
export function zodOptOut(schema: unknown): "optional" | undefined {
  const optout = zodInternals(schema).optout;
  return optout === "optional" ? optout : undefined;
}

/** Static enumerated value set on an enum, literal, or key schema (`_zod.values`). */
export function zodValues(schema: unknown): ReadonlySet<unknown> | undefined {
  const values = zodInternals(schema).values;
  return values instanceof Set ? values : undefined;
}

/** Static property value map on a schema (`_zod.propValues`), for discriminated unions. */
export function zodPropValues(
  schema: unknown,
): Readonly<Record<string, ReadonlySet<unknown>>> | undefined {
  const propValues = zodInternals(schema).propValues;
  return typeof propValues === "object" && propValues !== null
    ? propValues as Readonly<Record<string, ReadonlySet<unknown>>>
    : undefined;
}

/** Pre-computed regular expression on a `template_literal` schema (`_zod.pattern`). */
export function zodPattern(schema: unknown): RegExp | undefined {
  const pattern = zodInternals(schema).pattern;
  return pattern instanceof RegExp ? pattern : undefined;
}

/** Runtime check function of a custom/`superRefine` check instance (`check._zod.check`). */
export function zodCheckFn(
  check: unknown,
): ((payload: unknown) => unknown) | undefined {
  const fn = zodInternals(check).check;
  return typeof fn === "function"
    ? fn as (payload: unknown) => unknown
    : undefined;
}

/** How a `default` or `prefault` schema provides its fallback value. */
export interface ZodDefaultInfo {
  /** Reads the default value (invoking Zod's getter or reading the data prop). */
  readonly getter: () => unknown;
  /**
   * True when `def.defaultValue` is a plain data property (programmatically
   * rebuilt schemas) rather than Zod's factory/cloning getter accessor, so the
   * caller should shallow-clone mutable container defaults.
   */
  readonly isDataProp: boolean;
}

/** Default value reader for a `default` or `prefault` schema, if defined. */
export function zodDefaultInfo(schema: unknown): ZodDefaultInfo | undefined {
  const def = zodDef(schema);
  const desc = Object.getOwnPropertyDescriptor(def, "defaultValue");
  if (!desc) return undefined;
  return {
    getter: () => def.defaultValue,
    isDataProp: typeof desc.get !== "function",
  };
}

/**
 * Leading upper-bound size/length caps on a container schema (`array`, `map`,
 * `set`), stopping at the first check that is not a size/length check because a
 * later check may rewrite the value. Only returns checks matching `domain`
 * (`"length"` for `array`, `"size"` for `map`/`set`) with default `when`.
 */
export function zodSizeCaps(
  schema: unknown,
  domain: "length" | "size",
): readonly (readonly [number, string])[] {
  const checks = zodDef(schema).checks;
  if (!Array.isArray(checks) || checks.length === 0) return [];
  const caps: [number, string][] = [];
  for (const ch of checks) {
    const d = zodDef(ch);
    const kind = d.check;
    if (typeof kind !== "string" || !/_(length|size)$|_equals$/.test(kind)) {
      break;
    }
    const matchesDomain = domain === "length"
      ? (kind === "max_length" || kind === "length_equals")
      : (kind === "max_size" || kind === "size_equals");
    if (!matchesDomain) continue;
    if (typeof d.when === "function") {
      const expectedWhen = domain === "length"
        ? "_whenHasLength"
        : "_whenHasSize";
      if (d.when.name !== expectedWhen) break;
    }
    const max = domain === "length"
      ? (d.maximum ?? d.length)
      : (d.maximum ?? d.size);
    if (typeof max === "number" && Number.isFinite(max) && max >= 0) {
      caps.push([max, kind]);
    }
  }
  return caps;
}

/** Resolved own-enumerable shape of an object schema, snapshotted once. */
export interface ObjectShapeSnapshot {
  readonly stringKeys: readonly string[];
  readonly symbolKeys: readonly symbol[];
  readonly allKeys: readonly (string | symbol)[];
  readonly fields: ReadonlyMap<string | symbol, unknown>;
  readonly hasProtoKey: boolean;
}

/**
 * Snapshot the own enumerable string and symbol keys of an object schema's
 * shape once, reading each property descriptor a single time so getter-based
 * recursive shapes (`get next() { return Node.optional(); }`) produce one
 * consistent field schema instance per key.
 */
export function resolveObjectShape(
  schema: unknown,
): ObjectShapeSnapshot | undefined {
  const shape = zodDef(schema).shape;
  if (typeof shape !== "object" || shape === null) return undefined;
  const record = shape as Record<string | symbol, unknown>;
  const stringKeys = Object.keys(record);
  const rawSymbols = Object.getOwnPropertySymbols(record);
  const symbolKeys = rawSymbols.length > 0
    ? rawSymbols.filter((sym) =>
      Object.prototype.propertyIsEnumerable.call(record, sym)
    )
    : [];
  const allKeys: (string | symbol)[] = symbolKeys.length > 0
    ? [...stringKeys, ...symbolKeys]
    : stringKeys;
  const fields = new Map<string | symbol, unknown>();
  for (const key of allKeys) {
    fields.set(key, record[key]);
  }
  return {
    stringKeys,
    symbolKeys,
    allKeys,
    fields,
    hasProtoKey: stringKeys.includes("__proto__"),
  };
}

/**
 * Whether an object key with this schema may be left out on the given side.
 *
 * On the input side a default makes the key optional; on the output side it
 * does not.
 */
export function isOptionalField(
  schema: unknown,
  side: "input" | "output",
): boolean {
  const flag = side === "input" ? zodOptIn(schema) : zodOptOut(schema);
  // Zod flags a default on the input side as "optional" or, in newer
  // releases, "defaulted".
  if (flag !== undefined) return flag === "optional" || flag === "defaulted";
  // Fallback for schemas that do not carry the flag.
  const type = zodType(schema);
  if (type === "optional") return true;
  return side === "input" && (type === "default" || type === "prefault");
}

/**
 * The checks of a schema as Zod runs them, in their order: the schema
 * itself first when it is a check too (a format such as `z.email()`),
 * then the checks added to it. Each is the instance, whose definition
 * (`zodDef()`) says what it checks and whose error map words its issues.
 */
export function zodCheckInstances(schema: unknown): unknown[] {
  const zod = zodInternals(schema);
  const traits = zod.traits as ReadonlySet<string> | undefined;
  const own = traits?.has("$ZodCheck") ? [schema] : [];
  const checks = zodDef(schema).checks;
  return [...own, ...(Array.isArray(checks) ? checks : [])];
}

/** Whether a schema or a check has the trait (`"$ZodType"`, ...). */
export function zodHasTrait(value: unknown, trait: string): boolean {
  const traits = zodInternals(value).traits as ReadonlySet<string> | undefined;
  return traits?.has(trait) ?? false;
}

/** The error map a schema or a check was given (`{ error }`), if any. */
export function zodErrorMap(
  value: unknown,
): ((issue: Record<string, unknown>) => unknown) | undefined {
  const error = zodDef(value).error;
  return typeof error === "function"
    ? error as (issue: Record<string, unknown>) => unknown
    : undefined;
}

/**
 * Zod's global configuration (`z.config()`): the locale's error map, a
 * custom error map, and `jitless`. Zod keeps it on `globalThis`, so it is
 * found without an import of `zod`.
 */
export function zodConfig(): {
  readonly customError?:
    | ((issue: Record<string, unknown>) => unknown)
    | undefined;
  readonly localeError?:
    | ((issue: Record<string, unknown>) => unknown)
    | undefined;
  readonly jitless?: boolean | undefined;
} {
  return (globalThis as { __zod_globalConfig?: Record<string, never> })
    .__zod_globalConfig ?? {};
}

/** Whether Zod is configured with `jitless: true` (forbidding `new Function`). */
export function zodIsJitless(): boolean {
  return zodConfig().jitless === true;
}

/** Sentinel returned by `zodFieldWireDefault()` when a field has no Zod default. */
export const NO_ZOD_DEFAULT: unique symbol = Symbol("no_zod_default");

/** Wire-input optionality and outermost Zod default metadata for an object field. */
export interface FieldWireDefaultInfo {
  readonly found: boolean;
  readonly optionalOnWire: boolean;
  readonly defaultValue: unknown;
}

/**
 * Inspect a named field on an object schema for wire-input optionality and its
 * outermost `default`/`prefault` value, unwrapping wrappers, pipes, and lazy
 * schemas inside the `zod_internals.ts` boundary.
 */
export function zodFieldWireDefault(
  objectSchema: unknown,
  fieldName: string,
): FieldWireDefaultInfo {
  const fields = objectFields(objectSchema, "input");
  const entry = fields?.find(([k]) => k === fieldName);
  if (!entry) {
    return {
      found: false,
      optionalOnWire: true,
      defaultValue: NO_ZOD_DEFAULT,
    };
  }
  const optionalOnWire = isOptionalField(entry[1], "input");
  let defaultValue: unknown = NO_ZOD_DEFAULT;
  let current: unknown = entry[1];
  for (let depth = 0; depth < 16; depth++) {
    const kind = zodType(current);
    if (
      (kind === "default" || kind === "prefault") &&
      defaultValue === NO_ZOD_DEFAULT
    ) {
      const info = zodDefaultInfo(current);
      if (info) {
        const raw = info.getter();
        defaultValue = typeof raw === "function"
          ? (raw as () => unknown)()
          : raw;
      }
    }
    const next = unwrapOneStep(current, "input");
    if (next === current) break;
    current = next;
  }
  return { found: true, optionalOnWire, defaultValue };
}
