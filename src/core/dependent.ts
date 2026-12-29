/**
 * Builders for responses whose type depends on the request.
 *
 * Each builder returns an ordinary Zod schema: the one that holds for every
 * request. Validation, OpenAPI generation and the flat type output use it
 * as is. It also carries the rule, as a type (`Dependent`) and as data
 * (`DependentDescriptor`); the client type generator turns that into a
 * response type computed from each call's arguments.
 *
 * @example
 * ```ts
 * const User = z.object({ id: z.string(), name: z.string(), email: z.string() });
 *
 * GET: endpoint({
 *   query: z.object({ fields: fieldsOf(User) }),
 *   response: z.object({ data: z.array(projection(User, "fields")) }),
 *   handler: (_ctx, { query }) =>
 *     Response.json({ data: users.map((u) => select(u, query.fields)) }),
 * })
 *
 * // Generated client:
 * const page = await client.users.list({ query: { fields: ["id", "name"] } });
 * page.data[0].name;  // string
 * page.data[0].email; // compile error: not requested
 * ```
 *
 * @module
 */

import { z } from "zod";
import {
  DEPENDENT,
  type Dependent,
  type DependentDescriptor,
  dependentDescriptor,
  type Expansion,
  type Projection,
} from "./dependent_types.ts";
import { applySelection, parseSelect } from "./selection.ts";
import type { SelectNode } from "./selection_types.ts";
import { unwrapOneStep, zodDef } from "./zod_internals.ts";

function carry<T extends z.ZodType>(
  schema: T,
  descriptor: DependentDescriptor,
): T {
  Object.defineProperty(schema, DEPENDENT, { value: descriptor });
  return schema;
}

/** The output types of a record of schemas. */
export type OutputOf<T extends Readonly<Record<string, z.ZodType>>> = {
  [K in keyof T]: z.output<T[K]>;
};

/** Schema returned by `projection()`. */
export type ProjectionSchema<
  TSchema extends z.ZodObject,
  TParam extends string,
> = z.ZodType<
  Dependent<Projection<z.output<TSchema>, TParam>, Partial<z.output<TSchema>>>,
  Partial<z.input<TSchema>>
>;

/**
 * A response object that has the properties the request asked for.
 *
 * The schema is `schema.partial()`: any subset of the properties is valid.
 * The generated client types a call by its arguments: with
 * `{ query: { [param]: ["id", "name"] } }` the type is
 * `Pick<T, "id" | "name">`, without the parameter it is `T`.
 *
 * Schema methods that copy the schema (`.optional()`, `.describe()`) drop
 * the rule; wrap the result of `projection()` instead of calling them on it.
 *
 * @param schema Schema of the complete object.
 * @param param Name of the query parameter that lists the properties.
 */
export function projection<
  TSchema extends z.ZodObject,
  const TParam extends string,
>(schema: TSchema, param: TParam): ProjectionSchema<TSchema, TParam> {
  return carry(
    schema.partial() as unknown as ProjectionSchema<TSchema, TParam>,
    { kind: "projection", param, base: schema },
  );
}

/** Schema returned by `expansion()`. */
export type ExpansionSchema<
  TSchema extends z.ZodObject,
  TParam extends string,
  TRelations extends Readonly<Record<string, z.ZodType>>,
> = z.ZodType<
  Dependent<
    Expansion<z.output<TSchema>, TParam, OutputOf<TRelations>>,
    z.output<TSchema> & Partial<OutputOf<TRelations>>
  >,
  & z.input<TSchema>
  & Partial<{ [K in keyof TRelations]: z.input<TRelations[K]> }>
>;

/**
 * A response object with related objects the request asked to include.
 *
 * The schema is the base with every relation optional. The generated
 * client types a call by its arguments: with
 * `{ query: { [param]: ["team"] } }` the type is `T & { team: Team }`,
 * without the parameter it is `T`.
 *
 * @param schema Schema of the object without relations.
 * @param param Name of the query parameter that lists the relations.
 * @param relations Schema of each relation, by property name.
 */
export function expansion<
  TSchema extends z.ZodObject,
  const TParam extends string,
  const TRelations extends Readonly<Record<string, z.ZodType>>,
>(
  schema: TSchema,
  param: TParam,
  relations: TRelations,
): ExpansionSchema<TSchema, TParam, TRelations> {
  const optional = Object.fromEntries(
    Object.entries(relations).map(([name, s]) => [name, s.optional()]),
  );
  return carry(
    schema.extend(optional) as unknown as ExpansionSchema<
      TSchema,
      TParam,
      TRelations
    >,
    { kind: "expansion", param, base: schema, relations },
  );
}

/** Schema of a query parameter that lists names: an optional array. */
export type NamesSchema<TName extends string> = z.ZodOptional<
  z.ZodArray<z.ZodEnum<{ [K in TName]: K }>>
>;

function names<TName extends string>(keys: string[]): NamesSchema<TName> {
  if (keys.length === 0) {
    throw new Error("A list of names needs at least one name to choose from");
  }
  return z.array(z.enum(keys as [string, ...string[]]))
    .optional() as unknown as NamesSchema<TName>;
}

/**
 * Schema of the query parameter for `projection()`: an optional list of
 * property names of `schema`.
 */
export function fieldsOf<TSchema extends z.ZodObject>(
  schema: TSchema,
): NamesSchema<keyof z.output<TSchema> & string> {
  return names(Object.keys(schema.shape));
}

/**
 * Schema of the query parameter for `expansion()`: an optional list of
 * relation names.
 */
export function relationsOf<
  const TRelations extends Readonly<Record<string, z.ZodType>>,
>(relations: TRelations): NamesSchema<keyof TRelations & string> {
  return names(Object.keys(relations));
}

function setOwn(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    target[key] = value;
  }
}

/**
 * The properties of `value` that `fields` lists; all of them when `fields`
 * is absent or empty. What a handler returns for a `projection()` response.
 */
export function select<T extends object, K extends keyof T = keyof T>(
  value: T,
  fields: readonly K[] | undefined,
): Pick<T, K> {
  if (fields === undefined || fields.length === 0) return value;
  const picked: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  for (const field of fields) {
    const key = field as string;
    if (Object.hasOwn(record, key)) setOwn(picked, key, record[key]);
  }
  return picked as Pick<T, K>;
}

/** The list a query parameter carries, if it is a list of names. */
function namesIn(query: unknown, param: string): readonly string[] | undefined {
  if (typeof query !== "object" || query === null) return undefined;
  const record = query as Record<string, unknown>;
  if (!Object.hasOwn(record, param)) return undefined;
  const value = record[param];
  return Array.isArray(value) ? value.map(String) : undefined;
}

/**
 * Presence state memoized per schema:
 * - `0`: proven no reachable dependent rule in the closed subgraph
 * - `1`: reachable dependent rule found within bounds
 * - `2`: scan hit node/depth budget or throwing getter (treat as dependent;
 *        do not re-scan children during `applyDependentWalk`)
 */
type DependentState = 0 | 1 | 2;

const dependentPresence = new WeakMap<object, DependentState>();

/** Bounds protecting `hasDependentRules()` against generative getter schemas. */
const MAX_DEPENDENT_SCAN_NODES = 1024;
const MAX_DEPENDENT_SCAN_DEPTH = 64;

function scanDependentState(schema: unknown): DependentState {
  if (schema === null || typeof schema !== "object") return 0;
  const cached = dependentPresence.get(schema);
  if (cached !== undefined) return cached;

  const visited = new Set<object>();
  let overflowed = false;

  const visit = (node: unknown, depth: number): boolean => {
    if (node === null || typeof node !== "object") return false;
    if (dependentDescriptor(node) !== undefined) {
      dependentPresence.set(node, 1);
      return true;
    }
    const known = dependentPresence.get(node);
    if (known !== undefined) {
      if (known === 2) overflowed = true;
      return known !== 0;
    }
    if (visited.has(node)) return false;
    if (
      visited.size >= MAX_DEPENDENT_SCAN_NODES ||
      depth > MAX_DEPENDENT_SCAN_DEPTH
    ) {
      overflowed = true;
      return true;
    }

    visited.add(node);

    let found = false;
    try {
      const next = unwrapOneStep(node, "output");
      if (next !== node) {
        found = visit(next, depth + 1);
      } else {
        const def = zodDef(node);
        if (def.type === "array") {
          found = visit(def.element, depth + 1);
        } else if (def.type === "object") {
          const shape = def.shape;
          if (typeof shape === "object" && shape !== null) {
            const record = shape as Record<string, unknown>;
            for (const key of Object.keys(record)) {
              if (visit(record[key], depth + 1)) {
                found = true;
                break;
              }
            }
          }
        }
      }
    } catch {
      // A throwing shape/lazy getter cannot be proven non-dependent.
      overflowed = true;
      found = true;
    }

    if (found && !overflowed) {
      dependentPresence.set(node, 1);
    }
    return found;
  };

  const result = visit(schema, 0);
  if (overflowed) {
    // Cache `2` on the root so a generative schema never re-triggers an
    // unbounded walk on every request or array element.
    dependentPresence.set(schema, 2);
    return 2;
  }
  if (!result) {
    // The entire reachable closed subgraph has no dependent rules.
    for (const node of visited) dependentPresence.set(node, 0);
    return 0;
  }
  return 1;
}

/**
 * Whether `schema` contains any `projection()`, `expansion()`, or
 * `selection()` rule reachable through the positions `applyDependentResponse()`
 * inspects (wrappers, pipes, lazy targets, arrays, and object properties;
 * unions are left unwalked).
 *
 * Results are memoized per schema with cycle-safe DFS so non-dependent
 * schemas and non-dependent subtrees short-circuit in O(1).
 */
export function hasDependentRules(schema: unknown): boolean {
  return scanDependentState(schema) !== 0;
}

function applyDependentWalk(
  schema: unknown,
  value: unknown,
  query: unknown,
  selectCache: Map<string, SelectNode[]>,
  allowSubtreeScan: boolean,
): unknown {
  if (value === null || typeof value !== "object") return value;
  if (typeof schema === "object" && schema !== null) {
    const state = dependentPresence.get(schema);
    if (state === 0) return value;
    if (state === undefined && allowSubtreeScan) {
      const scanned = scanDependentState(schema);
      if (scanned === 0) return value;
      if (scanned === 2) allowSubtreeScan = false;
    }
  }

  // Unwrap one layer at a time, checking for a dependent rule at every layer.
  let current = schema;
  let steps = 0;
  let seen: Set<unknown> | undefined;
  while (true) {
    const dependent = dependentDescriptor(current);
    if (dependent !== undefined) {
      if (dependent.kind === "selection") {
        const record = typeof query === "object" && query !== null
          ? query as Record<string, unknown>
          : undefined;
        const text = record && Object.hasOwn(record, dependent.param)
          ? record[dependent.param]
          : undefined;
        if (typeof text !== "string") return value;
        let nodes = selectCache.get(text);
        if (nodes === undefined) {
          nodes = parseSelect(text);
          selectCache.set(text, nodes);
        }
        return applySelection(value, nodes);
      }
      const names = namesIn(query, dependent.param);
      const object = value as Record<string, unknown>;
      if (dependent.kind === "projection") {
        return select(object, names);
      }
      // Expansion: the base, plus the relations that were asked for.
      const relations = dependent.relations;
      if (!relations) return value;
      const wanted = names ? new Set(names) : undefined;
      const keys = Object.keys(object);
      let dropAny = false;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        if (Object.hasOwn(relations, key) && !wanted?.has(key)) {
          dropAny = true;
          break;
        }
      }
      if (!dropAny) return value;
      const filtered: Record<string, unknown> = {};
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        if (!Object.hasOwn(relations, key) || wanted?.has(key)) {
          setOwn(filtered, key, object[key]);
        }
      }
      return filtered;
    }

    const next = unwrapOneStep(current, "output");
    if (next === current) break;
    current = next;
    steps++;
    if (steps > 16) {
      seen ??= new Set();
      if (seen.has(current)) break;
      seen.add(current);
    }
  }

  const def = zodDef(current);

  if (def.type === "array" && Array.isArray(value)) {
    const element = def.element;
    let nextAllow = allowSubtreeScan;
    if (typeof element === "object" && element !== null) {
      const elemState = dependentPresence.get(element);
      if (elemState === 0) return value;
      if (elemState === undefined && nextAllow) {
        const scanned = scanDependentState(element);
        if (scanned === 0) return value;
        if (scanned === 2) nextAllow = false;
      }
    }
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const next = applyDependentWalk(
        element,
        item,
        query,
        selectCache,
        nextAllow,
      );
      if (next !== item) {
        out ??= value.slice();
        out[i] = next;
      }
    }
    return out ?? value;
  }

  if (def.type === "object" && !Array.isArray(value)) {
    const shape = def.shape as Record<string, unknown>;
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object);
    let out: Record<string, unknown> | undefined;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (!Object.hasOwn(shape, key)) continue;
      const item = object[key];
      const next = applyDependentWalk(
        shape[key],
        item,
        query,
        selectCache,
        allowSubtreeScan,
      );
      if (next !== item) {
        if (out === undefined) {
          out = {};
          for (let j = 0; j < keys.length; j++) {
            const k = keys[j]!;
            setOwn(out, k, object[k]);
          }
        }
        setOwn(out, key, next);
      }
    }
    return out ?? value;
  }

  return value;
}

/**
 * Apply the request-dependent rules in a response schema to a value.
 *
 * Wherever `schema` has a `projection()`, `expansion()` or `selection()`
 * place, the corresponding part of `value` is cut down to what the request
 * asked for: the listed properties, the base object with the listed
 * relations, or the properties a select string names.
 * The result is what the client's computed response type describes, so a
 * handler that returns the complete object cannot contradict it.
 *
 * Looks inside objects, arrays and optional or nullable wrappers. Members
 * of a union are left as they are: the schema does not say which one the
 * value is.
 *
 * @param schema The response schema.
 * @param value The value, already parsed by `schema`.
 * @param query The validated query of the request.
 */
export function applyDependentResponse(
  schema: unknown,
  value: unknown,
  query: unknown,
): unknown {
  if (value === null || typeof value !== "object") return value;
  const state = scanDependentState(schema);
  if (state === 0) return value;
  return applyDependentWalk(schema, value, query, new Map(), state === 1);
}
