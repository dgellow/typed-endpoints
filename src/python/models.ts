/**
 * JSON Schema to Pydantic models.
 *
 * Renders the schemas of a contract as Python source: a model class for
 * every object, and a type expression for everything else. What a Zod
 * schema checks is kept where Pydantic can state it: lengths, bounds,
 * patterns, literals, closed objects.
 *
 * Choices that keep the wire the same on both sides:
 *
 * - A string with a format (`date-time`, `uuid`) stays a `str` with its
 *   pattern. Parsing it into a `datetime` and writing it back can change
 *   the text.
 * - A field that may be absent is `T | None = None`; responses are
 *   written without the fields that were not set, so absent stays absent.
 *
 * And the module is written as Python is written (`ruff format` leaves it
 * alone, `ruff check` with every rule has nothing to say):
 *
 * - An attribute is in snake case and has an alias for its name on the
 *   wire. When most names are camel case the models share Pydantic's
 *   `to_camel` alias generator, and only the exceptions say their alias.
 * - What a member has to satisfy is in its `Field(...)`, not in an
 *   `Annotated[...]` around its type, unless the type is inside another.
 * - What the models have in common is in base classes, defined once.
 * - A long pattern is a constant with a name.
 * - Every class has a docstring: the description of its schema, or where
 *   the class is used.
 *
 * @module
 */

import type { Contract, JsonSchema } from "../contract/index.ts";
import {
  itemName,
  type NumberBounds,
  type ObjectDefinition,
  TypeGraph,
  type TypeNode,
} from "../contract/types.ts";
import {
  assignment,
  docstring,
  type ImportTable,
  quoted,
  splitTop,
  stringConstant,
  stringLiteral,
} from "./format.ts";

/** Python keywords and names a Pydantic model already uses. */
const RESERVED: ReadonlySet<string> = new Set([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
  "match",
  "case",
  "type",
  "self",
  "copy",
  "dict",
  "json",
  "schema",
  "validate",
  "construct",
  "parse_obj",
  "parse_raw",
  "from_orm",
]);

/**
 * Keywords only where a statement starts with them: names elsewhere. A
 * method is still not given one, which a later annotation in its class
 * would read (`type[...]`).
 */
const SOFT_KEYWORDS: ReadonlySet<string> = new Set(["case", "match", "type"]);

/** The largest integer Zod's `int()` accepts: `Number.MAX_SAFE_INTEGER`. */
const SAFE_INTEGER = 9007199254740991;

/**
 * Names at the top of a generated module that no class may have: the
 * builtins that start with a capital, and what the modules define for
 * themselves. A generator adds what it imports. A schema with one of
 * these ids is given the next free name.
 */
export const RESERVED_NAMES: readonly string[] = [
  // Python's builtins.
  "ArithmeticError",
  "AssertionError",
  "AttributeError",
  "BaseException",
  "BaseExceptionGroup",
  "BlockingIOError",
  "BrokenPipeError",
  "BufferError",
  "BytesWarning",
  "ChildProcessError",
  "ConnectionAbortedError",
  "ConnectionError",
  "ConnectionRefusedError",
  "ConnectionResetError",
  "DeprecationWarning",
  "EOFError",
  "Ellipsis",
  "EncodingWarning",
  "EnvironmentError",
  "Exception",
  "ExceptionGroup",
  "False",
  "FileExistsError",
  "FileNotFoundError",
  "FloatingPointError",
  "FutureWarning",
  "GeneratorExit",
  "IOError",
  "ImportError",
  "ImportWarning",
  "IndentationError",
  "IndexError",
  "InterruptedError",
  "IsADirectoryError",
  "KeyError",
  "KeyboardInterrupt",
  "LookupError",
  "MemoryError",
  "ModuleNotFoundError",
  "NameError",
  "None",
  "NotADirectoryError",
  "NotImplemented",
  "NotImplementedError",
  "OSError",
  "OverflowError",
  "PendingDeprecationWarning",
  "PermissionError",
  "ProcessLookupError",
  "PythonFinalizationError",
  "RecursionError",
  "ReferenceError",
  "ResourceWarning",
  "RuntimeError",
  "RuntimeWarning",
  "StopAsyncIteration",
  "StopIteration",
  "SyntaxError",
  "SyntaxWarning",
  "SystemError",
  "SystemExit",
  "TabError",
  "TimeoutError",
  "True",
  "TypeError",
  "UnboundLocalError",
  "UnicodeDecodeError",
  "UnicodeEncodeError",
  "UnicodeError",
  "UnicodeTranslateError",
  "UnicodeWarning",
  "UserWarning",
  "ValueError",
  "Warning",
  "ZeroDivisionError",
  // Defined by the generated modules.
  "ApiError",
  "AsyncClient",
  "Client",
  "EventError",
  "Fail",
  "Handlers",
  "InvalidRequest",
  "InvalidRequestIssue",
  "Ok",
  "PaginationError",
  "PathError",
  "Reply",
  "ResponseError",
  "SafeInt",
];

/** Every name a table of imports can bring into a module. */
export function importedNames(table: readonly ImportTable[]): string[] {
  return table.flatMap((section) =>
    section.flatMap(([module, names]) =>
      names.length > 0 ? names : [module.split(".")[0] ?? module]
    )
  );
}

/** `usersRetrieve`, `users-list`, `user_posts` as `UsersRetrieve`... */
export function pascalCase(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== "");
  const joined = words
    .map((word) => word.slice(0, 1).toUpperCase() + word.slice(1))
    .join("");
  return /^[0-9]/.test(joined) ? `_${joined}` : joined || "_";
}

/** `usersRetrieve` as `users_retrieve`. */
export function snakeCase(name: string): string {
  const snake = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const safe = /^[0-9]/.test(snake) ? `_${snake}` : snake || "_";
  return RESERVED.has(safe) ? `${safe}_` : safe;
}

/** Names of Python's own that an argument should not take. */
const BUILTINS: ReadonlySet<string> = new Set([
  "all",
  "any",
  "bytes",
  "dir",
  "filter",
  "format",
  "hash",
  "help",
  "id",
  "input",
  "iter",
  "len",
  "list",
  "map",
  "max",
  "min",
  "next",
  "object",
  "open",
  "print",
  "range",
  "set",
  "str",
  "sum",
  "type",
  "vars",
  "zip",
]);

/** The name of an argument for a value called `name`: `id` is `id_`. */
export function argumentName(name: string): string {
  const snake = snakeCase(name);
  return BUILTINS.has(snake) ? `${snake}_` : snake;
}

/**
 * The status of the success of an operation's `response`, under which the
 * contract has the headers of that success: the one the operation sets,
 * else 200 with a response and 204 without.
 */
export function ownStatus(
  operation: {
    readonly status?: number | undefined;
    readonly response?: unknown;
  },
): number {
  return operation.status ?? (operation.response ? 200 : 204);
}

/** A JSON value as a Python literal. */
export function pythonLiteral(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return quoted(value);
  if (Array.isArray(value)) return `[${value.map(pythonLiteral).join(", ")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([key, member]) => `${JSON.stringify(key)}: ${pythonLiteral(member)}`);
  return `{${entries.join(", ")}}`;
}

/** The attribute a field is: its wire name in snake case, usable in Python. */
function attributeName(wireName: string): string {
  const snake = wireName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const named = snake === "" || /^[0-9]/.test(snake) ? `field_${snake}` : snake;
  // `model_` is where Pydantic keeps its own names. A soft keyword is a
  // name in a class body, where nothing else is called by it.
  return (RESERVED.has(named) && !SOFT_KEYWORDS.has(named)) ||
      named.startsWith("model_")
    ? `${named}_`
    : named;
}

/** What Pydantic's `to_camel` makes of an attribute it is sure about. */
function camelCase(attribute: string): string | undefined {
  if (/^[a-z]+$/.test(attribute)) return attribute;
  if (!/^[a-z]+(_[a-z]+)+$/.test(attribute)) return undefined;
  return attribute.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

/** `a`, `a and b`, `a, b and c`. */
function listed(items: readonly string[]): string {
  return items.length <= 1
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * `_pattern()`, written when a member has a pattern. A pattern of the
 * contract is JavaScript's and stays as it is written there: the module
 * shows it in messages and descriptions. It is compiled once, as Python
 * reads it the same way. (The text is raw: it has no backtick.)
 */
const PATTERN = String.raw`
@functools.cache
def _pattern(source: str, flags: str = "") -> re.Pattern[str]:
    r"""Compile a pattern of the API as JavaScript reads it with flags m and s.

    There the classes for digits and for word characters are ASCII, and $ is
    the end of the text; with the m flag, ^ and $ are also either side of a
    line terminator, which is one of four characters. Here $ is also before
    a line break that ends the text, \Z is the end, and a line ends at a line
    feed only.
    """
    lines = "m" in flags

    def anchor(found: re.Match[str]) -> str:
        if found[0] == "$":
            return r"(?=[\n\r\u2028\u2029]|\Z)" if lines else r"\Z"
        if found[0] == "^" and lines:
            return r"(?:(?<=[\n\r\u2028\u2029])|\A)"
        return found[0]

    # An escape and a class are kept as they are: a $ in one is no end.
    ends = re.sub(r"\\.|\[(?:\\.|[^\]])*\]|[$^]", anchor, source, flags=re.DOTALL)
    return re.compile(ends, re.ASCII | (re.DOTALL if "s" in flags else 0))
`.trim();

/**
 * `_is_none()`, written when a member may be left out and null is not a
 * value of it. Python has one way to say that something is not there.
 */
const IS_NONE = `
def _is_none(value: object) -> bool:
    """Whether a member that may be left out is left out.

    None is how Python says that it is, and such a member is not written.
    Where null is a value of a member, None is that value: the member is
    written as null when it was set to None, and not at all when it was
    not set.
    """
    return value is None
`.trim();

/**
 * Written with the base class: the description of a model has no title
 * for a member. Pydantic would make one from the member's name, which
 * spells a wire name wrong (`createdAt` is "Createdat", `2fa` is "2Fa"),
 * and the contract has none.
 */
const UNTITLED = `
def _untitled(schema: dict[str, Any]) -> None:
    """Describe the members of a model without the titles Pydantic gives them."""
    members: dict[str, dict[str, Any]] = schema.get("properties", {})
    for member in members.values():
        member.pop("title", None)
`.trim();

/** A member of a model class. */
interface FieldInfo {
  /** The name on the wire. */
  readonly wire: string;
  readonly attribute: string;
  /** The annotation, with names not yet defined marked. */
  readonly type: string;
  /** The value a missing member takes, as Python writes it. */
  readonly fallback?: string | undefined;
  /** What the member has to satisfy: arguments of its `Field(...)`. */
  readonly constraints: readonly string[];
  readonly description?: string | undefined;
}

/** A model class the module defines. */
interface ClassInfo {
  readonly kind: "class";
  readonly name: string;
  /** Whether values keep their JSON type (a body, a response). */
  readonly strict: boolean;
  readonly description?: string | undefined;
  readonly fields: readonly FieldInfo[];
  /** Whether the class refers to itself or to a class defined later. */
  readonly rebuild: boolean;
}

/** Something the module defines. */
type Definition =
  | ClassInfo
  /** Another name for a class: the same object in another place. */
  | { readonly kind: "alias"; readonly name: string; readonly target: string }
  /** A type that refers to itself. */
  | { readonly kind: "type"; readonly name: string; readonly text: string };

/** The base classes of the models, by what they add to the one before. */
const BASES = {
  model: {
    name: "_Model",
    parent: "BaseModel",
    doc: "What every model of this module has in common.",
  },
  json: {
    name: "_Json",
    parent: "_Model",
    doc: "A model of JSON: a value keeps the type it has there.",
  },
} as const;

type BaseKey = keyof typeof BASES;

/**
 * Collects the Python definitions for a set of schemas.
 *
 * `define(name, schema)` returns the Python type expression for the
 * schema and records the classes it needs. `render()` gives the source of
 * every class, in an order in which each is defined before it is used.
 */
export class PythonModels {
  private readonly definitions: Definition[] = [];
  /** The same definitions by name. */
  private readonly byName = new Map<string, Definition>();
  /** The types, their names and their identity: decided once, for all. */
  private readonly graph = new TypeGraph({
    // A Python class says whether a member has to be given.
    mergeSides: "closed",
    origin: (hint, origin) => {
      if (origin.kind === "member") {
        this.originate(
          hint,
          `The member \`${origin.wire}\` of \`${origin.of}\``,
        );
        return;
      }
      const of = this.origins.get(origin.of);
      const text = of
        ? `${of.slice(0, 1).toLowerCase()}${of.slice(1)}`
        : `\`${origin.of}\``;
      this.originate(
        hint,
        origin.value !== undefined
          ? `The alternative \`${origin.value}\` of ${text}`
          : `An alternative of ${text}`,
      );
    },
  });
  /** Definitions of the graph written as Python already: the name. */
  private readonly written = new Set<string>();
  /** Definitions of the graph being written: a reference is to itself. */
  private readonly building = new Set<string>();
  /** Where each class is used: as what, by which operations. */
  private readonly uses = new Map<string, Map<string, string[]>>();
  /** Where a class that is part of another comes from, by its name. */
  private readonly origins = new Map<string, string>();
  /** The constant of each long pattern, by its text. */
  private readonly patterns = new Map<string, string>();
  /** The base classes the models use. */
  private readonly bases = new Set<BaseKey>();
  /** Whether a member has a pattern. */
  private usesPatterns = false;
  /** Whether a member that may be left out is not written when it is None. */
  private usesIsNone = false;
  /** Whether a type expression used `SafeInt`. */
  usesSafeInt = false;
  /** Whether a definition is a `type` statement, which needs Python 3.12. */
  usesTypeStatement = false;

  /**
   * The Python type of a schema, named `name` if it needs a name (an
   * object becomes a class of that name; anything else an expression).
   *
   * @param name Class name for the root, e.g. `NotesUpdateBody`.
   * @param schema A JSON Schema document.
   * @param strict Whether values keep their JSON type (a body), or are
   * coerced from text (query and path parameters).
   */
  define(name: string, schema: JsonSchema, strict: boolean): string {
    return this.typeText(this.graph.define(name, schema, !strict), strict);
  }

  /**
   * Notes where a type is used, for the docstring of a class whose schema
   * has no description: "The response of `GET /notes/{id}`".
   *
   * @param type A type as `define()` gave it.
   * @param role What it is there: "response", "404 body".
   * @param operation The operation, as documentation names it.
   */
  describe(type: string, role: string, operation: string): void {
    const name = this.target(type);
    let roles = this.uses.get(name);
    if (!roles) this.uses.set(name, roles = new Map());
    roles.set(role, [...(roles.get(role) ?? []), operation]);
  }

  /**
   * The base class for a model the caller writes itself.
   *
   * @param strict Whether its values keep their JSON type.
   */
  base(strict: boolean): string {
    const key: BaseKey = strict ? "json" : "model";
    // A base class is defined after the one it extends.
    this.bases.add("model").add(key);
    return BASES[key].name;
  }

  /** The source of every definition. */
  render(): string[] {
    const classes = this.definitions.filter((d) => d.kind === "class");
    const generated = this.camelCase(classes);
    const lines: string[] = [];
    if (this.usesPatterns) lines.push(PATTERN, "", "");
    for (const [text, name] of this.patterns) {
      lines.push(...stringConstant(0, name, text));
    }
    if (this.patterns.size > 0) lines.push("", "");
    if (this.usesIsNone) lines.push(IS_NONE, "", "");
    if (this.bases.has("model")) lines.push(UNTITLED, "", "");

    for (const key of ["model", "json"] as const) {
      if (!this.bases.has(key)) continue;
      const { name, parent, doc } = BASES[key];
      const config = key === "model"
        ? [
          ...(generated ? ["alias_generator=to_camel"] : []),
          // JSON has no number that is not finite.
          "allow_inf_nan=False",
          "json_schema_extra=_untitled",
          "populate_by_name=True",
          'regex_engine="python-re"',
          "use_attribute_docstrings=True",
        ]
        : ["strict=True"];
      lines.push(
        `class ${name}(${parent}):`,
        ...docstring(4, doc),
        "",
        ...assignment(
          4,
          "model_config",
          undefined,
          `ConfigDict(${config.join(", ")})`,
        ),
        "",
        "",
      );
    }

    this.definitions.forEach((definition, i) => {
      if (definition.kind === "alias") {
        lines.push(`${definition.name} = ${definition.target}`);
      } else if (definition.kind === "type") {
        lines.push(
          ...assignment(
            0,
            `type ${definition.name}`,
            undefined,
            definition.text,
          ),
        );
      } else {
        lines.push(...this.classLines(definition, generated));
      }
      // Names for the same class stay together; a class stands apart.
      const next = this.definitions[i + 1];
      if (definition.kind === "class" || next?.kind !== definition.kind) {
        lines.push("", "");
      }
    });
    const rebuilds = classes.filter((d) => d.rebuild);
    if (rebuilds.length > 0) {
      for (const { name } of rebuilds) lines.push(`${name}.model_rebuild()`);
      lines.push("", "");
    }
    return lines;
  }

  /**
   * Whether the models share an alias generator: when more names on the
   * wire are camel case than would then have to say their alias.
   */
  private camelCase(classes: readonly ClassInfo[]): boolean {
    let covered = 0;
    let exceptions = 0;
    for (const { fields } of classes) {
      for (const { wire, attribute } of fields) {
        if (wire === attribute) {
          // With a generator, `created_at` on the wire is an exception.
          if (camelCase(attribute) !== wire) exceptions++;
        } else if (camelCase(attribute) === wire) {
          covered++;
        }
      }
    }
    return covered > exceptions;
  }

  private classLines(definition: ClassInfo, generated: boolean): string[] {
    const { name, strict } = definition;
    const lines = [
      `class ${name}(${this.base(strict)}):`,
      ...this.classDoc(definition),
    ];
    for (const field of definition.fields) {
      const { wire, attribute } = field;
      const expected = generated ? camelCase(attribute) : attribute;
      // A list or a dict as a default is made anew for every instance.
      const made = field.fallback === "[]"
        ? "default_factory=list"
        : field.fallback === "{}"
        ? "default_factory=dict"
        : field.fallback !== undefined && /^[[{]/.test(field.fallback)
        ? `default_factory=lambda: ${field.fallback}`
        : undefined;
      const options = [
        ...(made !== undefined
          ? [made]
          : field.constraints.length > 0 || expected !== wire
          ? (field.fallback === undefined ? [] : [`default=${field.fallback}`])
          : []),
        ...field.constraints,
        // Not `alias`: a type checker would then take the wire name for
        // the constructor's parameter, which Python cannot always spell.
        ...(expected === wire ? [] : [
          `validation_alias=${JSON.stringify(wire)}`,
          `serialization_alias=${JSON.stringify(wire)}`,
        ]),
      ];
      // A class that does not exist yet can only be named in a string,
      // and a string is not a type that `|` or `list[...]` accept
      // everywhere: the whole annotation is the string.
      const type = field.type.includes(FORWARD)
        ? annotation(field.type)
        : field.type;
      lines.push(
        ...(lines.length > 1 && lines.at(-1) !== "" &&
            (field.description !== undefined ||
              lines.at(-1)!.trimStart().startsWith('"""'))
          ? [""]
          : []),
        ...assignment(
          4,
          attribute,
          type,
          options.length > 0 ? `Field(${options.join(", ")})` : field.fallback,
        ),
        ...(field.description === undefined
          ? []
          : docstring(4, field.description, { verbatim: true })),
      );
    }
    return lines;
  }

  /** The docstring of a class: its description, or where it is used. */
  private classDoc(definition: ClassInfo): string[] {
    const { name, description } = definition;
    const used = this.described(name);
    const text = description ?? used?.text ?? this.origins.get(name) ??
      "An object of the API";
    let lines = docstring(4, text);
    if (description === undefined && used && lines.length > 1) {
      lines = docstring(4, `${used.summary}\n\n${used.detail}`);
    }
    return definition.fields.length > 0 ? [...lines, ""] : lines;
  }

  /** "The response of `GET /a` and `PUT /a`; the body of `POST /b`." */
  private described(
    name: string,
  ): { text: string; summary: string; detail: string } | undefined {
    const roles = this.uses.get(name);
    if (!roles) return undefined;
    // Roles the same operations give it are said together.
    const groups = new Map<string, string[]>();
    let count = 0;
    for (const [role, operations] of roles) {
      const of = listed(operations.map((label) => `\`${label}\``));
      if (!groups.has(of)) count += operations.length;
      groups.set(of, [...(groups.get(of) ?? []), role]);
    }
    const parts = [...groups].map(([of, named]) =>
      `the ${listed(named)} of ${of}`
    );
    const text = parts.join("; ");
    const sentence = `${text.slice(0, 1).toUpperCase()}${text.slice(1)}.`;
    return {
      text: sentence,
      // For a list that does not fit on the first line: what it is, then
      // the operations.
      summary: `The ${listed([...roles.keys()])} of ${count} operations.`,
      detail: groups.size === 1 ? `${[...groups.keys()][0]}.` : sentence,
    };
  }

  /** The class a name stands for. */
  private target(name: string): string {
    const definition = this.byName.get(name);
    return definition?.kind === "alias" ? this.target(definition.target) : name;
  }

  /** Add a definition, after every definition it uses. */
  private add(definition: Definition): void {
    this.definitions.push(definition);
    if (!this.byName.has(definition.name)) {
      this.byName.set(definition.name, definition);
    }
  }

  /** Whether a class of that name was defined, or the name claimed. */
  has(name: string): boolean {
    return this.graph.has(name);
  }

  /**
   * Keep names for the schemas that were given them (their ids), before
   * any class is defined: a name the module makes up for something else
   * (`SearchResult` for what the handler of `search` returns) then yields
   * to a schema of that name, whatever order they are met in.
   */
  reserve(names: Iterable<string>): void {
    this.graph.reserve(names);
  }

  /**
   * Names no class may have, not even a schema whose id it is: what the
   * module imports or defines, and Python's builtins. A schema with such
   * an id gets the next free name.
   */
  forbid(names: Iterable<string>): void {
    this.graph.forbid(names);
  }

  /** Whether a definition of the module has the name, or one is kept. */
  taken(name: string): boolean {
    return this.graph.taken(name);
  }

  /**
   * Take a name at the module's top level: the name, or the first free
   * one after it (`Name2`). The classes take theirs this way, and so does
   * whatever else a generator defines beside them (`<Op>Result`). With
   * `own`, the name is the id the thing was given, and a name kept for it
   * is its own.
   */
  claim(name: string, own = false): string {
    return this.graph.claim(name, own);
  }

  /**
   * Find the ids whose object is one thing on the input side of the
   * contract and another on the output side, before anything is defined:
   * a class says whether a member has to be given, so a default makes
   * the two sides two classes, `<Id>Input` and `<Id>Output`
   * (`TypeGraph.split()`).
   */
  split(contract: Contract): void {
    this.graph.split(contract);
  }

  // ---------------------------------------------------------------------------

  /**
   * A pattern as `Field(pattern=...)` takes it: compiled as JavaScript
   * reads it.
   */
  private pattern(source: string, format: unknown, flags = ""): string {
    const text = this.patternText(source, format);
    return flags === ""
      ? `_pattern(${text})`
      : `_pattern(${text}, ${stringLiteral(flags)})`;
  }

  /**
   * Has `_pattern()` written, for a module that compiles patterns that
   * are not in a model.
   */
  compilesPatterns(): void {
    this.usesPatterns = true;
  }

  /**
   * The text of a pattern, as JavaScript writes it: a literal, or the name
   * of a constant when the text is long or is what a format means.
   */
  patternText(source: string, format: unknown): string {
    this.usesPatterns = true;
    if (typeof format !== "string" && source.length <= 40) {
      return stringLiteral(source);
    }
    const known = this.patterns.get(source);
    if (known !== undefined) return known;
    const base = typeof format === "string"
      ? `_${format.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}_PATTERN`
      : "_PATTERN";
    const taken = new Set(this.patterns.values());
    let name = typeof format === "string" ? base : `${base}_1`;
    for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
    this.patterns.set(source, name);
    return name;
  }

  private integer(type: NumberBounds): string {
    const { ge, le, ...rest } = bounds(type);
    if (
      ge === -SAFE_INTEGER && le === SAFE_INTEGER &&
      Object.values(rest).every((value) => value === undefined)
    ) {
      this.usesSafeInt = true;
      return "SafeInt";
    }
    return constrained("int", { ge, le, ...rest });
  }

  /**
   * A type as Python writes it. A definition of the graph is written the
   * first time it is named, so the module defines what a class uses
   * before the class, and long patterns are numbered in the order the
   * schemas are read.
   */
  private typeText(type: TypeNode, strict: boolean): string {
    switch (type.kind) {
      case "any":
        return "Any";
      case "null":
        return "None";
      case "boolean":
        return "bool";
      case "string":
        return constrained(
          "str",
          { min_length: type.minLength, max_length: type.maxLength },
          type.pattern !== undefined
            ? [`pattern=${this.pattern(type.pattern, type.format, type.flags)}`]
            : [],
        );
      case "integer":
        return this.integer(type);
      case "number":
        return constrained("float", bounds(type));
      case "literal":
        return `Literal[${type.values.map(pythonLiteral).join(", ")}]`;
      case "array":
        return constrained(`list[${this.typeText(type.items, strict)}]`, {
          min_length: type.minItems,
          max_length: type.maxItems,
        });
      case "tuple":
        // JSON has no tuples: an array is what arrives. A strict model
        // takes only a Python tuple for one, so the container is not
        // strict; its members still are.
        return constrained(
          `tuple[${
            type.items.map((item) => this.typeText(item, strict)).join(", ")
          }]`,
          { strict: strict ? false : undefined },
        );
      case "map":
        return `dict[str, ${this.typeText(type.values, strict)}]`;
      case "union": {
        // None is written last, as Python writes an optional type.
        const distinct = [
          ...new Set(
            type.variants.map((variant) => this.typeText(variant, strict)),
          ),
        ].sort((a, b) => Number(a === "None") - Number(b === "None"));
        const union = distinct.join(" | ");
        return type.discriminator !== undefined && distinct.length > 1
          ? `Annotated[${union}, Field(discriminator=${
            JSON.stringify(type.discriminator)
          })]`
          : union;
      }
      case "ref":
        return this.reference(type.name, strict);
    }
  }

  /** A definition of the graph by name, written on the first use. */
  private reference(name: string, strict: boolean): string {
    if (this.written.has(name)) return name;
    // Inside its own definition the name does not exist yet.
    if (this.building.has(name)) return forward(name);
    const definition = this.graph.definition(name);
    if (!definition) throw new Error(`No definition named ${name}`);
    if (definition.kind === "alias") {
      // The same object under another name: one class, two names.
      this.add({ kind: "alias", name, target: definition.target });
    } else if (definition.kind === "named") {
      // A type that refers to itself: a `type` statement, whose right
      // side is evaluated when it is used, so it names itself and later
      // classes as they are.
      this.building.add(name);
      const text = this.typeText(definition.type, strict);
      this.building.delete(name);
      this.usesTypeStatement = true;
      this.add({ kind: "type", name, text: text.replaceAll(FORWARD, "") });
    } else {
      this.building.add(name);
      const fields = this.fieldsOf(definition);
      // The classes of its fields were defined while they were written,
      // so this one comes after them. One that refers to itself by name
      // resolves that name once it exists.
      this.building.delete(name);
      this.base(!definition.text);
      this.add({
        kind: "class",
        name,
        strict: !definition.text,
        ...(definition.description !== undefined &&
          { description: definition.description }),
        fields,
        rebuild: fields.some((field) => field.type.includes(FORWARD)),
      });
    }
    this.written.add(name);
    return name;
  }

  /** The members of a class. */
  private fieldsOf(definition: ObjectDefinition): FieldInfo[] {
    const strict = !definition.text;
    // Two names that are one name in snake case: the one that is that
    // name on the wire keeps it, and the others are numbered.
    const taken = new Set(
      definition.fields.map(({ name }) => name).filter((wire) =>
        attributeName(wire) === wire
      ),
    );
    return definition.fields.map((field) => {
      const wire = field.name;
      const base = attributeName(wire);
      let attribute = base;
      if (base !== wire) {
        for (let i = 2; taken.has(attribute); i++) attribute = `${base}_${i}`;
        taken.add(attribute);
      }

      // What the member has to satisfy is said by its `Field(...)`.
      const hoisted = hoist(this.typeText(field.type, strict));
      let type = hoisted.type;
      let fallback: string | undefined;
      const constraints = [...hoisted.constraints];
      if (!field.required) {
        if (field.default !== undefined) {
          fallback = pythonLiteral(field.default.value);
        } else {
          if (!/(^|\| )None$/.test(type)) type = `${type} | None`;
          fallback = "None";
          // None is how Python says that the member is left out, so it
          // is not written: unless null is a value of the member, which
          // then has three states (not set, None, a value).
          if (!this.acceptsNull(field.type)) {
            constraints.push("exclude_if=_is_none");
            this.usesIsNone = true;
          }
        }
      }
      return {
        wire,
        attribute,
        type,
        ...(fallback !== undefined && { fallback }),
        constraints,
        ...(field.description !== undefined &&
          { description: field.description }),
      };
    });
  }

  /**
   * Whether null is a value of a type: then None is that value, and not
   * the absence of the member.
   */
  private acceptsNull(
    type: TypeNode,
    seen: ReadonlySet<string> = new Set(),
  ): boolean {
    switch (type.kind) {
      case "null":
      case "any":
        return true;
      case "literal":
        return type.values.includes(null);
      case "union":
        return type.variants.some((variant) => this.acceptsNull(variant, seen));
      case "ref": {
        // A reference back to where the question started adds nothing.
        if (seen.has(type.name)) return false;
        const definition = this.graph.definition(type.name);
        return definition?.kind === "named" &&
          this.acceptsNull(definition.type, new Set([...seen, type.name]));
      }
      default:
        return false;
    }
  }

  /**
   * Notes where a class that is part of another comes from, and where
   * the classes inside it would.
   */
  private originate(name: string, origin: string): void {
    if (this.origins.has(name)) return;
    this.origins.set(name, origin);
    const inner = `${origin.slice(0, 1).toLowerCase()}${origin.slice(1)}`;
    this.origins.set(itemName(name), `An item of ${inner}`);
    this.origins.set(`${name}Value`, `A value of ${inner}`);
  }
}

// =============================================================================
// Helpers
// =============================================================================

/** Marks a name that is used before its class exists. */
const FORWARD = "\u0001";

/** A reference to a class that is still being defined. */
function forward(name: string): string {
  return `${FORWARD}${name}${FORWARD}`;
}

/** A type that names a class not yet defined, as a string annotation. */
function annotation(type: string): string {
  const text = type.replaceAll(FORWARD, "");
  if (!text.includes('"')) return `"${text}"`;
  if (!text.includes("'")) return `'${text}'`;
  return JSON.stringify(text);
}

/**
 * `Annotated[T, Field(...)]` when there is a constraint, else `T`.
 *
 * @param more Constraints that are written already.
 */
function constrained(
  type: string,
  constraints: Record<string, unknown>,
  more: readonly string[] = [],
) {
  const stated = [
    ...Object.entries(constraints)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${pythonLiteral(value)}`),
    ...more,
  ];
  return stated.length === 0
    ? type
    : `Annotated[${type}, Field(${stated.join(", ")})]`;
}

/**
 * The type of a member without the constraints around it, and those
 * constraints: `Annotated[str, Field(min_length=1)] | None` is
 * `str | None` and `min_length=1`. Pydantic applies what a field says to
 * the value that is not None.
 */
function hoist(type: string): { type: string; constraints: string[] } {
  const members = splitTop(type, " | ");
  const others = members.filter((member) => member !== "None");
  if (others.length !== 1) return { type, constraints: [] };
  const only = others[0];
  if (
    only === undefined ||
    !only.startsWith("Annotated[") ||
    !only.endsWith("]")
  ) {
    return { type, constraints: [] };
  }
  const parts = splitTop(only.slice("Annotated[".length, -1), ", ");
  const field = parts.at(-1)!;
  if (parts.length !== 2 || !/^Field\(.*\)$/.test(field)) {
    return { type, constraints: [] };
  }
  const baseType = parts[0] ?? only;
  return {
    type: members.map((member) => member === only ? baseType : member).join(
      " | ",
    ),
    constraints: splitTop(field.slice("Field(".length, -1), ", "),
  };
}

/** The bounds of a number, as `Field(...)` names them. */
function bounds(type: NumberBounds): Record<string, unknown> {
  return {
    ge: type.minimum,
    le: type.maximum,
    gt: type.exclusiveMinimum,
    lt: type.exclusiveMaximum,
    multiple_of: type.multipleOf,
  };
}
