/**
 * A contract as Rust data.
 *
 * Each JSON Schema becomes a `static` of the runtime's `Schema` type: a
 * struct literal that sets the keywords the schema has. The compiler
 * checks it, nothing is parsed when the server starts, and the members of
 * an object keep the order the contract has them in, which is the order
 * issues are reported in.
 *
 * A definition (`$defs`) is a static of its own, and a reference is the
 * address of a static, also when a schema refers to itself.
 *
 * What a value has to satisfy besides its type is a list of `Check`s, in
 * the order Zod runs them (`checksOf()`): the runtime reads no keyword of
 * JSON Schema for it, and words no issue of a check itself. A check no
 * runtime can run is not written: the generator refused it, or was told
 * to leave it out.
 *
 * @module
 */

import { withoutCase } from "../contract/caseless.ts";
import {
  type Check,
  checksOf,
  type LengthWords,
  withoutConstraintParts,
} from "../contract/checks.ts";
import type { JsonSchema } from "../contract/index.ts";
import { discriminatorOf } from "../contract/types.ts";

type Json = Readonly<Record<string, unknown>>;

/** The widest line written; the module is not formatted by rustfmt. */
const WIDTH = 100;

/** A string as a Rust string literal: plain if it can be, else raw. */
export function rustString(text: string): string {
  const control = [...text].some((c) => c.codePointAt(0)! < 0x20);
  if (control) {
    // A raw string has no escapes: control characters are written as
    // escapes in a plain one.
    const escaped = [...text].map((c) => {
      if (c === "\\" || c === '"') return `\\${c}`;
      if (c === "\n") return "\\n";
      if (c === "\r") return "\\r";
      if (c === "\t") return "\\t";
      const code = c.codePointAt(0)!;
      return code < 0x20 ? `\\u{${code.toString(16)}}` : c;
    }).join("");
    return `"${escaped}"`;
  }
  if (!/[\\"]/.test(text)) return `"${text}"`;
  // As few `#` as it takes for the text not to end the literal.
  let hashes = text.includes('"') ? 1 : 0;
  for (const match of text.matchAll(/"(#+)/g)) {
    hashes = Math.max(hashes, (match[1]?.length ?? 0) + 1);
  }
  const fence = "#".repeat(hashes);
  return `r${fence}"${text}"${fence}`;
}

/** Digits in groups of three, as Rust literals are written. */
function grouped(digits: string): string {
  return digits.length < 5 ? digits : digits.replace(/\B(?=(\d{3})+$)/g, "_");
}

/** A whole number as a Rust integer literal. */
export function rustInteger(value: number): string {
  const digits = BigInt(Math.abs(value)).toString();
  return `${value < 0 ? "-" : ""}${grouped(digits)}`;
}

/** A number as a Rust `f64` literal. */
export function rustFloat(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e21) {
    return `${rustInteger(value)}.0`;
  }
  const text = String(value).replace("e+", "e");
  return /[.e]/.test(text) ? text : `${text}.0`;
}

/**
 * A Rust expression to lay out: text, a struct literal, or a call with one
 * argument.
 */
type Expression =
  | string
  | {
    readonly name: string;
    readonly fields: readonly (readonly [string, Expression])[];
  }
  | { readonly call: string; readonly argument: Expression };

/** An expression on one line. */
function flat(expression: Expression): string {
  if (typeof expression === "string") return expression;
  if ("call" in expression) {
    return `${expression.call}(${flat(expression.argument)})`;
  }
  const fields = expression.fields.map(([name, value]) =>
    `${name}: ${flat(value)}`
  );
  return `${expression.name} { ${fields.join(", ")} }`;
}

/**
 * An expression on one line if it fits, else a struct literal with a
 * field per line, as rustfmt breaks it.
 *
 * @param indent Columns the expression's own line starts at.
 * @param lead Columns before the expression on its first line.
 * @param trail Characters after it on its last line.
 */
function laidOut(
  expression: Expression,
  indent: number,
  lead: number,
  trail: number,
): string {
  const line = flat(expression);
  if (typeof expression === "string" || lead + line.length + trail <= WIDTH) {
    return line;
  }
  if ("call" in expression) {
    const head = `${expression.call}(`;
    return `${head}${
      laidOut(expression.argument, indent, lead + head.length, trail + 1)
    })`;
  }
  const inner = indent + 4;
  return [
    `${expression.name} {`,
    ...expression.fields.map(([name, value]) =>
      `${" ".repeat(inner)}${name}: ${
        laidOut(value, inner, inner + name.length + 2, 1)
      },`
    ),
    `${" ".repeat(indent)}}`,
  ].join("\n");
}

const TYPES: Readonly<Record<string, string>> = {
  null: "Type::Null",
  boolean: "Type::Boolean",
  integer: "Type::Integer",
  number: "Type::Number",
  string: "Type::String",
  array: "Type::Array",
  object: "Type::Object",
};

/** Renders the operations and schemas of a module as statics. */
export class RustContract {
  private readonly statics: string[][] = [];
  private readonly operations: string[][] = [];
  /** The static of each distinct pattern, by its flags and its text. */
  private readonly patterns = new Map<
    string,
    { readonly name: string; readonly source: string; readonly flags: string }
  >();
  /**
   * The static of each distinct list of checks, by its rows: an API has
   * a few lists and many schemas that have one.
   */
  private readonly checkLists = new Map<string, string>();
  private readonly checkStatics: string[][] = [];
  /** Documents already written, by content: their static. */
  private readonly written = new Map<string, string>();
  /** The names of statics; `PATTERNS` is the array of every pattern. */
  private readonly names = new Set<string>(["PATTERNS"]);
  /** The runtime names the statics use, for the module's imports. */
  private readonly used = new Set<string>(["Schema"]);

  /**
   * The name of the static that holds a schema. The same schema under a
   * second name is the first static again.
   *
   * @param name Name for the static, in constant case.
   */
  define(name: string, schema: JsonSchema): string {
    const content = JSON.stringify(schema);
    const existing = this.written.get(content);
    if (existing !== undefined) return existing;

    const { $defs, $schema: _dialect, ...root } = schema as Json & {
      $defs?: Record<string, Json> | undefined;
    };
    const unique = this.unique(name);
    this.written.set(content, unique);

    // Each definition is a static named after the document it is in.
    const definitions = new Map<string, string>();
    for (const key of Object.keys($defs ?? {})) {
      const suffix = key.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
        .toUpperCase();
      definitions.set(key, this.unique(`${unique}_${suffix || "DEF"}`));
    }
    const target = (reference: string): string => {
      if (reference === "#") return unique;
      const key = reference.replace(/^#\/\$defs\//, "");
      const found = definitions.get(key);
      if (!found) throw new Error(`Unresolved reference ${reference}`);
      return found;
    };

    // The member that decides the alternative of a union, as the type
    // graph finds it: the checker and the types agree on it.
    const document = { root, defs: $defs ?? {} };
    const tag = (alternatives: readonly Json[]) =>
      discriminatorOf(alternatives, document);

    this.write(unique, root, target, tag);
    for (const [key, definition] of definitions) {
      const defSchema = $defs?.[key];
      if (defSchema) this.write(definition, defSchema, target, tag);
    }
    return unique;
  }

  /**
   * The static that describes an operation: its name for the log and the
   * schemas of its parts.
   *
   * @param name Name for the static, in constant case.
   */
  operation(
    name: string,
    parts: {
      readonly label: string;
      readonly params?: string | undefined;
      readonly query?: string | undefined;
      readonly body?: string | undefined;
      readonly headers?: string | undefined;
      readonly response?: string | undefined;
    },
  ): string {
    const unique = this.unique(name);
    const part = (schema: string | undefined) =>
      schema ? `Some(&${schema})` : "None";
    this.used.add("Operation");
    this.operations.push([
      `    pub(super) static ${unique}: Operation = Operation {`,
      `        name: ${rustString(parts.label)},`,
      `        params: ${part(parts.params)},`,
      `        query: ${part(parts.query)},`,
      `        body: ${part(parts.body)},`,
      `        headers: ${part(parts.headers)},`,
      `        response: ${part(parts.response)},`,
      "    };",
    ]);
    return unique;
  }

  /** The source of the `contract` module. */
  render(): string[] {
    const imports = [...this.used].sort();
    return [
      "/// The contract as data: the operations, and the schemas the runtime",
      "/// checks their requests and responses against.",
      "#[rustfmt::skip]",
      "mod contract {",
      `    use super::runtime::${
        imports.length === 1 ? imports[0] : `{${imports.join(", ")}}`
      };`,
      ...this.operations.flatMap((lines) => ["", ...lines]),
      ...this.statics.flatMap((lines) => ["", ...lines]),
      ...this.checkStatics.flatMap((lines) => ["", ...lines]),
      ...this.patternStatics(),
      "}",
    ];
  }

  /** Whether a schema of the contract has a pattern. */
  get hasPatterns(): boolean {
    return this.patterns.size > 0;
  }

  // ---------------------------------------------------------------------------

  /** The patterns, and the list the router compiles when it is built. */
  private patternStatics(): string[] {
    if (this.patterns.size === 0) return [];
    const patterns = [...this.patterns.values()];
    return [
      "",
      "    /// Every pattern of the contract: compiled when the router is built.",
      `    pub(super) static PATTERNS: &[&Pattern] = &[${
        patterns.map(({ name }) => `&${name}`).join(", ")
      }];`,
      ...patterns.flatMap(({ name, source, flags }) => [
        "",
        flags === ""
          ? `    static ${name}: Pattern = Pattern::new(${rustString(source)});`
          : `    static ${name}: Pattern = Pattern::with_flags(${
            rustString(source)
          }, ${rustString(flags)});`,
      ]),
    ];
  }

  /** The static that holds a list of checks. */
  private checkList(
    checks: readonly Exclude<Check, { check: "unportable" }>[],
  ): string {
    const key = JSON.stringify(checks);
    let name = this.checkLists.get(key);
    if (name === undefined) {
      name = this.unique(`CHECKS_${this.checkLists.size + 1}`);
      this.checkLists.set(key, name);
      this.used.add("Check");
      this.used.add("Rule");
      this.checkStatics.push([
        `    static ${name}: &[Check] = &[`,
        ...checks.map((check) =>
          `        ${laidOut(this.check(check), 8, 8, 1)},`
        ),
        "    ];",
      ]);
    }
    return name;
  }

  private unique(name: string): string {
    let candidate = name;
    for (let i = 2; this.names.has(candidate); i++) candidate = `${name}_${i}`;
    this.names.add(candidate);
    return candidate;
  }

  private write(
    name: string,
    schema: Json,
    target: (reference: string) => string,
    tag: (alternatives: readonly Json[]) => string | undefined,
  ): void {
    const head = `pub(super) static ${name}: Schema = `;
    const body = this.literal(schema, target, tag, 4, head.length);
    this.statics.push(`    ${head}${body};`.split("\n"));
  }

  /**
   * A schema as a `Schema` literal.
   *
   * @param indent Columns the literal's own line starts at.
   * @param lead Columns before the literal on its first line.
   */
  private literal(
    schema: unknown,
    target: (reference: string) => string,
    tag: (alternatives: readonly Json[]) => string | undefined,
    indent: number,
    lead = 0,
  ): string {
    if (typeof schema !== "object" || schema === null) return "Schema::ANY";
    const rules = schema as Json;
    const inner = indent + 4;
    const nested = (value: unknown, at = inner) =>
      this.literal(value, target, tag, at);
    const list = (values: readonly unknown[], at = inner) =>
      values.length === 0 ? "&[]" : [
        "&[",
        ...values.map((value) =>
          `${" ".repeat(at + 4)}${nested(value, at + 4)},`
        ),
        `${" ".repeat(at)}]`,
      ].join("\n");
    // Where the address of a schema is taken, a reference is the static.
    const address = (value: unknown) => {
      const keys = Object.keys(value as Json);
      const reference = (value as Json).$ref;
      return keys.length === 1 && typeof reference === "string"
        ? target(reference)
        : nested(value);
    };
    const fields: [string, string][] = [];
    const set = (name: string, values: string[]) => {
      const first = values[0];
      if (first !== undefined) fields.push([name, first]);
    };

    if (typeof rules.$ref === "string") {
      set("reference", [`Some(&${target(rules.$ref)})`]);
    }
    const types = Array.isArray(rules.type)
      ? rules.type as string[]
      : typeof rules.type === "string"
      ? [rules.type]
      : [];
    if (types.length > 0) {
      this.used.add("Type");
      set("types", [`&[${types.map((type) => TYPES[type]).join(", ")}]`]);
    }
    if ("const" in rules) {
      set(
        "constant",
        [this.scalar(rules.const)].flatMap((literal) =>
          literal ? [`Some(${literal})`] : []
        ),
      );
    }
    if (Array.isArray(rules.enum)) {
      const options = rules.enum.map((option) => this.scalar(option));
      if (options.every((option) => option !== undefined)) {
        set("options", [`Some(&[${options.join(", ")}])`]);
      }
    }
    const alternatives = rules.anyOf ?? rules.oneOf;
    if (Array.isArray(alternatives)) {
      set("any_of", [`Some(${list(alternatives)})`]);
      const decides = tag(alternatives as Json[]);
      if (decides !== undefined) set("tag", [`Some(${rustString(decides)})`]);
    }
    // The parts of an `allOf` that only constrain are checks of this
    // schema; any other part is a schema the value is checked against.
    const constrains = withoutConstraintParts(rules) !== undefined;
    if (Array.isArray(rules.allOf) && !constrains) {
      set("all_of", [`Some(${list(rules.allOf)})`]);
    }
    const checks = checksOf(
      rules,
      constrains ? rules.allOf as JsonSchema[] : [],
    ).filter((check) => check.check !== "unportable");
    if (checks.length > 0) set("checks", [this.checkList(checks)]);
    if (typeof rules.items === "object" && rules.items !== null) {
      set("items", [`Some(&${address(rules.items)})`]);
    }
    if (Array.isArray(rules.prefixItems)) {
      set("prefix_items", [`Some(${list(rules.prefixItems)})`]);
    }
    if (typeof rules.properties === "object" && rules.properties !== null) {
      const members = Object.entries(rules.properties as Json).map((
        [name, member],
      ) =>
        `${" ".repeat(inner + 4)}(${rustString(name)}, ${
          nested(member, inner + 4)
        }),`
      );
      set("properties", [
        members.length === 0
          ? "Some(&[])"
          : ["Some(&[", ...members, `${" ".repeat(inner)}])`].join("\n"),
      ]);
    }
    if (Array.isArray(rules.required) && rules.required.length > 0) {
      set("required", [
        `&[${(rules.required as string[]).map(rustString).join(", ")}]`,
      ]);
    }
    const additional = rules.additionalProperties;
    if (additional === false) {
      this.used.add("Additional");
      set("additional", ["Additional::Refused"]);
    } else if (typeof additional === "object" && additional !== null) {
      this.used.add("Additional");
      set("additional", [`Additional::Each(&${address(additional)})`]);
    }

    if (fields.length === 0) return "Schema::ANY";
    const pairs = fields.map(([name, value]) => `${name}: ${value}`);
    const line = `Schema { ${pairs.join(", ")}, ..Schema::ANY }`;
    if (!line.includes("\n") && indent + lead + line.length + 2 <= WIDTH) {
      return line;
    }
    return [
      "Schema {",
      ...pairs.map((pair) => `${" ".repeat(inner)}${pair},`),
      `${" ".repeat(inner)}..Schema::ANY`,
      `${" ".repeat(indent)}}`,
    ].join("\n");
  }

  /**
   * The static that holds a pattern: one for every distinct text and
   * flags.
   */
  private pattern(given: string, givenFlags: string): string {
    // Under `i`, the pattern is spelled out without it.
    const { source, flags } = withoutCase(given, givenFlags);
    const key = `${flags}/${source}`;
    let pattern = this.patterns.get(key);
    if (pattern === undefined) {
      pattern = {
        name: this.unique(`PATTERN_${this.patterns.size + 1}`),
        source,
        flags,
      };
      this.patterns.set(key, pattern);
      this.used.add("Pattern");
    }
    return pattern.name;
  }

  /** A check as a `Check` expression. */
  private check(check: Exclude<Check, { check: "unportable" }>): Expression {
    const text = rustString;
    const words = (words: LengthWords): Expression => {
      this.used.add("LengthWords");
      return {
        name: "LengthWords",
        fields: [["string", text(words.string)], ["array", text(words.array)]],
      };
    };
    const rule = (name: string, fields: [string, Expression][]) => ({
      name: `Rule::${name}`,
      fields,
    });
    let expression: Expression;
    switch (check.check) {
      case "min_length":
        expression = rule("MinLength", [
          ["minimum", rustInteger(check.minimum)],
          ["message", words(check.message)],
        ]);
        break;
      case "max_length":
        expression = rule("MaxLength", [
          ["maximum", rustInteger(check.maximum)],
          ["message", words(check.message)],
        ]);
        break;
      case "length_equals":
        expression = rule("LengthEquals", [
          ["length", rustInteger(check.length)],
          ["too_small", words(check.tooSmall)],
          ["too_big", words(check.tooBig)],
        ]);
        break;
      case "greater_than":
      case "less_than":
        expression = rule(
          check.check === "greater_than" ? "GreaterThan" : "LessThan",
          [
            ["value", rustFloat(check.value)],
            ["inclusive", String(check.inclusive)],
            ["message", text(check.message)],
          ],
        );
        break;
      case "multiple_of":
        expression = rule("MultipleOf", [
          ["value", rustFloat(check.value)],
          ["message", text(check.message)],
        ]);
        break;
      case "number_format": {
        let integer: Expression = "None";
        if (check.notInteger !== undefined) {
          this.used.add("IntegerWords");
          integer = {
            call: "Some",
            argument: {
              name: "IntegerWords",
              fields: [
                ["not_integer", text(check.notInteger)],
                ["unsafe_small", text(check.unsafeSmall ?? "")],
                ["unsafe_big", text(check.unsafeBig ?? "")],
              ],
            },
          };
        }
        expression = rule("NumberFormat", [
          ["minimum", rustFloat(check.minimum)],
          ["maximum", rustFloat(check.maximum)],
          ["integer", integer],
          ["too_small", text(check.tooSmall)],
          ["too_big", text(check.tooBig)],
        ]);
        break;
      }
      case "pattern":
        expression = rule("Pattern", [
          ["pattern", `&${this.pattern(check.pattern, check.flags)}`],
          ["message", text(check.message)],
        ]);
        break;
      case "starts_with":
        expression = rule("StartsWith", [
          ["prefix", text(check.prefix)],
          ["message", text(check.message)],
        ]);
        break;
      case "ends_with":
        expression = rule("EndsWith", [
          ["suffix", text(check.suffix)],
          ["message", text(check.message)],
        ]);
        break;
      case "includes":
        expression = rule("Includes", [
          ["infix", text(check.includes)],
          ["message", text(check.message)],
        ]);
        break;
    }
    return {
      call: check.abort ? "Check::aborting" : "Check::new",
      argument: expression,
    };
  }

  /** A constant or an option as a `Literal`, if it is a scalar. */
  private scalar(value: unknown): string | undefined {
    this.used.add("Literal");
    if (value === null) return "Literal::Null";
    if (typeof value === "boolean") return `Literal::Bool(${value})`;
    if (typeof value === "number") {
      return `Literal::Number(${rustFloat(value)})`;
    }
    if (typeof value === "string") return `Literal::Text(${rustString(value)})`;
    return undefined;
  }
}
