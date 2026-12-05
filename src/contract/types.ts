/**
 * The types of a contract, for generators.
 *
 * A contract carries JSON Schema. A generator for a language with nominal
 * types needs more than a schema says: a name for every object, for every
 * union and for every set of literals; the same object recognised as the
 * same type wherever it occurs; a reference that closes a cycle marked as
 * one. Those decisions do not depend on the target language, so they are
 * taken once, here, and a generator renders the result.
 *
 * `TypeGraph.define()` turns one schema into a `TypeNode` and records the
 * definitions (objects, their other names, and types that refer to
 * themselves) it needs, each after the definitions it uses.
 *
 * @module
 */

import type { JsonSchema } from "../tsgen/extract.ts";
import type { Contract } from "./index.ts";

/** A value a literal type can be. */
export type Scalar = string | number | boolean | null;

/** Bounds of a number. */
export interface NumberBounds {
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
  readonly exclusiveMinimum?: number | undefined;
  readonly exclusiveMaximum?: number | undefined;
  readonly multipleOf?: number | undefined;
}

/** A type, as a generator sees it. */
export type TypeNode =
  /** Anything: what JSON Schema could not state. */
  | { readonly kind: "any" }
  | { readonly kind: "null" }
  | { readonly kind: "boolean" }
  | {
    readonly kind: "string";
    readonly minLength?: number | undefined;
    readonly maxLength?: number | undefined;
    /** A regular expression in JavaScript syntax. */
    readonly pattern?: string | undefined;
    readonly format?: string | undefined;
  }
  | ({ readonly kind: "integer" | "number" } & NumberBounds)
  /** One of a set of values. `name` is free for a generator to use. */
  | {
    readonly kind: "literal";
    readonly name: string;
    readonly values: readonly Scalar[];
    /** `name` is the id the schema was given: kept for it (`claim()`). */
    readonly own?: boolean | undefined;
  }
  | {
    readonly kind: "array";
    readonly items: TypeNode;
    readonly minItems?: number | undefined;
    readonly maxItems?: number | undefined;
  }
  | { readonly kind: "tuple"; readonly items: readonly TypeNode[] }
  /** An object with any keys, whose values have one type. */
  | { readonly kind: "map"; readonly values: TypeNode }
  /**
   * One of several types. `null` as a variant is how a nullable type is
   * written. `tag` is the field whose constant tells the object variants
   * apart, when there is one; it is the `discriminator` when every
   * variant is an object, so that the field decides the variant.
   */
  | {
    readonly kind: "union";
    readonly name: string;
    readonly variants: readonly TypeNode[];
    readonly tag?: string | undefined;
    readonly discriminator?: string | undefined;
    /** `name` is the id the schema was given: kept for it (`claim()`). */
    readonly own?: boolean | undefined;
  }
  /**
   * A definition, by name. Whether a language with value types needs
   * indirection there is a property of the whole graph, not of the
   * reference: `components()`.
   */
  | { readonly kind: "ref"; readonly name: string };

/** A field of an object. */
export interface FieldNode {
  /** The name on the wire. */
  readonly name: string;
  readonly type: TypeNode;
  /** Whether the field has to be present. */
  readonly required: boolean;
  /** The value a missing field takes, if the schema gives one. */
  readonly default?: { readonly value: unknown } | undefined;
  readonly description?: string | undefined;
}

/** An object type. */
export interface ObjectDefinition {
  readonly kind: "object";
  readonly name: string;
  readonly description?: string | undefined;
  /** Whether members the schema does not name are refused. */
  readonly closed: boolean;
  /**
   * Whether the values arrive as text (query and path parameters) and
   * are turned into numbers and booleans, or keep their JSON types.
   */
  readonly text: boolean;
  readonly fields: readonly FieldNode[];
}

/** Another name for a definition: the same object in another place. */
export interface AliasDefinition {
  readonly kind: "alias";
  readonly name: string;
  readonly target: string;
}

/**
 * A type that is not an object and refers to itself: a JSON value, an
 * expression. It cannot be written in place, so it has a name.
 */
export interface NamedDefinition {
  readonly kind: "named";
  readonly name: string;
  readonly type: TypeNode;
}

/** Something a generated module defines. */
export type Definition =
  | ObjectDefinition
  | AliasDefinition
  | NamedDefinition;

/** `usersRetrieve`, `users-list`, `user_posts` as `UsersRetrieve`... */
export function pascalCase(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== "");
  const joined = words
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join("");
  return /^[0-9]/.test(joined) ? `_${joined}` : joined || "_";
}

/** A nullable type as the type it is when it is not null. */
export function withoutNull(
  type: TypeNode,
): { readonly type: TypeNode; readonly nullable: boolean } {
  if (type.kind === "null") return { type, nullable: true };
  if (type.kind !== "union") return { type, nullable: false };
  const rest = type.variants.filter((variant) => variant.kind !== "null");
  if (rest.length === type.variants.length) return { type, nullable: false };
  return {
    type: rest.length === 1 ? rest[0] : { ...type, variants: rest },
    nullable: true,
  };
}

/**
 * Whether a definition is JSON itself: a string, a number, a boolean,
 * null, a list of itself or a map of itself, each without a constraint.
 * Most languages have a type for that already.
 */
export function isJson(definition: Definition): boolean {
  if (definition.kind !== "named" || definition.type.kind !== "union") {
    return false;
  }
  const { variants } = definition.type;
  const self = (node: TypeNode) =>
    node.kind === "ref" && node.name === definition.name;
  // Nothing but the kind: a bound or a pattern makes it another type.
  const bare = (node: TypeNode) => Object.keys(node).length === 1;
  const shapes = variants.map((variant) => {
    switch (variant.kind) {
      case "string":
      case "number":
      case "boolean":
      case "null":
        return bare(variant) ? variant.kind : undefined;
      case "array":
        return Object.keys(variant).length === 2 && self(variant.items)
          ? "array"
          : undefined;
      case "map":
        return self(variant.values) ? "map" : undefined;
      default:
        return undefined;
    }
  });
  return variants.length === 6 &&
    (["string", "number", "boolean", "null", "array", "map"] as const).every(
      (shape) => shapes.includes(shape),
    );
}

type Schema = Readonly<Record<string, unknown>>;

interface Document {
  readonly root: Schema;
  /** The name the root has, once it has one. */
  rootName: string;
  readonly defs: Readonly<Record<string, Schema>>;
}

/** Whether a schema becomes an object definition. */
function isObject(schema: Schema): boolean {
  return schema.type === "object" && schema.properties !== undefined;
}

/** A schema that is not an object, while its type is being worked out. */
interface Open {
  readonly hint: string;
  /** The hint is the id the schema was given. */
  readonly own: boolean;
  /** Set when the schema turns out to refer to itself. */
  name?: string | undefined;
}

/**
 * Where a type that is part of another comes from, given when its name is
 * proposed (`hint`), before the name is taken.
 */
export type Origin =
  /** The member `wire` of the object named `of`. */
  | { readonly kind: "member"; readonly wire: string; readonly of: string }
  /**
   * An alternative of the union proposed as `of`; `value` is its constant
   * of the member that tells the alternatives apart, if it has one.
   */
  | {
    readonly kind: "alternative";
    readonly value?: string | undefined;
    readonly of: string;
  };

/** How a `TypeGraph` reads schemas. */
export interface TypeGraphOptions {
  /**
   * Whether the two sides of a schema are one type. What a client sends
   * (the input side) and what JSON carries back (the output side) differ
   * in two ways that a type need not show: on the output side a member
   * with a default is always there, and members the schema does not name
   * are gone. With `true`, an object that differs only in those is the
   * same definition on both sides: a member with a default is not
   * required, and no object is closed. With `"closed"`, only the second:
   * for a language whose type says whether a member has to be given, the
   * sides of an object with a default stay two (`split()`).
   */
  readonly mergeSides?: boolean | "closed" | undefined;
  /** Told where each type that is part of another comes from. */
  readonly origin?: ((hint: string, origin: Origin) => void) | undefined;
}

/** The types of a set of schemas, named and shared. */

export class TypeGraph {
  private readonly list: Definition[] = [];
  /** The same definitions by name. */
  private readonly byName = new Map<string, Definition>();

  private readonly names = new Set<string>();
  /** The ids schemas were given: no other type takes one (`reserve()`). */
  private readonly reserved = new Set<string>();
  /** Names no type takes, its id or not (`forbid()`). */
  private readonly forbidden = new Set<string>();
  /** The name of each schema id, once given. */
  private readonly idNames = new Map<string, string>();
  /** Named `$defs`: their content, to tell a reuse from a clash. */
  private readonly shared = new Map<string, string>();
  /** Objects already defined, by content. */
  private readonly known = new Map<string, string>();
  /** The definitions Zod named itself, per document. */
  private readonly unnamed = new Map<Document, Map<string, string>>();
  /** Objects whose fields are being read: a reference to one is a cycle. */
  private readonly building = new Set<string>();
  /** Schemas that are not objects, while their type is worked out. */
  private readonly open = new Map<Schema, Open>();
  /** Types that refer to themselves, by content: their name. */
  private readonly recursive = new Map<string, string>();
  /**
   * Ids whose object differs between the two sides of the contract: the
   * name of each side's object, by the side's content (`split()`).
   */
  private readonly sides = new Map<string, ReadonlyMap<string, string>>();
  private readonly mergeSides: boolean | "closed";
  private readonly origin: TypeGraphOptions["origin"];

  constructor(options: TypeGraphOptions = {}) {
    this.mergeSides = options.mergeSides ?? false;
    this.origin = options.origin;
  }

  /** What a schema is, apart from where it is written. */
  private content(schema: Schema, document: Document, text: boolean): string {
    return JSON.stringify([
      canonical(schema, document, this.mergeSides),
      text,
    ]);
  }

  /**
   * The type of a schema.
   *
   * @param name Name for the type if it needs one (an object does).
   * @param schema A JSON Schema document.
   * @param text Whether its values arrive as text (query, path).
   */
  define(name: string, schema: JsonSchema, text: boolean): TypeNode {
    const { $defs, $schema: _dialect, ...root } = schema as Schema & {
      $defs?: Record<string, Schema> | undefined;
    };
    const document: Document = { root, rootName: name, defs: $defs ?? {} };
    return isObject(root)
      ? this.typeOf(root, name, document, text)
      : this.expand(root, name, document, text);
  }

  /** Every definition, each after the definitions it uses. */
  get definitions(): readonly Definition[] {
    return this.list;
  }

  /** The definition of that name. */
  definition(name: string): Definition | undefined {
    return this.byName.get(name);
  }

  /** Add a definition, after every definition it uses. */
  private add(definition: Definition): void {
    this.list.push(definition);
    if (!this.byName.has(definition.name)) {
      this.byName.set(definition.name, definition);
    }
  }

  /** The definition of that name, following other names to the object. */
  object(name: string): ObjectDefinition | undefined {
    const definition = this.byName.get(name);
    if (!definition || definition.kind === "named") return undefined;
    return definition.kind === "alias"
      ? this.object(definition.target)
      : definition;
  }

  /**
   * The strongly connected components of the definitions, over the
   * references a definition holds by value: not the ones inside an array
   * or a map, which a language with value types holds through a pointer
   * already. Two definitions in one component, or one that holds itself,
   * contain each other: a language with value types needs indirection on
   * a reference from one to the other. It depends on the definitions
   * alone, not on the order they were met in.
   *
   * @returns The component of each definition that is in a cycle, by
   *   name; a definition in no cycle is not in it.
   */
  components(): ReadonlyMap<string, number> {
    // Edges by index: what each definition holds by value.
    const index = new Map<string, number>();
    for (let i = 0; i < this.list.length; i++) {
      index.set(this.list[i].name, i);
    }
    const edges: number[][] = this.list.map(() => []);
    const held = (from: number, node: TypeNode): void => {
      switch (node.kind) {
        case "ref": {
          const to = index.get(node.name);
          if (to !== undefined) edges[from].push(to);
          return;
        }
        case "union":
          for (const variant of node.variants) held(from, variant);
          return;
        case "tuple":
          for (const item of node.items) held(from, item);
          return;
        default:
          // An array or a map holds its items through a pointer.
          return;
      }
    };
    for (let i = 0; i < this.list.length; i++) {
      const definition = this.list[i];
      if (definition.kind === "object") {
        for (const field of definition.fields) held(i, field.type);
      } else if (definition.kind === "named") {
        held(i, definition.type);
      } else {
        const to = index.get(definition.target);
        if (to !== undefined) edges[i].push(to);
      }
    }

    // Tarjan's algorithm, with an explicit stack.
    const count = this.list.length;
    const order = new Int32Array(count).fill(-1);
    const low = new Int32Array(count);
    const onStack = new Uint8Array(count);
    const stack: number[] = [];
    const component = new Int32Array(count).fill(-1);
    let visited = 0;
    let components = 0;
    const frames: { node: number; edge: number }[] = [];
    for (let root = 0; root < count; root++) {
      if (order[root] !== -1) continue;
      frames.push({ node: root, edge: 0 });
      order[root] = low[root] = visited++;
      stack.push(root);
      onStack[root] = 1;
      while (frames.length > 0) {
        const frame = frames[frames.length - 1];
        const out = edges[frame.node];
        if (frame.edge < out.length) {
          const next = out[frame.edge++];
          if (order[next] === -1) {
            order[next] = low[next] = visited++;
            stack.push(next);
            onStack[next] = 1;
            frames.push({ node: next, edge: 0 });
          } else if (onStack[next]) {
            low[frame.node] = Math.min(low[frame.node], order[next]);
          }
          continue;
        }
        frames.pop();
        if (frames.length > 0) {
          const parent = frames[frames.length - 1].node;
          low[parent] = Math.min(low[parent], low[frame.node]);
        }
        if (low[frame.node] === order[frame.node]) {
          let member: number;
          do {
            member = stack.pop()!;
            onStack[member] = 0;
            component[member] = components;
          } while (member !== frame.node);
          components++;
        }
      }
    }

    // In a cycle: a component of more than one, or one that holds itself.
    const size = new Int32Array(components);
    for (let i = 0; i < count; i++) size[component[i]]++;
    const cyclic = new Map<string, number>();
    for (let i = 0; i < count; i++) {
      if (size[component[i]] > 1 || edges[i].includes(i)) {
        cyclic.set(this.list[i].name, component[i]);
      }
    }
    return cyclic;
  }

  /**
   * Whether `null` is a value of the type, also when the type is a name
   * for one that says so.
   */
  nullable(type: TypeNode, seen: ReadonlySet<string> = new Set()): boolean {
    if (type.kind === "null") return true;
    if (type.kind === "union") {
      return type.variants.some((variant) => this.nullable(variant, seen));
    }
    if (type.kind !== "ref" || seen.has(type.name)) return false;
    const definition = this.byName.get(type.name);
    return definition?.kind === "named" &&
      this.nullable(definition.type, new Set([...seen, type.name]));
  }

  /**
   * Keep names for the schemas that were given them (their ids), before
   * any type is defined: a name the module makes up for something else
   * (`SearchError` for the errors of `search`, `SearchBody` for its body)
   * then yields to a schema of that name, whatever order they are met in.
   */
  reserve(names: Iterable<string>): void {
    for (const name of names) this.reserved.add(name);
  }

  /**
   * Names no type may have, not even a schema whose id it is: names the
   * language or the module has a use for already (`String`, `Handlers`).
   * A schema with such an id gets the next free name.
   */
  forbid(names: Iterable<string>): void {
    for (const name of names) this.forbidden.add(name);
  }

  /** Whether a type of the module has the name, or claimed it. */
  has(name: string): boolean {
    return this.names.has(name);
  }

  /** Whether a type of the module has the name, or it is kept for one. */
  taken(name: string): boolean {
    return this.names.has(name) || this.reserved.has(name) ||
      this.forbidden.has(name);
  }

  /**
   * Take a name in the module's namespace of types: the name, or the
   * first free one after it (`Name2`). The types of the graph take theirs
   * this way, and so does whatever else a generator defines beside them
   * (an enum of errors, of events). With `own`, the name is the id the
   * thing was given, and a name kept for it is its own.
   */
  claim(name: string, own = false): string {
    if (own && !this.names.has(name) && !this.forbidden.has(name)) {
      this.names.add(name);
      return name;
    }
    return this.unique(name);
  }

  /**
   * Find the ids whose object is one thing on the input side of the
   * contract and another on the output side, before anything is defined.
   * Unless the sides are merged, a default makes the two sides two
   * objects; they are named as Pydantic names the two modes of a model:
   * `<Id>Input` and `<Id>Output`, the same whichever side is met first.
   */
  split(contract: Contract): void {
    const seen = new Map<string, { input: Set<string>; output: Set<string> }>();
    const visit = (
      schema: JsonSchema | undefined,
      side: "input" | "output",
    ) => {
      if (!schema) return;
      const { $defs, $schema: _dialect, ...root } = schema as Schema & {
        $defs?: Record<string, Schema> | undefined;
      };
      const document: Document = { root, rootName: "", defs: $defs ?? {} };
      for (const [key, definition] of Object.entries(document.defs)) {
        if (/^__schema\d+$/.test(key) || !isObject(definition)) continue;
        const entry = seen.get(key) ?? { input: new Set(), output: new Set() };
        entry[side].add(
          JSON.stringify(canonical(definition, document, this.mergeSides)),
        );
        seen.set(key, entry);
      }
    };
    for (const operation of contract.operations) {
      for (
        const schema of [
          operation.params,
          operation.query,
          operation.requestHeaders,
          operation.body,
        ]
      ) visit(schema, "input");
      for (const schema of [operation.response]) visit(schema, "output");
      for (
        const part of [
          operation.successes,
          operation.headers,
          operation.errors,
          operation.events,
        ]
      ) {
        for (const schema of Object.values(part ?? {})) visit(schema, "output");
      }
    }
    for (const [key, { input, output }] of seen) {
      if (input.size !== 1 || output.size !== 1) continue;
      const [inside] = input;
      const [outside] = output;
      if (inside === outside) continue;
      const id = this.idName(key);
      this.sides.set(
        key,
        new Map([[inside, `${id}Input`], [outside, `${id}Output`]]),
      );
    }
  }

  // ---------------------------------------------------------------------------

  private unique(name: string): string {
    let candidate = name;
    for (let i = 2; this.taken(candidate); i++) candidate = `${name}${i}`;
    this.names.add(candidate);
    return candidate;
  }

  private typeOf(
    schema: Schema,
    name: string,
    document: Document,
    text: boolean,
  ): TypeNode {
    if (typeof schema.$ref === "string") {
      if (schema.$ref === "#") {
        return isObject(document.root)
          ? { kind: "ref", name: document.rootName }
          : this.expand(document.root, document.rootName, document, text);
      }
      const key = schema.$ref.replace(/^#\/\$defs\//, "");
      const target = document.defs[key];
      if (!target) throw new Error(`Unresolved reference ${schema.$ref}`);
      // A definition Zod named itself (`__schema0`) is named after where
      // it is used.
      return /^__schema\d+$/.test(key)
        ? this.unnamedType(key, target, name, document, text)
        : this.sharedType(key, target, document, text);
    }

    if ("const" in schema) {
      return { kind: "literal", name, values: [schema.const as Scalar] };
    }
    if (Array.isArray(schema.enum)) {
      return { kind: "literal", name, values: schema.enum as Scalar[] };
    }

    const alternatives = (schema.anyOf ?? schema.oneOf) as
      | Schema[]
      | undefined;
    if (Array.isArray(alternatives)) {
      return this.unionOf(alternatives, name, document, text);
    }

    const own = withoutConstraintParts(schema);
    if (own) return this.typeOf(own, name, document, text);
    if (Array.isArray(schema.allOf)) {
      const members = schema.allOf as Schema[];
      if (members.length === 1) {
        return this.typeOf(members[0], name, document, text);
      }
      const merged = mergeObjects(members);
      return merged
        ? this.typeOf(merged, name, document, text)
        : { kind: "any" };
    }

    if (Array.isArray(schema.type)) {
      const members = (schema.type as string[]).map((type) => ({
        ...schema,
        type,
      }));
      return this.unionOf(members, name, document, text);
    }

    const number = (key: string) =>
      typeof schema[key] === "number" ? { [key]: schema[key] } : {};
    switch (schema.type) {
      case "null":
        return { kind: "null" };
      case "boolean":
        return { kind: "boolean" };
      case "string":
        return {
          kind: "string",
          ...number("minLength"),
          ...number("maxLength"),
          ...(typeof schema.pattern === "string" &&
            { pattern: schema.pattern }),
          ...(typeof schema.format === "string" && { format: schema.format }),
        };
      case "integer":
      case "number":
        return {
          kind: schema.type,
          ...number("minimum"),
          ...number("maximum"),
          ...number("exclusiveMinimum"),
          ...number("exclusiveMaximum"),
          ...number("multipleOf"),
        };
      case "array": {
        if (Array.isArray(schema.prefixItems)) {
          return {
            kind: "tuple",
            items: (schema.prefixItems as Schema[]).map((member, i) =>
              this.typeOf(member, `${name}Item${i + 1}`, document, text)
            ),
          };
        }
        return {
          kind: "array",
          items: schema.items && typeof schema.items === "object"
            ? this.typeOf(
              schema.items as Schema,
              itemName(name),
              document,
              text,
            )
            : { kind: "any" },
          ...number("minItems"),
          ...number("maxItems"),
        };
      }
      case "object":
        return this.objectOf(schema, name, document, text);
      default:
        return { kind: "any" };
    }
  }

  private unionOf(
    alternatives: readonly Schema[],
    name: string,
    document: Document,
    text: boolean,
  ): TypeNode {
    const { tag, decides } = tagOf(alternatives, document);
    const variants = alternatives.map((member, i) => {
      const value = tag && (resolve(member, document).properties as
        | Record<string, Schema>
        | undefined)?.[tag]?.const;
      const suffix = typeof value === "string" ? pascalCase(value) : `${i + 1}`;
      this.origin?.(`${name}${suffix}`, {
        kind: "alternative",
        ...(typeof value === "string" && { value }),
        of: name,
      });
      return this.typeOf(member, `${name}${suffix}`, document, text);
    });
    if (variants.length === 1) return variants[0];
    return {
      kind: "union",
      name,
      variants,
      ...(tag && { tag }),
      ...(tag && decides && { discriminator: tag }),
    };
  }

  private unnamedType(
    key: string,
    schema: Schema,
    hint: string,
    document: Document,
    text: boolean,
  ): TypeNode {
    if (!isObject(schema)) return this.expand(schema, hint, document, text);
    let known = this.unnamed.get(document);
    if (!known) this.unnamed.set(document, known = new Map());
    const existing = known.get(key);
    if (existing !== undefined) {
      return {
        kind: "ref",
        name: existing,
      };
    }
    // The same object under another name is that object again.
    const same = this.known.get(this.content(schema, document, text));
    if (same !== undefined && !this.building.has(same)) {
      const alias = this.unique(hint);
      known.set(key, alias);
      this.add({ kind: "alias", name: alias, target: same });
      return { kind: "ref", name: alias };
    }
    const name = this.unique(hint);
    known.set(key, name);
    return this.objectOf(schema, name, document, text, true);
  }

  private sharedType(
    key: string,
    schema: Schema,
    document: Document,
    text: boolean,
  ): TypeNode {
    if (isObject(schema)) {
      // The object of this side, when the two sides are two objects.
      const name = this.sides.get(key)?.get(
        JSON.stringify(canonical(schema, document, this.mergeSides)),
      ) ?? this.idName(key);
      const content = this.content(schema, document, text);
      const known = this.shared.get(name);
      if (known === content) {
        return { kind: "ref", name };
      }
      if (known !== undefined) {
        throw new Error(
          `Two different schemas are named "${key}"; give one another id`,
        );
      }
      this.shared.set(name, content);
      this.names.add(name);
      return this.objectOf(schema, name, document, text, true);
    }
    // Not an object: an enum or a union the generator names, by its id.
    const name = this.idName(key);
    const type = this.expand(schema, name, document, text, true);
    return (type.kind === "literal" || type.kind === "union") &&
        type.name === name
      ? { ...type, own: true }
      : type;
  }

  /**
   * The name of the type a schema id gives: the id, unless it is one no
   * type may have; then the first free one after it, the same each time.
   */
  private idName(key: string): string {
    const known = this.idNames.get(key);
    if (known !== undefined) return known;
    const id = pascalCase(key);
    const name = this.forbidden.has(id) ? this.unique(id) : id;
    this.idNames.set(key, name);
    return name;
  }

  /**
   * The type of a schema that is not an object. Written in place, unless
   * the schema refers to itself: then it is a definition, and the type is
   * a reference to it.
   */
  private expand(
    schema: Schema,
    hint: string,
    document: Document,
    text: boolean,
    own = false,
  ): TypeNode {
    const content = this.content(schema, document, text);
    const known = this.recursive.get(content);
    if (known !== undefined) return { kind: "ref", name: known };

    const open = this.open.get(schema);
    if (open) {
      // Reached again from inside itself.
      open.name ??= this.claim(open.hint, open.own);
      return { kind: "ref", name: open.name };
    }

    const entry: Open = { hint, own };
    this.open.set(schema, entry);
    const type = this.typeOf(schema, hint, document, text);
    this.open.delete(schema);
    if (entry.name === undefined) return type;

    this.recursive.set(content, entry.name);
    this.add({
      kind: "named",
      name: entry.name,
      type: type.kind === "union" ? { ...type, name: entry.name } : type,
    });
    return { kind: "ref", name: entry.name };
  }

  private objectOf(
    schema: Schema,
    name: string,
    document: Document,
    text: boolean,
    named = false,
  ): TypeNode {
    const properties = schema.properties as
      | Record<string, Schema>
      | undefined;
    const additional = schema.additionalProperties;

    if (!properties || Object.keys(properties).length === 0) {
      if (additional && typeof additional === "object") {
        return {
          kind: "map",
          values: this.typeOf(
            additional as Schema,
            `${name}Value`,
            document,
            text,
          ),
        };
      }
      if (!properties) return { kind: "map", values: { kind: "any" } };
    }

    // The same object under another name is that object again.
    const content = this.content(schema, document, text);
    const isRoot = schema === document.root;
    if (!named) {
      const same = this.known.get(content);
      if (same !== undefined) {
        const alias = this.unique(name);
        this.add({ kind: "alias", name: alias, target: same });
        return { kind: "ref", name: alias };
      }
    }

    const typeName = named ? name : this.unique(name);
    // What refers to the root refers to it by the name it got.
    if (isRoot) document.rootName = typeName;
    this.known.set(content, typeName);
    this.building.add(typeName);
    const required = new Set((schema.required as string[] | undefined) ?? []);

    const merged = this.mergeSides === true;
    const fields: FieldNode[] = Object.entries(properties ?? {}).map(
      ([wireName, member]) => {
        const hint = `${typeName}${pascalCase(wireName)}`;
        this.origin?.(hint, { kind: "member", wire: wireName, of: typeName });
        return {
          name: wireName,
          type: this.typeOf(member, hint, document, text),
          // Merged, the sides agree: a default makes a member optional.
          required: required.has(wireName) && !(merged && "default" in member),
          ...((merged || !required.has(wireName)) &&
            "default" in member && { default: { value: member.default } }),
          ...(typeof member.description === "string" &&
            { description: member.description }),
        };
      },
    );

    this.building.delete(typeName);
    this.add({
      kind: "object",
      name: typeName,
      ...(typeof schema.description === "string" &&
        { description: schema.description }),
      closed: additional === false && !this.mergeSides,
      text,
      fields,
    });
    return { kind: "ref", name: typeName };
  }
}

/**
 * A schema as what it says, whatever document it is in: a reference is
 * replaced by what it refers to, and one that closes a cycle by how far
 * up the cycle begins. Two schemas with the same result describe the
 * same values.
 *
 * @param merge Leave out what differs between the sides of one schema:
 * closed objects, and `required` for a member that has a default. With
 * `"closed"`, only the first: the sides of a schema with a default stay
 * two, for a language whose type says whether a member has to be given.
 */
export function canonical(
  schema: unknown,
  document: {
    readonly root: Readonly<Record<string, unknown>>;
    readonly defs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  },
  merge: boolean | "closed" = false,
  enclosing: readonly unknown[] = [],
): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => canonical(item, document, merge, enclosing));
  }
  if (typeof schema !== "object" || schema === null) return schema;
  const rules = schema as Readonly<Record<string, unknown>>;

  if (typeof rules.$ref === "string") {
    const target = rules.$ref === "#"
      ? document.root
      : document.defs[rules.$ref.replace(/^#\/\$defs\//, "")];
    if (target === undefined) return rules;
    const at = enclosing.lastIndexOf(target);
    return at >= 0
      ? { $cycle: enclosing.length - at }
      : canonical(target, document, merge, enclosing);
  }

  const inner = [...enclosing, schema];
  const properties = (rules.properties ?? {}) as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rules)) {
    if (key === "$schema" || key === "$defs") continue;
    if (merge && key === "additionalProperties" && value === false) continue;
    if (merge === true && key === "required" && Array.isArray(value)) {
      const always = value.filter((name) => {
        const member = properties[name];
        return !(typeof member === "object" && member !== null &&
          "default" in member);
      });
      if (always.length > 0) result.required = always;
      continue;
    }
    result[key] = canonical(value, document, merge, inner);
  }
  return result;
}

function resolve(schema: Schema, document: Document): Schema {
  if (typeof schema.$ref !== "string") return schema;
  if (schema.$ref === "#") return document.root;
  return document.defs[schema.$ref.replace(/^#\/\$defs\//, "")] ?? schema;
}

/** The name of an item of a list: `Items` holds an `Item`. */
export function itemName(list: string): string {
  return list.endsWith("Items") ? list.slice(0, -1) : `${list}Item`;
}

/**
 * The member that decides which alternative of a union a value is, if one
 * does: every alternative is an object that requires it, with a string
 * constant of its own.
 *
 * A generator that turns the union into a tagged type and a checker that
 * picks the alternative to check by that member have to agree on it, so
 * both take it from here.
 */
export function discriminatorOf(
  alternatives: readonly Readonly<Record<string, unknown>>[],
  document: {
    readonly root: Readonly<Record<string, unknown>>;
    readonly defs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  },
): string | undefined {
  const { tag, decides } = tagOf(alternatives, { ...document, rootName: "" });
  return decides ? tag : undefined;
}

/**
 * The property that tells the object members of a union apart: each of
 * them requires it with a string constant, and no two constants are
 * equal. It `decides` the member when every member is an object.
 */
function tagOf(
  alternatives: readonly Schema[],
  document: Document,
): { tag?: string | undefined; decides: boolean } {
  const members = alternatives.map((member) => resolve(member, document));
  const objects = members.filter((member) => member.type === "object");
  const decides = objects.length === members.length && members.length > 1;
  if (objects.length === 0) return { decides: false };

  const first = (objects[0].properties ?? {}) as Record<string, Schema>;
  for (const key of Object.keys(first)) {
    const values = objects.map((member) => {
      const property = (member.properties as Record<string, Schema> | undefined)
        ?.[key];
      const required = (member.required as string[] | undefined) ?? [];
      return property && required.includes(key) &&
          typeof property.const === "string"
        ? property.const
        : undefined;
    });
    if (
      values.every((value) => value !== undefined) &&
      new Set(values).size === values.length
    ) {
      return { tag: key, decides };
    }
  }
  return { decides: false };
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

/** An intersection of object schemas as one object schema. */
function mergeObjects(members: readonly Schema[]): Schema | undefined {
  if (!members.every((member) => member.type === "object")) return undefined;
  return {
    type: "object",
    properties: Object.assign({}, ...members.map((m) => m.properties ?? {})),
    required: [
      ...new Set(members.flatMap((m) => (m.required as string[]) ?? [])),
    ],
  };
}
