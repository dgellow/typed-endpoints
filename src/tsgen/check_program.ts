/**
 * The check program of a Zod schema: its checks as rows of the contract
 * (`x-checks`, `src/contract/checks.ts`), in the order Zod runs them.
 *
 * Each row carries the words of every issue it can raise, which Zod's
 * error maps give here as they give them when a value fails: the check's
 * own map, then the schema's, then `z.config()`'s custom map, then the
 * locale's. The issue handed to them is the one the check raises, built
 * from the check's definition. A map that reads the value it is given
 * and words two values differently makes the row unportable, as does a
 * check that runs a function (`refine()`, `z.url()`) or changes the
 * value (`trim()`).
 *
 * Imported by URL into the extraction subprocess with the extractor, so
 * it imports by relative path only.
 *
 * @module
 */

import { caseless } from "../contract/caseless.ts";
import type { Check, LengthWords } from "../contract/checks.ts";
import {
  zodCheckInstances,
  zodConfig,
  zodDef,
  zodErrorMap,
} from "../core/zod_internals.ts";

type Issue = Record<string, unknown>;

/** The range of each number format, as Zod has it. */
const NUMBER_FORMATS: Readonly<Record<string, readonly [number, number]>> = {
  safeint: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  int32: [-2147483648, 2147483647],
  uint32: [0, 4294967295],
  float32: [-3.4028234663852886e38, 3.4028234663852886e38],
  float64: [-Number.MAX_VALUE, Number.MAX_VALUE],
};

/**
 * String formats Zod checks by something else than their pattern, which
 * is only what it writes in JSON Schema.
 */
const FUNCTION_FORMATS: ReadonlySet<string> = new Set([
  "url",
  "ipv6",
  "cidrv6",
  "base64",
  "base64url",
  "credit_card",
  "iban",
  "jwt",
]);

/**
 * Formats defined with `z.stringFormat()` from a regular expression by
 * Zod itself: their function is the pattern's `test()`.
 */
const PATTERN_FORMATS =
  /^(?:hostname|hex|(?:md5|sha1|sha256|sha384|sha512)_(?:hex|base64|base64url))$/;

/** Flags another engine reads as JavaScript does `test()` with them. */
const PORTABLE_FLAGS = /^[gimsd]*$/;

/**
 * The words of an issue, as Zod's error maps give them, or `undefined`
 * when they depend on the value: the maps read it, and word the two
 * values given differently.
 *
 * @param check The check that raises the issue.
 * @param owner The schema whose check it is.
 * @param issue The issue, without its value.
 * @param values Two values the check could refuse.
 */
function wordsOf(
  check: unknown,
  owner: unknown,
  issue: Issue,
  values: readonly [unknown, unknown],
): string | undefined {
  const maps = [
    zodErrorMap(check),
    // A schema that is its own check (a format) has one map.
    owner === check ? undefined : zodErrorMap(owner),
    zodConfig().customError,
    zodConfig().localeError,
  ];
  let read = false;
  const word = (value: unknown): string => {
    const given: Issue = { ...issue, inst: check, schema: owner };
    Object.defineProperty(given, "input", {
      enumerable: true,
      get: () => {
        read = true;
        return value;
      },
    });
    for (const map of maps) {
      const answer = map?.(given);
      const message = typeof answer === "string"
        ? answer
        : (answer as { message?: unknown } | undefined)?.message;
      if (typeof message === "string") return message;
    }
    return "Invalid input";
  };
  const first = word(values[0]);
  if (!read) return first;
  return word(values[1]) === first ? first : undefined;
}

/** A row that cannot be run elsewhere. */
const unportable = (what: string, reason: string): Check => ({
  check: "unportable",
  what,
  reason,
});

const DEPENDS = "its message depends on the value";

/**
 * The check program of a schema, or `undefined` when it has no checks.
 * Each check that is not portable is a row that says why.
 */
export function checkProgram(schema: unknown): Check[] | undefined {
  const checks = zodCheckInstances(schema);
  if (checks.length === 0) return undefined;
  return checks.map((check) => cachedRowOf(check, schema));
}

/**
 * The row of each check, by the schema it is a check of: schemas share
 * their checks, and an API has many schemas and few distinct checks. A
 * row holds while the maps of `z.config()` are the ones it was worded by.
 */
const rows = new WeakMap<
  object,
  WeakMap<object, { readonly maps: readonly unknown[]; readonly row: Check }>
>();

function cachedRowOf(check: unknown, owner: unknown): Check {
  const maps = [zodConfig().customError, zodConfig().localeError];
  if (typeof check !== "object" || check === null) return rowOf(check, owner);
  if (typeof owner !== "object" || owner === null) return rowOf(check, owner);
  let byOwner = rows.get(check);
  if (byOwner === undefined) rows.set(check, byOwner = new WeakMap());
  const known = byOwner.get(owner);
  if (known !== undefined && known.maps.every((map, i) => map === maps[i])) {
    return known.row;
  }
  const row = rowOf(check, owner);
  byOwner.set(owner, { maps, row });
  return row;
}

function rowOf(check: unknown, owner: unknown): Check {
  const def = zodDef(check);
  const kind = typeof def.check === "string" ? def.check : "unknown";
  const abort = def.abort === true ? { abort: true as const } : {};
  const fails = (issue: Issue, values: readonly [unknown, unknown]) =>
    wordsOf(check, owner, { ...issue, continue: !def.abort }, values);

  const lengthKind = kind === "min_length" || kind === "max_length" ||
    kind === "length_equals";
  if (def.when !== undefined) {
    const when = def.when as { name?: unknown };
    if (!lengthKind || when.name !== "_whenHasLength") {
      return unportable(kind, "it runs only when a function says so");
    }
  }

  const lengthWords = (
    issue: Issue,
  ): LengthWords | undefined => {
    const string = fails({ ...issue, origin: "string" }, ["", "a"]);
    const array = fails({ ...issue, origin: "array" }, [[], [0]]);
    return string === undefined || array === undefined
      ? undefined
      : { string, array };
  };
  const number = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value);

  switch (kind) {
    case "min_length": {
      const message = lengthWords({
        code: "too_small",
        minimum: def.minimum,
        inclusive: true,
      });
      return message
        ? { check: kind, minimum: def.minimum as number, ...abort, message }
        : unportable(kind, DEPENDS);
    }
    case "max_length": {
      const message = lengthWords({
        code: "too_big",
        maximum: def.maximum,
        inclusive: true,
      });
      return message
        ? { check: kind, maximum: def.maximum as number, ...abort, message }
        : unportable(kind, DEPENDS);
    }
    case "length_equals": {
      const exact = { inclusive: true, exact: true };
      const tooSmall = lengthWords({
        code: "too_small",
        minimum: def.length,
        ...exact,
      });
      const tooBig = lengthWords({
        code: "too_big",
        maximum: def.length,
        ...exact,
      });
      return tooSmall && tooBig
        ? {
          check: kind,
          length: def.length as number,
          ...abort,
          tooSmall,
          tooBig,
        }
        : unportable(kind, DEPENDS);
    }
    case "greater_than":
    case "less_than": {
      if (!number(def.value)) {
        return unportable(kind, "its bound is not a number");
      }
      const message = fails(
        kind === "greater_than"
          ? {
            origin: "number",
            code: "too_small",
            minimum: def.value,
            inclusive: def.inclusive,
          }
          : {
            origin: "number",
            code: "too_big",
            maximum: def.value,
            inclusive: def.inclusive,
          },
        [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY],
      );
      return message === undefined ? unportable(kind, DEPENDS) : {
        check: kind,
        value: def.value as number,
        inclusive: def.inclusive === true,
        ...abort,
        message,
      };
    }
    case "multiple_of": {
      if (!number(def.value)) {
        return unportable(kind, "its step is not a number");
      }
      const message = fails(
        { origin: "number", code: "not_multiple_of", divisor: def.value },
        [Number.MIN_VALUE, -Number.MIN_VALUE],
      );
      return message === undefined
        ? unportable(kind, DEPENDS)
        : { check: kind, value: def.value as number, ...abort, message };
    }
    case "number_format":
      return numberFormat(def, fails, abort);
    case "string_format":
      return stringFormat(def, fails, abort);
    default:
      return unportable(
        kind,
        kind === "custom"
          ? "it runs a function"
          : kind === "overwrite"
          ? "it changes the value"
          : "it is not a check of a JSON value",
      );
  }
}

type Fails = (
  issue: Issue,
  values: readonly [unknown, unknown],
) => string | undefined;

function numberFormat(
  def: Record<string, unknown>,
  fails: Fails,
  abort: { abort?: true },
): Check {
  const format = typeof def.format === "string" ? def.format : "float64";
  const range = NUMBER_FORMATS[format];
  if (range === undefined) {
    return unportable("number_format", `the format ${format} is unknown`);
  }
  const [minimum, maximum] = range;
  const integer = format.includes("int");
  const notInteger = integer
    ? fails(
      { expected: "int", format, code: "invalid_type", continue: false },
      [0.5, -1.5],
    )
    : undefined;
  const unsafe = (code: "too_small" | "too_big") =>
    integer
      ? fails(
        code === "too_small"
          ? {
            code,
            minimum: Number.MIN_SAFE_INTEGER,
            origin: "int",
            inclusive: true,
          }
          : {
            code,
            maximum: Number.MAX_SAFE_INTEGER,
            origin: "int",
            inclusive: true,
          },
        code === "too_small" ? [-(2 ** 60), -(2 ** 61)] : [2 ** 60, 2 ** 61],
      )
      : undefined;
  const unsafeSmall = unsafe("too_small");
  const unsafeBig = unsafe("too_big");
  const tooSmall = fails(
    { origin: "number", code: "too_small", minimum, inclusive: true },
    [-Infinity, minimum * 2],
  );
  const tooBig = fails(
    { origin: "number", code: "too_big", maximum, inclusive: true },
    [Infinity, maximum * 2],
  );
  const words = [
    tooSmall,
    tooBig,
    ...(integer ? [notInteger, unsafeSmall, unsafeBig] : []),
  ];
  if (words.some((each) => each === undefined)) {
    return unportable("number_format", DEPENDS);
  }
  return {
    check: "number_format",
    format,
    minimum,
    maximum,
    ...abort,
    ...(integer && { notInteger, unsafeSmall, unsafeBig }),
    tooSmall: tooSmall!,
    tooBig: tooBig!,
  };
}

function stringFormat(
  def: Record<string, unknown>,
  fails: Fails,
  abort: { abort?: true },
): Check {
  const format = typeof def.format === "string" ? def.format : "unknown";
  const values = ["", "\u0000"] as const;
  const issue = { origin: "string", code: "invalid_format", format };

  if (format === "starts_with" || format === "ends_with") {
    const key = format === "starts_with" ? "prefix" : "suffix";
    const text = def[key];
    const message = fails({ ...issue, [key]: text }, values);
    return message === undefined
      ? unportable(format, DEPENDS)
      : format === "starts_with"
      ? { check: format, prefix: text as string, ...abort, message }
      : { check: format, suffix: text as string, ...abort, message };
  }
  if (format === "includes") {
    if (def.position !== undefined) {
      return unportable(
        format,
        "a position counts UTF-16 code units, which other languages do not",
      );
    }
    const message = fails({ ...issue, includes: def.includes }, values);
    return message === undefined ? unportable(format, DEPENDS) : {
      check: format,
      includes: def.includes as string,
      ...abort,
      message,
    };
  }

  if (FUNCTION_FORMATS.has(format)) {
    return unportable(format, "Zod checks it with a function");
  }
  if (typeof def.fn === "function" && !PATTERN_FORMATS.test(format)) {
    return unportable(format, "it runs a function");
  }
  const pattern = def.pattern;
  if (!(pattern instanceof RegExp)) {
    return unportable(format, "it has no pattern");
  }
  if (!PORTABLE_FLAGS.test(pattern.flags)) {
    return unportable(
      format,
      `the flags ${pattern.flags} are read otherwise by other engines`,
    );
  }
  if (pattern.flags.includes("i") && caseless(pattern.source) === undefined) {
    return unportable(
      format,
      "under the i flag, a backreference ignores case, which no other engine does as JavaScript",
    );
  }
  const message = fails({ ...issue, pattern: pattern.toString() }, values);
  return message === undefined ? unportable(format, DEPENDS) : {
    check: "pattern",
    format,
    pattern: pattern.source,
    // `test()` starts from 0 each time Zod calls it: `g` and `d` change
    // nothing.
    flags: pattern.flags.replace(/[gd]/g, ""),
    ...abort,
    message,
  };
}
