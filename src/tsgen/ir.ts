/**
 * TypeScript type IR (`TsTypeGraph`) and Zod → IR lowering.
 *
 * Every Zod schema lowered for a file lives in one flat, JSON-serialisable
 * arena of `TsTypeNode`s referenced by integer `TypeId`s. Cycles are plain
 * edges in the arena, so recursive types, shared sub-schemas, request-dependent
 * families (`Dependent<...>`), and `streamEndpoint` media types are all
 * represented uniformly without flattening to strings early.
 *
 * @module
 */

import {
  isOptionalField,
  isZodSchema,
  type ZodDef as Def,
  zodDef,
  zodInternals,
  zodType,
} from "../core/zod_internals.ts";
import {
  type DependentDescriptor,
  dependentDescriptor,
} from "../core/dependent_types.ts";

// =============================================================================
// Public IR types (JSON-serialisable)
// =============================================================================

/** Index of a node in `TsTypeGraph.nodes`. */
export type TypeId = number;

/** One property of an object type. */
export interface TsObjectProp {
  readonly key: string;
  readonly type: TypeId;
  readonly optional: boolean;
  readonly doc?: string | undefined;
  /** Emit `key` as a bare numeric property key (e.g. `200`, `404` for status maps). */
  readonly numericKey?: boolean | undefined;
}

/** One positional element of a tuple type. */
export interface TsTupleItem {
  readonly type: TypeId;
  readonly optional: boolean;
}

/** One relation of an `Expansion<Base, Param, { ... }>` family. */
export interface TsDependentRelation {
  readonly name: string;
  readonly type: TypeId;
}

/** A TypeScript type expression in the arena. */
export type TsTypeNode =
  | { readonly kind: "primitive"; readonly name: string }
  | { readonly kind: "literal"; readonly text: string }
  | {
    readonly kind: "template";
    readonly parts: readonly (string | { readonly type: TypeId })[];
  }
  | { readonly kind: "array"; readonly element: TypeId }
  | {
    readonly kind: "tuple";
    readonly items: readonly TsTupleItem[];
    readonly rest?: TypeId | undefined;
  }
  | {
    readonly kind: "object";
    readonly props: readonly TsObjectProp[];
    /** Value type of a catchall/index signature, when the object is open. */
    readonly catchall?: TypeId | undefined;
    /**
     * When true (`unknown`/`any`), emitted inline as `[key: string]: T;`.
     * When false, emitted as `{ ... } & { [key: string]: T; }`, matching `z.infer`.
     */
    readonly catchallOpen?: boolean | undefined;
  }
  | {
    readonly kind: "record";
    readonly key: TypeId;
    readonly value: TypeId;
    readonly partial: boolean;
  }
  | { readonly kind: "map"; readonly key: TypeId; readonly value: TypeId }
  | { readonly kind: "set"; readonly value: TypeId }
  | { readonly kind: "promise"; readonly inner: TypeId }
  | {
    readonly kind: "function";
    readonly input: TypeId;
    readonly output: TypeId;
  }
  | {
    readonly kind: "readonly";
    readonly style: "array" | "map" | "set" | "object";
    readonly inner: TypeId;
  }
  | { readonly kind: "union"; readonly members: readonly TypeId[] }
  | { readonly kind: "intersection"; readonly members: readonly TypeId[] }
  | {
    readonly kind: "dependent";
    readonly familyKind: "projection" | "selection" | "expansion";
    readonly base: TypeId;
    readonly param: string;
    readonly relations?: readonly TsDependentRelation[] | undefined;
    readonly fallback: TypeId;
  };

/** Optional metadata recorded while lowering schemas into a node. */
export interface TsTypeMeta {
  /** Explicit `.meta({ id })` names carried by schemas that lowered to this node. */
  readonly ownNames?: readonly string[] | undefined;
  /** Schema side(s) that produced this node (`"input"`, `"output"`, or both). */
  readonly sides?: readonly ("input" | "output")[] | undefined;
}

/** A self-contained, JSON-serialisable arena of TypeScript type nodes. */
export interface TsTypeGraph {
  readonly nodes: readonly TsTypeNode[];
  /** Sparse metadata keyed by `TypeId`. */
  readonly meta: Readonly<Record<number, TsTypeMeta>>;
}

/** Options controlling how a Zod schema is lowered into `TsTypeGraph`. */
export interface LowerOptions {
  /** `"output"` (default) or `"input"`. */
  readonly io?: "input" | "output" | undefined;
  /** `"json"` maps output `Date` to `string` and rejects non-JSON types. */
  readonly wire?: "json" | undefined;
  /** `"fallback"` (default) or `"families"` (`Dependent<...>`). */
  readonly dependent?: "fallback" | "families" | undefined;
}

// =============================================================================
// Lexical helpers
// =============================================================================

/** Whether `name` can be written as a bare identifier or property name. */
export function isIdentifier(name: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(name);
}

/** `key` as it is written in an object type: quoted unless an identifier. */
export function propertyKey(key: string): string {
  return isIdentifier(key) ? key : JSON.stringify(key);
}

/** Format a primitive literal value as TypeScript literal type text. */
function literalText(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return `${value}n`;
  return String(value);
}

function getType(schema: unknown): string {
  return zodType(schema) ?? "unknown";
}

function descriptionOf(schema: unknown): string | undefined {
  const value = (schema as { description?: unknown })?.description;
  return typeof value === "string" && value !== "" ? value : undefined;
}

function schemaMetaId(schema: unknown): string | undefined {
  let id: unknown;
  try {
    id = (schema as { meta?: (() => { id?: unknown } | undefined) | undefined })
      .meta?.()?.id;
  } catch {
    return undefined;
  }
  return typeof id === "string" && isIdentifier(id) ? id : undefined;
}

// =============================================================================
// Arena builder
// =============================================================================

/** Internal node allowed only during construction before alias compression. */
type BuildNode =
  | TsTypeNode
  | { readonly kind: "alias"; readonly target: TypeId }
  | { readonly kind: "placeholder" };

interface MutableMeta {
  readonly ownNames: Set<string>;
  readonly sides: Set<"input" | "output">;
}

interface LowerState {
  readonly io: "input" | "output";
  readonly wire: "json" | undefined;
  readonly families: boolean;
  readonly mode: string;
  readonly active: Map<unknown, TypeId>;
  readonly path: string[];
}

/**
 * Mutable builder that lowers one or more Zod schemas (and synthetic TS nodes
 * such as `streamEndpoint` media types or response header maps) into a single
 * `TsTypeGraph`.
 */
export class TsTypeGraphBuilder {
  readonly #nodes: BuildNode[] = [];
  readonly #meta = new Map<TypeId, MutableMeta>();
  readonly #primitives = new Map<string, TypeId>();
  readonly #literals = new Map<string, TypeId>();
  /** Cache of completed `(schema, mode) -> TypeId`. */
  readonly #visited = new Map<string, Map<unknown, TypeId>>();

  /** Allocate a placeholder slot (for cyclic schemas). */
  #alloc(): TypeId {
    const id = this.#nodes.length;
    this.#nodes.push({ kind: "placeholder" });
    return id;
  }

  /** Push a concrete node and return its `TypeId`. */
  addNode(node: TsTypeNode): TypeId {
    const id = this.#nodes.length;
    this.#nodes.push(node);
    return id;
  }

  /** Intern a primitive type name (`string`, `Uint8Array`, `FormData`, ...). */
  primitive(name: string): TypeId {
    const existing = this.#primitives.get(name);
    if (existing !== undefined) return existing;
    const id = this.addNode({ kind: "primitive", name });
    this.#primitives.set(name, id);
    return id;
  }

  /** Intern a literal type (`"ok"`, `200`, `true`, `10n`). */
  literal(text: string): TypeId {
    const existing = this.#literals.get(text);
    if (existing !== undefined) return existing;
    const id = this.addNode({ kind: "literal", text });
    this.#literals.set(text, id);
    return id;
  }

  /** Add an object type node directly (used for status/header maps). */
  object(
    props: readonly TsObjectProp[],
    options?: {
      readonly catchall?: TypeId | undefined;
      readonly catchallOpen?: boolean | undefined;
    },
  ): TypeId {
    return this.addNode({
      kind: "object",
      props,
      ...(options?.catchall !== undefined
        ? {
          catchall: options.catchall,
          catchallOpen: options.catchallOpen ?? false,
        }
        : {}),
    });
  }

  /**
   * Build a union node while collapsing duplicates and trivial nullish
   * wrappers, without prematurely flattening inner domain unions.
   */
  union(members: readonly TypeId[]): TypeId {
    const flat: TypeId[] = [];
    let hasNull = false;
    let hasUndefined = false;
    const seen = new Set<TypeId>();

    const pushMember = (id: TypeId): void => {
      const node = this.#nodes[id];
      if (node?.kind === "primitive") {
        if (node.name === "null") {
          hasNull = true;
          return;
        }
        if (node.name === "undefined") {
          hasUndefined = true;
          return;
        }
      }
      if (!seen.has(id)) {
        seen.add(id);
        flat.push(id);
      }
    };

    for (const member of members) {
      const resolved = this.#followAlias(member);
      const node = this.#nodes[resolved];
      // Only flatten an inner union if it is a nullish wrapper (<= 1 non-nullish
      // member) so `DecisionStage | undefined` keeps `DecisionStage` intact as
      // a reusable union node while `string | null | undefined` stays flat.
      if (
        node?.kind === "union" &&
        !this.#meta.get(resolved)?.ownNames.size &&
        this.#nonNullishMemberCount(node) <= 1
      ) {
        for (const inner of node.members) pushMember(inner);
      } else {
        pushMember(resolved);
      }
    }

    if (hasNull) {
      const nullId = this.primitive("null");
      if (!seen.has(nullId)) {
        seen.add(nullId);
        flat.push(nullId);
      }
    }
    if (hasUndefined) {
      const undefId = this.primitive("undefined");
      if (!seen.has(undefId)) {
        seen.add(undefId);
        flat.push(undefId);
      }
    }

    if (flat.length === 0) return this.primitive("never");
    if (flat.length === 1) return flat[0]!;
    return this.addNode({ kind: "union", members: flat });
  }

  /** Record metadata on a node. */
  recordMeta(
    id: TypeId,
    info: {
      readonly ownName?: string | undefined;
      readonly side?: "input" | "output" | undefined;
    },
  ): void {
    if (info.ownName === undefined && info.side === undefined) return;
    let entry = this.#meta.get(id);
    if (!entry) {
      entry = { ownNames: new Set(), sides: new Set() };
      this.#meta.set(id, entry);
    }
    if (info.ownName !== undefined) entry.ownNames.add(info.ownName);
    if (info.side !== undefined) entry.sides.add(info.side);
  }

  /** Lower a Zod schema into this arena and return its root `TypeId`. */
  lower(schema: unknown, options: LowerOptions = {}): TypeId {
    const io = options.io ?? "output";
    const wire = options.wire;
    const families = options.dependent === "families";
    const state: LowerState = {
      io,
      wire,
      families,
      mode: `${io}:${wire ?? ""}${families ? ":families" : ""}`,
      active: new Map(),
      path: [],
    };
    return this.#lower(schema, state);
  }

  /** Whether `id` resolves to an empty closed object `{}`. */
  isEmptyObject(id: TypeId): boolean {
    const node = this.#nodes[this.#followAlias(id)];
    return node?.kind === "object" && node.props.length === 0 &&
      node.catchall === undefined;
  }

  /** Whether any node reachable from `id` is a `dependent` family node. */
  hasDependent(id: TypeId): boolean {
    const seen = new Set<TypeId>();
    const stack: TypeId[] = [this.#followAlias(id)];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const node = this.#nodes[cur];
      if (!node || node.kind === "placeholder") continue;
      if (node.kind === "alias") {
        stack.push(this.#followAlias(node.target));
        continue;
      }
      if (node.kind === "dependent") return true;
      switch (node.kind) {
        case "primitive":
        case "literal":
          break;
        case "template":
          for (const p of node.parts) {
            if (typeof p !== "string") stack.push(this.#followAlias(p.type));
          }
          break;
        case "array":
          stack.push(this.#followAlias(node.element));
          break;
        case "tuple":
          for (const it of node.items) stack.push(this.#followAlias(it.type));
          if (node.rest !== undefined) stack.push(this.#followAlias(node.rest));
          break;
        case "object":
          for (const p of node.props) stack.push(this.#followAlias(p.type));
          if (node.catchall !== undefined) {
            stack.push(this.#followAlias(node.catchall));
          }
          break;
        case "record":
        case "map":
          stack.push(this.#followAlias(node.key));
          stack.push(this.#followAlias(node.value));
          break;
        case "set":
          stack.push(this.#followAlias(node.value));
          break;
        case "promise":
        case "readonly":
          stack.push(this.#followAlias(node.inner));
          break;
        case "function":
          stack.push(this.#followAlias(node.input));
          stack.push(this.#followAlias(node.output));
          break;
        case "union":
        case "intersection":
          for (const m of node.members) stack.push(this.#followAlias(m));
          break;
      }
    }
    return false;
  }

  /**
   * Finalise the arena into an immutable, JSON-serialisable `TsTypeGraph`:
   * resolves every temporary `alias` node so no alias or placeholder remains.
   */
  build(): TsTypeGraph {
    const count = this.#nodes.length;
    const target = new Int32Array(count);
    const metaOut = new Map<TypeId, MutableMeta>();

    const mergeMeta = (from: TypeId, to: TypeId): void => {
      const src = this.#meta.get(from);
      if (!src) return;
      let dst = metaOut.get(to);
      if (!dst) {
        dst = { ownNames: new Set(), sides: new Set() };
        metaOut.set(to, dst);
      }
      for (const n of src.ownNames) dst.ownNames.add(n);
      for (const s of src.sides) dst.sides.add(s);
    };

    // Resolve alias chains (breaking degenerate self-loops to `unknown`).
    let fallbackUnknown: TypeId | undefined;
    for (let i = 0; i < count; i++) {
      let cur = i;
      const trail = new Set<TypeId>();
      while (true) {
        const node = this.#nodes[cur];
        if (!node || node.kind !== "alias") break;
        if (trail.has(cur)) {
          fallbackUnknown ??= this.primitive("unknown");
          cur = fallbackUnknown;
          break;
        }
        trail.add(cur);
        cur = node.target;
      }
      target[i] = cur;
    }

    // Recompute count in case fallbackUnknown was allocated.
    const finalCount = this.#nodes.length;
    const resolved = new Int32Array(finalCount);
    for (let i = 0; i < finalCount; i++) {
      resolved[i] = i < count ? target[i]! : i;
    }

    // Compact: keep every non-alias node (preserving indices for simplicity?
    // No — remap to dense indices? Wait: callers hold TypeIds returned by
    // lower() BEFORE build()! So we MUST preserve TypeId indices OR remap
    // callers. Keeping TypeIds stable means we simply overwrite alias slots
    // in place with a copy of their resolved node ONLY IF needed, OR even
    // better: remap external TypeIds isn't needed if alias slots aren't
    // returned — actually an external caller MIGHT hold the pre-allocated
    // lazy TypeId! Overwriting every alias slot with its resolved target's
    // node (after rewriting all internal refs to resolved[id]) keeps every
    // returned TypeId valid with zero remapping needed by callers!)
    for (let i = 0; i < finalCount; i++) {
      mergeMeta(i, resolved[i]!);
    }

    const remap = (id: TypeId): TypeId => resolved[id]!;
    const rewrite = (node: TsTypeNode): TsTypeNode => {
      switch (node.kind) {
        case "primitive":
        case "literal":
          return node;
        case "template":
          return {
            kind: "template",
            parts: node.parts.map((p) =>
              typeof p === "string" ? p : { type: remap(p.type) }
            ),
          };
        case "array":
          return { kind: "array", element: remap(node.element) };
        case "tuple":
          return {
            kind: "tuple",
            items: node.items.map((it) => ({
              type: remap(it.type),
              optional: it.optional,
            })),
            ...(node.rest !== undefined ? { rest: remap(node.rest) } : {}),
          };
        case "object":
          return {
            kind: "object",
            props: node.props.map((p) => ({
              key: p.key,
              type: remap(p.type),
              optional: p.optional,
              ...(p.doc !== undefined ? { doc: p.doc } : {}),
              ...(p.numericKey ? { numericKey: true } : {}),
            })),
            ...(node.catchall !== undefined
              ? {
                catchall: remap(node.catchall),
                catchallOpen: node.catchallOpen ?? false,
              }
              : {}),
          };
        case "record":
          return {
            kind: "record",
            key: remap(node.key),
            value: remap(node.value),
            partial: node.partial,
          };
        case "map":
          return {
            kind: "map",
            key: remap(node.key),
            value: remap(node.value),
          };
        case "set":
          return { kind: "set", value: remap(node.value) };
        case "promise":
          return { kind: "promise", inner: remap(node.inner) };
        case "function":
          return {
            kind: "function",
            input: remap(node.input),
            output: remap(node.output),
          };
        case "readonly":
          return {
            kind: "readonly",
            style: node.style,
            inner: remap(node.inner),
          };
        case "union": {
          const members: TypeId[] = [];
          const seen = new Set<TypeId>();
          for (const m of node.members) {
            const rm = remap(m);
            if (!seen.has(rm)) {
              seen.add(rm);
              members.push(rm);
            }
          }
          return { kind: "union", members };
        }
        case "intersection":
          return {
            kind: "intersection",
            members: node.members.map(remap),
          };
        case "dependent":
          return {
            kind: "dependent",
            familyKind: node.familyKind,
            base: remap(node.base),
            param: node.param,
            ...(node.relations !== undefined
              ? {
                relations: node.relations.map((r) => ({
                  name: r.name,
                  type: remap(r.type),
                })),
              }
              : {}),
            fallback: remap(node.fallback),
          };
      }
    };

    const nodes: TsTypeNode[] = new Array(finalCount);
    for (let i = 0; i < finalCount; i++) {
      const targetId = resolved[i]!;
      const raw = this.#nodes[targetId];
      if (!raw || raw.kind === "alias" || raw.kind === "placeholder") {
        nodes[i] = { kind: "primitive", name: "unknown" };
      } else {
        nodes[i] = rewrite(raw);
      }
    }

    const meta: Record<number, TsTypeMeta> = {};
    for (let i = 0; i < finalCount; i++) {
      const entry = metaOut.get(resolved[i]!);
      if (!entry) continue;
      const ownNames = [...entry.ownNames];
      const sides = [...entry.sides];
      if (ownNames.length > 0 || sides.length > 0) {
        meta[i] = {
          ...(ownNames.length > 0 ? { ownNames } : {}),
          ...(sides.length > 0 ? { sides } : {}),
        };
      }
    }

    return { nodes, meta };
  }

  // ---------------------------------------------------------------------------
  // Private lowering helpers
  // ---------------------------------------------------------------------------

  #followAlias(id: TypeId): TypeId {
    let cur = id;
    const seen = new Set<TypeId>();
    while (true) {
      const node = this.#nodes[cur];
      if (!node || node.kind !== "alias" || seen.has(cur)) return cur;
      seen.add(cur);
      cur = node.target;
    }
  }

  #nonNullishMemberCount(
    node: { readonly members: readonly TypeId[] },
  ): number {
    let count = 0;
    for (const m of node.members) {
      const n = this.#nodes[this.#followAlias(m)];
      if (
        n?.kind === "primitive" &&
        (n.name === "null" || n.name === "undefined")
      ) {
        continue;
      }
      count++;
    }
    return count;
  }

  #modeCache(mode: string): Map<unknown, TypeId> {
    let cache = this.#visited.get(mode);
    if (!cache) {
      cache = new Map();
      this.#visited.set(mode, cache);
    }
    return cache;
  }

  #notJson(what: string, state: LowerState): never {
    const where = state.path.length > 0 ? state.path.join(".") : "(root)";
    throw new Error(
      `Cannot describe ${what} at ${where} as JSON: JSON has no representation for it`,
    );
  }

  #lower(schema: unknown, state: LowerState): TypeId {
    if (state.families) {
      const dependent = dependentDescriptor(schema);
      if (dependent) return this.#lowerDependent(schema, dependent, state);
    }
    return this.#lowerPlain(schema, state);
  }

  #lowerDependent(
    schema: unknown,
    dependent: DependentDescriptor,
    state: LowerState,
  ): TypeId {
    const base = this.#lower(dependent.base, state);
    const fallback = this.#lowerPlain(schema, state);
    let relations: TsDependentRelation[] | undefined;
    if (dependent.kind === "expansion") {
      relations = Object.entries(dependent.relations ?? {}).map(
        ([name, relation]) => {
          state.path.push(name);
          const type = this.#lower(relation, state);
          state.path.pop();
          return { name, type };
        },
      );
    }
    const id = this.addNode({
      kind: "dependent",
      familyKind: dependent.kind,
      base,
      param: dependent.param,
      ...(relations !== undefined ? { relations } : {}),
      fallback,
    });
    this.recordMeta(id, { side: state.io, ownName: schemaMetaId(schema) });
    return id;
  }

  #lowerPlain(schema: unknown, state: LowerState): TypeId {
    const cache = this.#modeCache(state.mode);
    const cached = cache.get(schema);
    if (cached !== undefined) return cached;

    const activeId = state.active.get(schema);
    if (activeId !== undefined) return activeId;

    const type = getType(schema);
    const ownName = schemaMetaId(schema);

    // Track every compound/lazy schema in `active` so cycles through objects,
    // unions (`Json`), intersections, arrays, records, or `z.lazy()` close in
    // one pass with a single arena node.
    const canRecurse = type === "object" || type === "lazy" ||
      type === "union" || type === "intersection" || type === "array" ||
      type === "tuple" || type === "record";

    if (!canRecurse) {
      let id = this.#lowerInner(schema, state);
      if (ownName !== undefined) {
        // Give an explicitly named non-recursive schema (e.g. `z.string().meta({ id: "UserId" })`)
        // its own arena slot so its metadata never leaks onto interned unnamed primitives/literals.
        const raw = this.#nodes[this.#followAlias(id)];
        if (raw && raw.kind !== "alias" && raw.kind !== "placeholder") {
          id = this.addNode(raw);
        }
      }
      this.recordMeta(id, { side: state.io, ownName });
      cache.set(schema, id);
      return id;
    }

    const slot = this.#alloc();
    state.active.set(schema, slot);
    let innerId: TypeId;
    try {
      innerId = this.#lowerInner(schema, state);
    } finally {
      state.active.delete(schema);
    }

    // Point the pre-allocated slot to the constructed node (or copy in place
    // if innerId is a fresh node that isn't itself an alias).
    if (innerId !== slot) {
      this.#nodes[slot] = { kind: "alias", target: innerId };
    }
    this.recordMeta(slot, { side: state.io, ownName });
    this.recordMeta(innerId, { side: state.io, ownName });
    const result = this.#followAlias(slot);
    cache.set(schema, result);
    return result;
  }

  #lowerObject(def: Def, state: LowerState): TypeId {
    const shape = def.shape as Record<string, unknown>;
    const props: TsObjectProp[] = Object.keys(shape).map((key) => {
      state.path.push(key);
      const value = shape[key];
      const optional = isOptionalField(value, state.io);
      const doc = descriptionOf(value);
      const type = this.#lower(value, state);
      state.path.pop();
      return {
        key,
        type,
        optional,
        ...(doc !== undefined ? { doc } : {}),
      };
    });

    const catchallType = def.catchall ? getType(def.catchall) : "never";
    let catchall: TypeId | undefined;
    let catchallOpen = false;
    if (catchallType === "unknown" || catchallType === "any") {
      catchall = this.primitive(catchallType);
      catchallOpen = true;
    } else if (catchallType !== "never") {
      state.path.push("[key]");
      catchall = this.#lower(def.catchall, state);
      state.path.pop();
    }

    return this.object(props, { catchall, catchallOpen });
  }

  #lowerTuple(def: Def, state: LowerState): TypeId {
    const items = def.items as unknown[];
    let firstOptional = items.length;
    while (
      firstOptional > 0 && isOptionalField(items[firstOptional - 1], state.io)
    ) {
      firstOptional--;
    }

    const loweredItems: TsTupleItem[] = items.map((item, i) => {
      state.path.push(String(i));
      const type = this.#lower(item, state);
      state.path.pop();
      return { type, optional: i >= firstOptional };
    });

    const rest = def.rest ? this.#lower(def.rest, state) : undefined;
    return this.addNode({
      kind: "tuple",
      items: loweredItems,
      ...(rest !== undefined ? { rest } : {}),
    });
  }

  #lowerRecord(def: Def, state: LowerState): TypeId {
    const key = def.keyType
      ? this.#lower(def.keyType, state)
      : this.primitive("string");
    const value = this.#lower(def.valueType, state);
    const keyType = getType(def.keyType);
    const enumerable = keyType === "enum" || keyType === "literal";
    const partial = def.partial === true ||
      (enumerable && zodInternals(def.keyType).values === undefined);
    return this.addNode({ kind: "record", key, value, partial });
  }

  #lowerReadonly(def: Def, state: LowerState): TypeId {
    const inner = this.#lower(def.innerType, state);
    switch (getType(def.innerType)) {
      case "array":
      case "tuple":
        return this.addNode({ kind: "readonly", style: "array", inner });
      case "map":
        return this.addNode({ kind: "readonly", style: "map", inner });
      case "set":
        return this.addNode({ kind: "readonly", style: "set", inner });
      case "object":
      case "record":
        return this.addNode({ kind: "readonly", style: "object", inner });
      default:
        return inner;
    }
  }

  #lowerTemplateLiteral(def: Def, state: LowerState): TypeId {
    const parts = (def.parts as unknown[]).map((part) =>
      isZodSchema(part) ? { type: this.#lower(part, state) } : String(part)
    );
    return this.addNode({ kind: "template", parts });
  }

  #lowerInner(schema: unknown, state: LowerState): TypeId {
    const def = zodDef(schema);
    const json = state.wire === "json";

    switch (getType(schema)) {
      case "string":
        return this.primitive("string");
      case "number":
      case "int":
      case "nan":
        return this.primitive("number");
      case "boolean":
      case "success":
        return this.primitive("boolean");
      case "bigint":
        return json
          ? this.#notJson("z.bigint()", state)
          : this.primitive("bigint");
      case "symbol":
        return json
          ? this.#notJson("z.symbol()", state)
          : this.primitive("symbol");
      case "date":
        return this.primitive(
          json && state.io === "output" ? "string" : "Date",
        );
      case "file":
        return this.primitive("File");

      case "any":
        return this.primitive("any");
      case "unknown":
        return this.primitive("unknown");
      case "never":
        return this.primitive("never");
      case "void":
        return this.primitive("void");
      case "null":
        return this.primitive("null");
      case "undefined":
        return this.primitive("undefined");

      case "literal":
        return this.union(
          (def.values as unknown[]).map((v) => {
            if (json && typeof v === "bigint") {
              this.#notJson("a bigint literal", state);
            }
            return this.literal(literalText(v));
          }),
        );

      case "enum":
        return this.union(
          Object.values(def.entries as Record<string, unknown>).map((v) =>
            this.literal(literalText(v))
          ),
        );

      case "template_literal":
        return this.#lowerTemplateLiteral(def, state);

      case "array":
        return this.addNode({
          kind: "array",
          element: this.#lower(def.element, state),
        });

      case "object":
        return this.#lowerObject(def, state);

      case "tuple":
        return this.#lowerTuple(def, state);

      case "record":
        return this.#lowerRecord(def, state);

      case "map": {
        if (json) this.#notJson("z.map()", state);
        const key = this.#lower(def.keyType, state);
        const value = this.#lower(def.valueType, state);
        return this.addNode({ kind: "map", key, value });
      }

      case "set":
        if (json) this.#notJson("z.set()", state);
        return this.addNode({
          kind: "set",
          value: this.#lower(def.valueType, state),
        });

      case "promise":
        if (json) this.#notJson("z.promise()", state);
        return this.addNode({
          kind: "promise",
          inner: this.#lower(def.innerType, state),
        });

      case "function": {
        if (json) this.#notJson("z.function()", state);
        const input = def.input
          ? this.#lower(def.input, state)
          : this.addNode({ kind: "tuple", items: [] });
        const output = def.output
          ? this.#lower(def.output, state)
          : this.primitive("void");
        return this.addNode({ kind: "function", input, output });
      }

      case "optional":
        return this.union([
          this.#lower(def.innerType, state),
          this.primitive("undefined"),
        ]);

      case "nullable":
        return this.union([
          this.#lower(def.innerType, state),
          this.primitive("null"),
        ]);

      case "union":
        return this.union(
          (def.options as unknown[]).map((o) => this.#lower(o, state)),
        );

      case "intersection":
        return this.addNode({
          kind: "intersection",
          members: [
            this.#lower(def.left, state),
            this.#lower(def.right, state),
          ],
        });

      case "lazy":
        return this.#lower((def.getter as () => unknown)(), state);

      case "default":
      case "prefault": {
        const inner = this.#lower(def.innerType, state);
        return state.io === "input"
          ? this.union([inner, this.primitive("undefined")])
          : inner;
      }

      case "nonoptional": {
        const inner = def.innerType;
        return this.#lower(
          getType(inner) === "optional" ? zodDef(inner).innerType : inner,
          state,
        );
      }

      case "catch":
        return this.#lower(def.innerType, state);

      case "readonly":
        return this.#lowerReadonly(def, state);

      case "pipe":
        return this.#lower(state.io === "input" ? def.in : def.out, state);

      case "transform":
      case "custom":
      default:
        return this.primitive("unknown");
    }
  }
}
