/**
 * Zod schema → TypeScript type text.
 *
 * Thin facade over the IR pipeline (`ir.ts` → `plan.ts` → `format.ts`) for
 * callers that convert one schema at a time (`protocol/typegen.ts`, unit
 * tests). Whole-API generation in `extract.ts` / `generate.ts` uses the
 * `TsTypeGraph` arena directly so shared types are deduplicated and formatted
 * across the entire API.
 *
 * @module
 */

import type { ZodType } from "zod";
import { isIdentifier, propertyKey, TsTypeGraphBuilder } from "./ir.ts";
import { planTypes, type TypePlan } from "./plan.ts";
import { formatType } from "./format.ts";

export { isIdentifier, propertyKey };

// =============================================================================
// Options
// =============================================================================

export interface TypeStringOptions {
  /**
   * Which side of the schema to describe. Default: `"output"`.
   *
   * - `"output"`: what parsing produces (`z.output`).
   * - `"input"`: what a caller provides (`z.input`). Fields with a default
   *   are optional, a pipe is described by its input side. One deliberate
   *   difference from `z.input`: a coerced schema (`z.coerce.number()`) is
   *   described by its target type, not `unknown`, because a client
   *   serialises the value and the server coerces it back.
   */
  readonly io?: "input" | "output" | undefined;
  /**
   * Describe the value as it exists after a JSON round trip. Default: off.
   *
   * With `"json"`, an output `Date` is a `string`, and schemas that JSON
   * cannot carry (bigint, symbol, map, set, function, promise) are rejected
   * with an error that names the path.
   */
  readonly wire?: "json" | undefined;
  /**
   * Collects named declarations. Required for recursive schemas, which
   * cannot be written as one inline type.
   */
  readonly declarations?: TypeDeclarations | undefined;
  /**
   * How to describe a schema whose type depends on the request
   * (`projection()`, `expansion()`). Default: `"fallback"`.
   *
   * - `"fallback"`: the type that holds for every request.
   * - `"families"`: `Dependent<Family, Fallback>`, to be applied to the
   *   request with `Resolve`. The helper types used are recorded in
   *   `declarations.helpers`; the output has to import them.
   */
  readonly dependent?: "fallback" | "families" | undefined;
}

/**
 * Named type declarations produced while converting schemas incrementally with
 * `zodToTypeString()`.
 *
 * Share one instance across all conversions that end up in the same file.
 */
export class TypeDeclarations {
  readonly #names = new Map<unknown, Map<string, string>>();
  readonly #texts = new Map<string, string>();
  readonly #used = new Set<string>();
  /**
   * Helper types the converted text refers to (`Dependent`, `Projection`,
   * ...). A file that contains the text imports them from the client entry
   * point of this package.
   */
  readonly helpers: Set<string> = new Set<string>();

  /** Name already given to this schema (or structural key) in this mode. */
  nameOf(key: unknown, mode: string): string | undefined {
    return this.#names.get(key)?.get(mode);
  }

  /** Assign a unique name for `key` in `mode`. */
  assign(key: unknown, mode: string, preferred: string): string {
    let name = preferred;
    for (let n = 2; this.#used.has(name); n++) name = `${preferred}${n}`;
    this.#used.add(name);

    let byMode = this.#names.get(key);
    if (!byMode) this.#names.set(key, byMode = new Map());
    byMode.set(mode, name);
    return name;
  }

  /** Record the type text of a named declaration. */
  define(name: string, text: string): void {
    this.#texts.set(name, text);
  }

  /** `[name, type text]` in definition order. */
  entries(): [string, string][] {
    return [...this.#texts];
  }

  get size(): number {
    return this.#texts.size;
  }
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Convert a Zod schema to a single-line TypeScript type string.
 *
 * A recursive schema becomes a named declaration in `options.declarations`
 * and the returned text is that name. Without `declarations`, a recursive
 * schema is an error.
 */
export function zodToTypeString(
  schema: ZodType,
  options: TypeStringOptions = {},
): string {
  const io = options.io ?? "output";
  const declarations = options.declarations ?? new TypeDeclarations();
  const families = options.dependent === "families";
  const mode = `${io}:${options.wire ?? ""}${families ? ":families" : ""}`;

  const builder = new TsTypeGraphBuilder();
  const rootId = builder.lower(schema, {
    io,
    wire: options.wire,
    dependent: options.dependent,
  });
  const graph = builder.build();

  // Only hoist cycle-breaking recursive schemas in single-schema mode.
  const plan = planTypes(graph, [{ id: rootId, hint: "" }], {
    hoistShared: false,
    hoistNamed: false,
  });

  for (const helper of plan.helpers) declarations.helpers.add(helper);

  if (plan.declarations.length === 0) {
    return formatType(graph, plan, rootId, { maxWidth: Infinity });
  }

  if (!options.declarations) {
    const names = plan.declarations
      .map((d) => {
        const own = graph.meta[d.id]?.ownNames?.[0];
        const base = own ?? "Recursive";
        return io === "input" ? `${base}Input` : base;
      })
      .join(", ");
    throw new Error(
      `The schema is recursive (${names}). Pass \`declarations\` to zodToTypeString to collect the named types it needs.`,
    );
  }

  // Reconcile any newly discovered cyclic declarations with `declarations` so
  // repeated calls with the same schema reuse the same declaration name.
  const resolvedNames = new Map<number, string>();
  const toDefine: { readonly id: number; readonly name: string }[] = [];

  for (const decl of plan.declarations) {
    // Structural key for deduplicating identical recursive schemas across calls.
    const selfPlan: TypePlan = {
      ...plan,
      names: new Map(
        plan.declarations.map((d, idx) => [
          d.id,
          d.id === decl.id ? "$SELF" : `$CYC${idx}`,
        ]),
      ),
    };
    const bodyKey = formatType(graph, selfPlan, decl.id, {
      maxWidth: Infinity,
      expandRoot: true,
    });
    const existing = declarations.nameOf(bodyKey, mode);
    if (existing !== undefined) {
      resolvedNames.set(decl.id, existing);
      continue;
    }

    const own = graph.meta[decl.id]?.ownNames?.[0];
    const base = own ?? "Recursive";
    const preferred = io === "input" ? `${base}Input` : base;
    const assigned = declarations.assign(bodyKey, mode, preferred);
    resolvedNames.set(decl.id, assigned);
    toDefine.push({ id: decl.id, name: assigned });
  }

  const finalPlan: TypePlan = {
    ...plan,
    names: resolvedNames,
  };

  for (const { id, name } of toDefine) {
    const text = formatType(graph, finalPlan, id, {
      maxWidth: Infinity,
      expandRoot: true,
    });
    declarations.define(name, text);
  }

  return formatType(graph, finalPlan, rootId, { maxWidth: Infinity });
}
