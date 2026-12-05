/**
 * The checks of a schema node: what a value has to satisfy besides its
 * type, as a program a runtime of another language interprets.
 *
 * JSON Schema says which bounds a value has, not which check Zod runs:
 * `length(2)` and `min(2).max(2)` are the same keywords, the order of
 * checks is lost, and so are regex flags. Extraction writes each node's
 * checks as Zod runs them, under `x-checks` (`CHECKS`): one row per
 * check, in Zod's order, with the words of each issue it can raise, as
 * Zod's error maps give them (`src/tsgen/check_program.ts`). A runtime
 * compares and copies words; it does not word anything itself.
 *
 * A node without `x-checks` has the rows its keywords state:
 * `checksOf()` reads them as the rows Zod would have, worded as Zod's
 * English locale words them. Extraction leaves out the rows that are just
 * those (`statedByKeywords()`), and a contract written by hand has
 * none.
 *
 * How a runtime runs the rows of a node, as Zod does:
 *
 * - an array longer than the least upper bound of its leading length
 *   rows gets the issue of the first of them it is longer than, and
 *   nothing else: neither its items nor its other rows are checked
 * - a length row (`min_length`, `max_length`, `length_equals`) runs on a
 *   string or an array, also when the value does not have the node's
 *   type, unless an issue that stops (below) was raised at or under the
 *   node
 * - any other row runs only on a value of the node's type, and not after
 *   an issue that stops was raised at the node
 * - an issue stops when its row has `abort`, and always for
 *   `number_format`'s `notInteger`
 *
 * @module
 */

import type { Contract, JsonSchema } from "./index.ts";

/** The keyword of a schema node that holds its checks. */
export const CHECKS = "x-checks";

/**
 * The words of an issue of a length row, by what the value is: Zod says
 * "characters" of a string and "items" of an array.
 */
export interface LengthWords {
  readonly string: string;
  readonly array: string;
}

/** What every row may say. */
interface Row {
  /** An issue of this row stops the rows after it. */
  readonly abort?: true | undefined;
}

/** A check the contract states, in the order Zod runs it. */
export type Check =
  | (Row & {
    readonly check: "min_length";
    readonly minimum: number;
    readonly message: LengthWords;
  })
  | (Row & {
    readonly check: "max_length";
    readonly maximum: number;
    readonly message: LengthWords;
  })
  | (Row & {
    readonly check: "length_equals";
    readonly length: number;
    /** A shorter value: `too_small`. */
    readonly tooSmall: LengthWords;
    /** A longer value: `too_big`. */
    readonly tooBig: LengthWords;
  })
  | (Row & {
    /** A number at least (`inclusive`) or above `value`: `too_small`. */
    readonly check: "greater_than";
    readonly value: number;
    readonly inclusive: boolean;
    readonly message: string;
  })
  | (Row & {
    /** A number at most (`inclusive`) or below `value`: `too_big`. */
    readonly check: "less_than";
    readonly value: number;
    readonly inclusive: boolean;
    readonly message: string;
  })
  | (Row & {
    /**
     * A number whose quotient by `value` is within four ulps of an
     * integer, as Zod's `floatSafeRemainder()` decides: `not_multiple_of`.
     */
    readonly check: "multiple_of";
    readonly value: number;
    readonly message: string;
  })
  | (Row & {
    /**
     * `z.int()`, `z.int32()`, `z.float32()` and the like. An integer
     * format refuses a number with a fraction (`notInteger`, an
     * `invalid_type` that stops), then one outside the safe integers
     * (`unsafeSmall`, `unsafeBig`, said of an "int"); then any format
     * refuses one outside `minimum` and `maximum` (`tooSmall`, `tooBig`).
     */
    readonly check: "number_format";
    readonly format: string;
    readonly minimum: number;
    readonly maximum: number;
    readonly notInteger?: string | undefined;
    readonly unsafeSmall?: string | undefined;
    readonly unsafeBig?: string | undefined;
    readonly tooSmall: string;
    readonly tooBig: string;
  })
  | (Row & {
    /**
     * A string a regular expression matches somewhere, as JavaScript's
     * `RegExp.prototype.test()` decides with these `flags` (`i`, `m`,
     * `s`; `g` and `d` change nothing there): `invalid_format`. A
     * generator hands a runtime the pattern spelled out without `i`
     * (`withoutCase()` in `caseless.ts`), as other engines fold case
     * otherwise. `format`
     * is the format the pattern is (`email`, `time`) or `regex`.
     */
    readonly check: "pattern";
    readonly format: string;
    readonly pattern: string;
    readonly flags: string;
    readonly message: string;
  })
  | (Row & {
    readonly check: "starts_with";
    readonly prefix: string;
    readonly message: string;
  })
  | (Row & {
    readonly check: "ends_with";
    readonly suffix: string;
    readonly message: string;
  })
  | (Row & {
    readonly check: "includes";
    readonly includes: string;
    readonly message: string;
  })
  | {
    /**
     * A check that has no form another language could run: a function
     * (`refine()`, `z.url()`), a transformation (`trim()`), a regex flag
     * other engines read otherwise, a message that depends on the value.
     * A generator refuses it, or leaves it out when told to.
     */
    readonly check: "unportable";
    /** The check, as Zod names it: `custom`, `url`, `overwrite`. */
    readonly what: string;
    readonly reason: string;
  };

/** The largest integer a JavaScript number holds exactly. */
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

/** The name Zod gives a format whose JSON Schema name is another. */
const ZOD_FORMATS: Readonly<Record<string, string>> = {
  "date-time": "datetime",
  uri: "url",
};

/**
 * A string format of JSON Schema as Zod names it in a message, for a
 * contract written by hand.
 */
const FORMAT_NOUNS: Readonly<Record<string, string>> = {
  "date-time": "ISO datetime",
  date: "ISO date",
  time: "ISO time",
  duration: "ISO duration",
  email: "email address",
  uuid: "UUID",
  uri: "URL",
  ipv4: "IPv4 address",
  ipv6: "IPv6 address",
};

const lengthWords = (
  words: "Too small" | "Too big",
  sign: string,
): LengthWords => ({
  string: `${words}: expected string to have ${sign} characters`,
  array: `${words}: expected array to have ${sign} items`,
});

/**
 * The checks of a schema node: its `x-checks`, or, in a contract written
 * by hand, its keywords read as the rows Zod would have, and those of
 * the parts of an `allOf` that only constrain (`withoutConstraintParts()`
 * in `types.ts`), in the English Zod writes.
 *
 * @param constraintParts The parts of the node's `allOf` that only
 *   constrain: the caller decides which those are.
 */
export function checksOf(
  schema: JsonSchema,
  constraintParts: readonly JsonSchema[] = [],
): readonly Check[] {
  const stated = schema[CHECKS];
  if (Array.isArray(stated)) return stated as Check[];

  const rows: Check[] = [];
  for (const node of [schema, ...constraintParts]) {
    rows.push(...keywordChecks(node, schema));
  }
  return rows;
}

/** The checks one node's keywords state. */
function keywordChecks(node: JsonSchema, owner: JsonSchema): Check[] {
  const rows: Check[] = [];
  const types = Array.isArray(owner.type)
    ? owner.type as string[]
    : typeof owner.type === "string"
    ? [owner.type]
    : [];
  const number = (key: string) =>
    typeof node[key] === "number" ? node[key] as number : undefined;

  const minLength = number("minLength");
  if (minLength !== undefined) {
    rows.push({
      check: "min_length",
      minimum: minLength,
      message: lengthWords("Too small", `>=${minLength}`),
    });
  }
  const maxLength = number("maxLength");
  if (maxLength !== undefined) {
    rows.push({
      check: "max_length",
      maximum: maxLength,
      message: lengthWords("Too big", `<=${maxLength}`),
    });
  }
  if (typeof node.pattern === "string") {
    const format = typeof node.format === "string" ? node.format : undefined;
    rows.push({
      check: "pattern",
      format: format === undefined ? "regex" : ZOD_FORMATS[format] ?? format,
      pattern: node.pattern,
      flags: "",
      message: format === undefined
        ? `Invalid string: must match pattern /${node.pattern}/`
        : `Invalid ${FORMAT_NOUNS[format] ?? format}`,
    });
  }

  // An integer is one a JavaScript number holds exactly: Zod says "int"
  // for that bound, before any bound of the schema's own. The contract
  // states the safe bounds again as keywords, which are not the schema's
  // own then.
  const integer = node === owner && types.includes("integer");
  if (integer) {
    rows.push({
      check: "number_format",
      format: "safeint",
      minimum: -MAX_SAFE_INTEGER,
      maximum: MAX_SAFE_INTEGER,
      notInteger: "Invalid input: expected int, received number",
      unsafeSmall: `Too small: expected int to be >=${-MAX_SAFE_INTEGER}`,
      unsafeBig: `Too big: expected int to be <=${MAX_SAFE_INTEGER}`,
      tooSmall: `Too small: expected number to be >=${-MAX_SAFE_INTEGER}`,
      tooBig: `Too big: expected number to be <=${MAX_SAFE_INTEGER}`,
    });
  }
  const own = (bound: number | undefined) =>
    bound !== undefined &&
    !(types.includes("integer") && Math.abs(bound) === MAX_SAFE_INTEGER);
  const bound = (
    key: string,
    check: "greater_than" | "less_than",
    inclusive: boolean,
  ) => {
    const value = number(key);
    if (!own(value)) return;
    const words = check === "greater_than" ? "Too small" : "Too big";
    const sign = check === "greater_than"
      ? (inclusive ? ">=" : ">")
      : (inclusive ? "<=" : "<");
    rows.push({
      check,
      value: value!,
      inclusive,
      message: `${words}: expected number to be ${sign}${value}`,
    });
  };
  bound("minimum", "greater_than", true);
  bound("exclusiveMinimum", "greater_than", false);
  bound("maximum", "less_than", true);
  bound("exclusiveMaximum", "less_than", false);
  const step = number("multipleOf");
  if (step !== undefined) {
    rows.push({
      check: "multiple_of",
      value: step,
      message: `Invalid number: must be a multiple of ${step}`,
    });
  }

  const minItems = number("minItems");
  if (minItems !== undefined) {
    rows.push({
      check: "min_length",
      minimum: minItems,
      message: lengthWords("Too small", `>=${minItems}`),
    });
  }
  const maxItems = number("maxItems");
  if (maxItems !== undefined) {
    rows.push({
      check: "max_length",
      maximum: maxItems,
      message: lengthWords("Too big", `<=${maxItems}`),
    });
  }
  return rows;
}

/** Where an unportable check is, and what it is. */
export interface UnportableCheck {
  /** The operation and the part: `createNote body`. */
  readonly where: string;
  /** JSON Pointer to the node in the part's schema. */
  readonly pointer: string;
  readonly what: string;
  readonly reason: string;
}

/**
 * Every check of a schema no runtime of another language can run, with
 * where it is.
 */
export function unportableChecks(
  schema: JsonSchema,
  where: string,
): UnportableCheck[] {
  const found: UnportableCheck[] = [];
  const visit = (node: unknown, pointer: string) => {
    if (Array.isArray(node)) {
      node.forEach((each, i) => visit(each, `${pointer}/${i}`));
      return;
    }
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      const at = `${pointer}/${
        key.replaceAll("~", "~0").replaceAll("/", "~1")
      }`;
      if (key === CHECKS && Array.isArray(value)) {
        for (const row of value as Check[]) {
          if (row.check === "unportable") {
            found.push({ where, pointer, what: row.what, reason: row.reason });
          }
        }
      } else if (key !== "const" && key !== "enum" && key !== "default") {
        visit(value, at);
      }
    }
  };
  visit(schema, "");
  return found;
}

/** Every unportable check of a contract, in the order of its operations. */
export function contractUnportableChecks(
  contract: Contract,
): UnportableCheck[] {
  const found: UnportableCheck[] = [];
  for (const operation of contract.operations) {
    const parts: [string, JsonSchema | undefined][] = [
      ["params", operation.params],
      ["query", operation.query],
      ["headers", operation.requestHeaders],
      ["body", operation.body],
      ["response", operation.response],
      ...Object.entries(operation.successes ?? {}).map((
        [status, schema],
      ): [string, JsonSchema] => [`response ${status}`, schema]),
      ...Object.entries(operation.headers ?? {}).map((
        [status, schema],
      ): [string, JsonSchema] => [`headers of ${status}`, schema]),
      ...Object.entries(operation.errors ?? {}).map((
        [status, schema],
      ): [string, JsonSchema] => [`response ${status}`, schema]),
      ...Object.entries(operation.events ?? {}).map((
        [name, schema],
      ): [string, JsonSchema] => [`event "${name}"`, schema]),
    ];
    for (const [part, schema] of parts) {
      if (schema !== undefined) {
        found.push(
          ...unportableChecks(schema, `${operation.operationId} ${part}`),
        );
      }
    }
  }
  return found;
}

/**
 * What a generator does with a check that no runtime of another language
 * can run: refuse the contract (`"refuse"`, the default), or check
 * everything else and accept what that check would refuse (`"ignore"`).
 */
export type UnportableChecks = "refuse" | "ignore";

/**
 * Throw if a contract has a check that a generated server would not run,
 * unless told to ignore those: the server would accept what the
 * TypeScript handlers refuse.
 */
export function refuseUnportableChecks(
  contract: Contract,
  mode: UnportableChecks = "refuse",
): void {
  if (mode === "ignore") return;
  const found = contractUnportableChecks(contract);
  if (found.length === 0) return;
  const listed = found.map((each) =>
    `  ${each.where}${
      each.pointer === "" ? "" : ` at ${each.pointer}`
    }: ${each.what}, ${each.reason}`
  );
  throw new Error(
    `The contract has checks a generated server cannot run:\n${
      listed.join("\n")
    }\nChange them, or pass \`unportableChecks: "ignore"\` to accept what they would refuse.`,
  );
}

/** The keywords a part of an `allOf` may have that only constrain a value. */
const CONSTRAINTS: ReadonlySet<string> = new Set([
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "description",
]);

/**
 * A schema with a type of its own and an `allOf` of constraints only, as
 * the schema without them: the type is its own. Zod writes a string with
 * two patterns so (`{ type: "string", allOf: [{ pattern }, { pattern }] }`),
 * and `startsWith()` with `endsWith()`. Which values the constraints let
 * through is the checker's to say, which reads them from the contract;
 * the type of the value is a string either way. `undefined` for any other
 * schema.
 */
export function withoutConstraintParts<
  T extends Readonly<Record<string, unknown>>,
>(
  schema: T,
): Omit<T, "allOf"> | undefined {
  const { allOf, ...rest } = schema;
  if (!Array.isArray(allOf) || typeof rest.type !== "string") {
    return undefined;
  }
  const constraintsOnly = allOf.every((part) =>
    typeof part === "object" && part !== null &&
    Object.keys(part).every((key) => CONSTRAINTS.has(key))
  );
  return constraintsOnly ? rest : undefined;
}

/** Whether two JSON values are the same, whatever the order of members. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    typeof a !== "object" || typeof b !== "object" || a === null ||
    b === null || Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every((key) => key in right && sameJson(left[key], right[key]));
}

/**
 * Whether a node's keywords state these rows already: `checksOf()` reads
 * the same rows from them, in the same order and with the same words.
 * Extraction writes `x-checks` only where they do not, where JSON Schema
 * loses something; a contract stays the size of its JSON Schema for most
 * APIs.
 */
export function statedByKeywords(
  node: Readonly<Record<string, unknown>>,
  rows: readonly Check[],
): boolean {
  const { [CHECKS]: _, ...keywords } = node;
  const parts = withoutConstraintParts(keywords) !== undefined
    ? keywords.allOf as JsonSchema[]
    : [];
  return sameJson(checksOf(keywords, parts), rows);
}
