/**
 * A schema of a contract as Python data.
 *
 * The generated FastAPI module checks a request against the contract's
 * JSON Schema, which it carries as a dict: the schema as the contract has
 * it, so the module can also show it where FastAPI describes the API.
 * Three things are done to it:
 *
 * - `$schema` is left out: it names the dialect, for a reader of a
 *   document
 * - a union whose alternatives are told apart by one member gets that
 *   member's name as `discriminator`, the keyword OpenAPI has for it. The
 *   type graph finds the member (`discriminatorOf()`), so the checker and
 *   the types of every language agree on it
 * - a long pattern is the name of a constant, which the models share
 * - every node has its checks under `x-checks` (`checksOf()`): the rows
 *   extraction wrote, or, in a contract written by hand, the rows its
 *   keywords state. The checker reads nothing else to check a value
 *   besides its type, and words nothing itself. The parts of an `allOf`
 *   that only constrain have no rows: the node they are in has theirs
 *
 * @module
 */

import { withoutCase } from "../contract/caseless.ts";
import {
  type Check,
  CHECKS,
  checksOf,
  withoutConstraintParts,
} from "../contract/checks.ts";
import type { JsonSchema } from "../contract/index.ts";
import { discriminatorOf } from "../contract/types.ts";
import { assignment } from "./format.ts";
import { pythonLiteral, type PythonModels } from "./models.ts";

type Json = Readonly<Record<string, unknown>>;

/** Keywords whose value is a schema. */
const SCHEMA = new Set([
  "items",
  "additionalProperties",
  "propertyNames",
  "contains",
  "not",
]);

/** Keywords whose value is a list of schemas. */
const SCHEMAS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

/** Keywords whose value is schemas by name. */
const NAMED = new Set(["properties", "$defs", "patternProperties"]);

/**
 * The lists of checks of a module, each a constant: an API has a few
 * lists and many schemas that have one.
 */
export class CheckLists {
  private readonly names = new Map<string, string>();

  /** The constant that holds a list, given as a list display. */
  name(display: string): string {
    let name = this.names.get(display);
    if (name === undefined) {
      name = `_CHECKS_${this.names.size + 1}`;
      this.names.set(display, name);
    }
    return name;
  }

  /** How many lists there are. */
  get size(): number {
    return this.names.size;
  }

  /** The constants, in the order they were named. */
  definitions(): string[] {
    return [...this.names].flatMap(([display, name], index) => [
      ...(index === 0 ? [] : [""]),
      ...assignment(0, name, "list[_Check]", display),
    ]);
  }
}

/**
 * A schema as a Python dict display, on one line: `format.ts` breaks it.
 *
 * @param models Where the constant of a long pattern is defined.
 * @param options `checks`: where the lists of checks are defined, or
 *   `false` for a schema that only describes, which has no `x-checks`.
 */
export function schemaLiteral(
  schema: JsonSchema,
  models: PythonModels,
  options: { readonly checks: CheckLists | false },
): string {
  const lists = options.checks;
  const root = schema as Json;
  const document = {
    root,
    defs: (root.$defs ?? {}) as Readonly<Record<string, Json>>,
  };

  /** A check as a dict display; a pattern is shared with the models. */
  const row = (given: Check): string => {
    // Under `i`, the pattern is spelled out without it.
    const check = given.check === "pattern"
      ? (({ source, flags }) => ({ ...given, pattern: source, flags }))(
        withoutCase(given.pattern, given.flags),
      )
      : given;
    const entries = Object.entries(check).map(([key, member]) =>
      `${pythonLiteral(key)}: ${
        key === "pattern" && check.check === "pattern"
          ? models.patternText(
            check.pattern,
            check.format === "regex" ? undefined : check.format,
          )
          : pythonLiteral(member)
      }`
    );
    return `{${entries.join(", ")}}`;
  };

  /**
   * @param part Whether the schema is a part of an `allOf` that only
   *   constrains, whose checks are those of the node it is in.
   */
  const render = (value: unknown, part = false): string => {
    // `true` and `false` are schemas too.
    if (typeof value !== "object" || value === null) {
      return pythonLiteral(value);
    }
    const rules = value as Json;
    const constrains = withoutConstraintParts(rules) !== undefined;
    const entries: [string, string][] = [];
    for (const [key, member] of Object.entries(rules)) {
      if (key === "$schema" || key === CHECKS) continue;
      if (key === "allOf" && constrains && Array.isArray(member)) {
        entries.push([
          key,
          `[${member.map((each) => render(each, true)).join(", ")}]`,
        ]);
      } else if (key === "pattern" && typeof member === "string") {
        entries.push([key, models.patternText(member, rules.format)]);
      } else if (NAMED.has(key)) {
        const named = Object.entries(member as Json).map(([name, each]) =>
          `${pythonLiteral(name)}: ${render(each)}`
        );
        entries.push([key, `{${named.join(", ")}}`]);
      } else if (SCHEMAS.has(key) && Array.isArray(member)) {
        entries.push([
          key,
          `[${member.map((each) => render(each)).join(", ")}]`,
        ]);
      } else if (SCHEMA.has(key)) {
        entries.push([key, render(member)]);
      } else {
        entries.push([key, pythonLiteral(member)]);
      }
    }
    // A check no runtime can run is not written: the generator refused
    // it, or was told to leave it out.
    const checks = part || lists === false ? [] : checksOf(
      rules,
      constrains ? rules.allOf as JsonSchema[] : [],
    ).filter((check) => check.check !== "unportable");
    if (lists !== false && checks.length > 0) {
      entries.push([CHECKS, lists.name(`[${checks.map(row).join(", ")}]`)]);
    }
    const alternatives = rules.anyOf ?? rules.oneOf;
    if (Array.isArray(alternatives) && !("discriminator" in rules)) {
      const tag = discriminatorOf(alternatives as Json[], document);
      if (tag !== undefined) {
        entries.push([
          "discriminator",
          `{"propertyName": ${pythonLiteral(tag)}}`,
        ]);
      }
    }
    return `{${
      entries.map(([key, text]) => `${pythonLiteral(key)}: ${text}`).join(", ")
    }}`;
  };

  return render(root);
}
