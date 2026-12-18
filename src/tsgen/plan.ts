/**
 * Whole-API planning pass over a `TsTypeGraph`:
 *
 * 1. Reachability from the chosen format's roots (and required `Dependent` helpers).
 * 2. Structural equivalence (bottom-up hash-consing for acyclic nodes, canonical
 *    rooted signatures for cyclic SCCs).
 * 3. Tarjan SCC analysis on the canonical graph: cycle-breaking anchors and
 *    TS2456-safe index-signature records.
 * 4. Bottom-up hoisting decisions (always hoist cycles and `.meta({ id })`
 *    schemas; auto-hoist shared compound types that save bytes).
 * 5. Deterministic, order-independent, proposal-based naming + alphabetical
 *    declaration ordering.
 *
 * @module
 */

import {
  isIdentifier,
  type TsTypeGraph,
  type TsTypeNode,
  type TypeId,
} from "./ir.ts";

// =============================================================================
// Public types
// =============================================================================

/** One entry point into the graph (an endpoint part, error map, event, etc.). */
export interface RootEntry {
  readonly id: TypeId;
  /** Contextual name hint used if the root itself is hoisted. */
  readonly hint: string;
  readonly role?: "errors" | "headers" | "event" | "part" | undefined;
}

/** Options for `planTypes()`. */
export interface PlanOptions {
  /**
   * Extra identifiers that hoisted types must not collide with (e.g. endpoint
   * export names in the `"types"` format).
   */
  readonly forbid?: Iterable<string> | undefined;
  /**
   * Whether to automatically hoist shared non-recursive, unnamed types.
   * Defaults to `true`. (`zodToTypeString` sets `false` so standalone single-
   * schema conversions only hoist cycles.)
   */
  readonly hoistShared?: boolean | undefined;
  /**
   * Whether to hoist schemas carrying `.meta({ id })` even when non-recursive.
   * Defaults to `true`.
   */
  readonly hoistNamed?: boolean | undefined;
}

/** One named `export type` declaration selected by the planner. */
export interface TypeDeclaration {
  readonly id: TypeId;
  readonly name: string;
}

/** Result of planning a `TsTypeGraph` for emission. */
export interface TypePlan {
  /** Canonical `TypeId` for every original `TypeId` in `graph.nodes`. */
  readonly canonical: readonly TypeId[];
  /** Named declarations to emit, sorted alphabetically by `name`. */
  readonly declarations: readonly TypeDeclaration[];
  /** Assigned TypeScript identifier for every hoisted canonical `TypeId`. */
  readonly names: ReadonlyMap<TypeId, string>;
  /**
   * Canonical `record` nodes with `string` keys that participate in a cycle
   * and must be emitted as `{ [key: string]: V; }` instead of `Record<string, V>`
   * to avoid TS2456.
   */
  readonly indexSigRecords: ReadonlySet<TypeId>;
  /** Sorted helper type names to import from `@dgellow/typed-endpoints/client`. */
  readonly helpers: readonly string[];
}

// =============================================================================
// Constants & lexical helpers
// =============================================================================

/** Minimum effective inline length (chars) before auto-hoisting a shared type. */
const MIN_HOIST_LENGTH = 36;
/** Assumed average length of a hoisted type name reference. */
const EST_NAME_LEN = 14;
/** Fixed overhead of `export type <Name> = ...;\n`. */
const DECL_OVERHEAD = 24;

/**
 * TypeScript/JavaScript reserved words, built-in types used in generated files,
 * and module-level exports that no hoisted type may shadow.
 */
const BASE_FORBIDDEN: ReadonlySet<string> = new Set([
  // JS / TS keywords & contextual type keywords
  "any",
  "as",
  "asserts",
  "async",
  "await",
  "bigint",
  "boolean",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "declare",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "get",
  "if",
  "implements",
  "import",
  "in",
  "infer",
  "instanceof",
  "interface",
  "is",
  "keyof",
  "let",
  "module",
  "namespace",
  "never",
  "new",
  "null",
  "number",
  "object",
  "of",
  "out",
  "override",
  "package",
  "private",
  "protected",
  "public",
  "readonly",
  "require",
  "return",
  "satisfies",
  "set",
  "static",
  "string",
  "super",
  "switch",
  "symbol",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "unique",
  "unknown",
  "var",
  "void",
  "while",
  "with",
  "yield",
  // Built-in TS & Web types referenced in generated signatures
  "Array",
  "ArrayBuffer",
  "ArrayBufferView",
  "Blob",
  "Boolean",
  "Date",
  "Error",
  "File",
  "FormData",
  "Function",
  "Headers",
  "Map",
  "Number",
  "Object",
  "Omit",
  "Partial",
  "Pick",
  "Promise",
  "ReadableStream",
  "Readonly",
  "ReadonlyArray",
  "ReadonlyMap",
  "ReadonlySet",
  "Record",
  "Request",
  "Required",
  "Response",
  "Set",
  "String",
  "Symbol",
  "Uint8Array",
  "URLSearchParams",
  // Module-level exports of generated files
  "Api",
  "routes",
]);

/**
 * Generic wrapper/field names that yield to more domain-specific names when
 * ranking contextual proposals.
 */
const GENERIC_NAMES: ReadonlySet<string> = new Set([
  "Body",
  "Config",
  "Data",
  "Detail",
  "Details",
  "Entry",
  "Info",
  "Input",
  "Item",
  "List",
  "Meta",
  "Metadata",
  "Node",
  "Object",
  "Option",
  "Output",
  "Param",
  "Params",
  "Payload",
  "Query",
  "Record",
  "Response",
  "Result",
  "Row",
  "Spec",
  "State",
  "Type",
  "Value",
]);

/** Convert `foo_bar`, `foo-bar`, `fooBar` into `FooBar`. */
export function pascalCase(raw: string): string {
  const words = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w !== "");
  const joined = words
    .map((w) => w.slice(0, 1).toUpperCase() + w.slice(1))
    .join("");
  if (joined === "") return "";
  return /^[0-9]/.test(joined) ? `_${joined}` : joined;
}

/** Words ending in `-ies` whose singular ends in `-ie`, not `-y`. */
const IE_PLURALS: ReadonlySet<string> = new Set([
  "cookies",
  "movies",
  "zombies",
  "calories",
  "series",
  "species",
]);

/** Irregular English plurals (lowercase) → singular. */
const IRREGULAR_PLURALS: Readonly<Record<string, string>> = {
  children: "child",
  people: "person",
  entries: "entry",
};

/** Conservative English singulariser for camelCase/PascalCase field names. */
export function singularize(name: string): string {
  const lower = name.toLowerCase();
  const irregular = IRREGULAR_PLURALS[lower];
  if (irregular !== undefined) {
    return name[0] === name[0]?.toUpperCase()
      ? irregular[0]!.toUpperCase() + irregular.slice(1)
      : irregular;
  }
  if (name.length <= 3) return name;
  if (lower.endsWith("series") || lower.endsWith("species")) return name;
  if (lower.endsWith("ies") && name.length > 4) {
    for (const exc of IE_PLURALS) {
      if (lower.endsWith(exc)) return name.slice(0, -1);
    }
    return name.slice(0, -3) + "y";
  }
  if (
    /(?:statuses|addresses|boxes|branches|matches|batches|patches|hashes|fixes|indexes|classes|aliases|prefixes|suffixes)$/
      .test(
        lower,
      )
  ) {
    return name.slice(0, -2);
  }
  if (
    lower.endsWith("s") &&
    !lower.endsWith("ss") &&
    !lower.endsWith("us") &&
    !lower.endsWith("is")
  ) {
    return name.slice(0, -1);
  }
  return name;
}

/** Compare two strings deterministically by UTF-16 code unit order. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// =============================================================================
// Graph traversal helpers
// =============================================================================

/** Direct child `TypeId`s referenced by `node`, in deterministic order. */
export function childIds(node: TsTypeNode): TypeId[] {
  switch (node.kind) {
    case "primitive":
    case "literal":
      return [];
    case "template": {
      const ids: TypeId[] = [];
      for (const p of node.parts) {
        if (typeof p !== "string") ids.push(p.type);
      }
      return ids;
    }
    case "array":
      return [node.element];
    case "tuple": {
      const ids = node.items.map((it) => it.type);
      if (node.rest !== undefined) ids.push(node.rest);
      return ids;
    }
    case "object": {
      const ids = node.props.map((p) => p.type);
      if (node.catchall !== undefined) ids.push(node.catchall);
      return ids;
    }
    case "record":
    case "map":
      return [node.key, node.value];
    case "set":
      return [node.value];
    case "promise":
    case "readonly":
      return [node.inner];
    case "function":
      return [node.input, node.output];
    case "union":
    case "intersection":
      return [...node.members];
    case "dependent": {
      const ids: TypeId[] = [node.base];
      for (const r of node.relations ?? []) ids.push(r.type);
      ids.push(node.fallback);
      return ids;
    }
  }
}

/** Whether `node` is `null` or `undefined`. */
function isNullishPrimitive(node: TsTypeNode | undefined): boolean {
  return node?.kind === "primitive" &&
    (node.name === "null" || node.name === "undefined");
}

/**
 * Count distinct non-nullish members of a union node (walking through nested
 * canonical nodes via `remap`).
 */
function nonNullishCount(
  members: readonly TypeId[],
  nodes: readonly TsTypeNode[],
  remap: (id: TypeId) => TypeId,
): number {
  let count = 0;
  for (const m of members) {
    if (!isNullishPrimitive(nodes[remap(m)])) count++;
  }
  return count;
}

/**
 * Tarjan's strongly connected components over a directed graph restricted to
 * `subset`. Returns SCCs in reverse topological order (leaves first).
 */
function tarjanSccs(
  subset: readonly TypeId[],
  neighbors: (id: TypeId) => readonly TypeId[],
): {
  readonly sccs: readonly (readonly TypeId[])[];
  readonly sccOf: ReadonlyMap<TypeId, number>;
  readonly cyclic: readonly boolean[];
} {
  const allowed = new Set(subset);
  const index = new Map<TypeId, number>();
  const low = new Map<TypeId, number>();
  const onStack = new Set<TypeId>();
  const stack: TypeId[] = [];
  const sccs: TypeId[][] = [];
  const sccOf = new Map<TypeId, number>();
  let nextIndex = 0;

  interface Frame {
    readonly id: TypeId;
    readonly edges: readonly TypeId[];
    edgeIdx: number;
  }

  for (const root of subset) {
    if (index.has(root)) continue;
    const frames: Frame[] = [{
      id: root,
      edges: neighbors(root).filter((n) => allowed.has(n)),
      edgeIdx: 0,
    }];
    index.set(root, nextIndex);
    low.set(root, nextIndex);
    nextIndex++;
    stack.push(root);
    onStack.add(root);

    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      if (frame.edgeIdx < frame.edges.length) {
        const next = frame.edges[frame.edgeIdx++]!;
        if (!index.has(next)) {
          index.set(next, nextIndex);
          low.set(next, nextIndex);
          nextIndex++;
          stack.push(next);
          onStack.add(next);
          frames.push({
            id: next,
            edges: neighbors(next).filter((n) => allowed.has(n)),
            edgeIdx: 0,
          });
        } else if (onStack.has(next)) {
          low.set(
            frame.id,
            Math.min(low.get(frame.id)!, index.get(next)!),
          );
        }
        continue;
      }

      frames.pop();
      if (frames.length > 0) {
        const parent = frames[frames.length - 1]!.id;
        low.set(parent, Math.min(low.get(parent)!, low.get(frame.id)!));
      }

      if (low.get(frame.id) === index.get(frame.id)) {
        const sccId = sccs.length;
        const members: TypeId[] = [];
        let member: TypeId;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          sccOf.set(member, sccId);
          members.push(member);
        } while (member !== frame.id);
        sccs.push(members);
      }
    }
  }

  const cyclic = sccs.map((members) => {
    if (members.length > 1) return true;
    const only = members[0]!;
    return neighbors(only).includes(only);
  });

  return { sccs, sccOf, cyclic };
}

// =============================================================================
// Structural canonical keys
// =============================================================================

/**
 * Deterministic structural key for a node, parameterised by how child edges
 * are rendered (`childKey`).
 */
function nodeKey(
  node: TsTypeNode,
  childKey: (id: TypeId) => string,
): string {
  switch (node.kind) {
    case "primitive":
      return `P:${node.name}`;
    case "literal":
      return `L:${node.text}`;
    case "template":
      return `T:[${
        node.parts.map((p) =>
          typeof p === "string" ? JSON.stringify(p) : `\${${childKey(p.type)}}`
        ).join(",")
      }]`;
    case "array":
      return `A:${childKey(node.element)}`;
    case "tuple":
      return `U:[${
        node.items.map((it) => `${childKey(it.type)}${it.optional ? "?" : ""}`)
          .join(",")
      }|${node.rest !== undefined ? childKey(node.rest) : ""}]`;
    case "object":
      return `O:{${
        node.props.map((p) =>
          `${p.numericKey ? "#" : ""}${JSON.stringify(p.key)}:${
            p.optional ? 1 : 0
          }:${childKey(p.type)}:${
            p.doc !== undefined ? JSON.stringify(p.doc) : ""
          }`
        ).join(",")
      }|${node.catchall !== undefined ? childKey(node.catchall) : ""}|${
        node.catchallOpen ? 1 : 0
      }}`;
    case "record":
      return `R:${node.partial ? 1 : 0}:${childKey(node.key)}:${
        childKey(node.value)
      }`;
    case "map":
      return `M:${childKey(node.key)}:${childKey(node.value)}`;
    case "set":
      return `S:${childKey(node.value)}`;
    case "promise":
      return `Pr:${childKey(node.inner)}`;
    case "function":
      return `F:${childKey(node.input)}=>${childKey(node.output)}`;
    case "readonly":
      return `Ro:${node.style}:${childKey(node.inner)}`;
    case "union": {
      const seen = new Set<string>();
      const parts: string[] = [];
      for (const m of node.members) {
        const k = childKey(m);
        if (!seen.has(k)) {
          seen.add(k);
          parts.push(k);
        }
      }
      return `|:(${parts.join("|")})`;
    }
    case "intersection":
      return `&:(${node.members.map(childKey).join("&")})`;
    case "dependent":
      return `D:${node.familyKind}:${JSON.stringify(node.param)}:${
        childKey(node.base)
      }:${
        (node.relations ?? []).map((r) =>
          `${JSON.stringify(r.name)}=${childKey(r.type)}`
        ).join(",")
      }:${childKey(node.fallback)}`;
  }
}

/**
 * Canonical rooted signature for a node inside a cyclic SCC: nodes inside the
 * SCC are numbered by first DFS discovery from `start`; nodes outside use
 * their already-computed canonical `TypeId`.
 */
function cyclicSignature(
  start: TypeId,
  sccMembers: ReadonlySet<TypeId>,
  nodes: readonly TsTypeNode[],
  canonical: readonly TypeId[],
): string {
  const localId = new Map<TypeId, number>();
  const expand = (id: TypeId): string => {
    if (!sccMembers.has(id)) return `#${canonical[id]!}`;
    const existing = localId.get(id);
    if (existing !== undefined) return `@${existing}`;
    const idx = localId.size;
    localId.set(id, idx);
    return `@${idx}=${nodeKey(nodes[id]!, expand)}`;
  };
  return expand(start);
}

// =============================================================================
// Planner
// =============================================================================

/**
 * Analyse `graph` from `roots` and return a deterministic `TypePlan` for
 * emission.
 */
export function planTypes(
  graph: TsTypeGraph,
  roots: readonly RootEntry[],
  options: PlanOptions = {},
): TypePlan {
  const hoistShared = options.hoistShared ?? true;
  const hoistNamed = options.hoistNamed ?? true;
  const { nodes, meta } = graph;
  const nodeCount = nodes.length;

  // ---------------------------------------------------------------------------
  // Pass 1: Reachability & required Dependent helpers
  // ---------------------------------------------------------------------------
  const reachableList: TypeId[] = [];
  const reachable = new Set<TypeId>();
  const helperSet = new Set<string>();

  const queue: TypeId[] = [];
  for (const root of roots) {
    if (!reachable.has(root.id) && root.id >= 0 && root.id < nodeCount) {
      reachable.add(root.id);
      queue.push(root.id);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]!;
    reachableList.push(id);
    const node = nodes[id]!;
    if (node.kind === "dependent") {
      helperSet.add("Dependent");
      if (node.familyKind === "projection") helperSet.add("Projection");
      else if (node.familyKind === "selection") helperSet.add("Selection");
      else helperSet.add("Expansion");
    }
    for (const child of childIds(node)) {
      if (!reachable.has(child)) {
        reachable.add(child);
        queue.push(child);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Pass 2: Structural canonicalisation (acyclic + cyclic SCCs)
  // ---------------------------------------------------------------------------
  const canonical: TypeId[] = Array.from({ length: nodeCount }, (_, i) => i);
  const contentHash = new Map<TypeId, string>();
  const { sccs, cyclic } = tarjanSccs(
    reachableList,
    (id) => childIds(nodes[id]!),
  );

  // Explicit `.meta({ id })` names separate schemas that were intentionally
  // given distinct domain names, while unnamed schemas with the same structure
  // merge freely into an existing named or unnamed canonical node.
  const ownNameOf = (id: TypeId): string | undefined => meta[id]?.ownNames?.[0];

  const byKey = new Map<string, TypeId>();
  const byKeyAndName = new Map<string, TypeId>();
  const byCyclicSig = new Map<string, TypeId>();
  const byCyclicSigAndName = new Map<string, TypeId>();
  const claimedOwnName = new Map<TypeId, string>();

  const registerCanonical = (
    id: TypeId,
    key: string,
    table: Map<string, TypeId>,
    namedTable: Map<string, TypeId>,
  ): void => {
    const own = hoistNamed ? ownNameOf(id) : undefined;
    if (own !== undefined) {
      const namedKey = `${key}@${own}`;
      const existingNamed = namedTable.get(namedKey);
      if (existingNamed !== undefined) {
        canonical[id] = existingNamed;
        return;
      }
      // Never merge unnamed primitives/literals (e.g. plain `string`) with an
      // explicitly named alias (`UserId = string`).
      const shareWithUnnamed = nodes[id]!.kind !== "primitive" &&
        nodes[id]!.kind !== "literal";
      const existingAny = shareWithUnnamed ? table.get(key) : undefined;
      if (
        existingAny !== undefined &&
        claimedOwnName.get(existingAny) === undefined
      ) {
        // Unnamed node arrived first: keep canonical id and attach our ownName
        // when meta is merged below.
        canonical[id] = existingAny;
        claimedOwnName.set(existingAny, own);
        namedTable.set(namedKey, existingAny);
        return;
      }
      canonical[id] = id;
      claimedOwnName.set(id, own);
      namedTable.set(namedKey, id);
      if (shareWithUnnamed && existingAny === undefined) table.set(key, id);
      contentHash.set(id, namedKey);
      return;
    }

    const existing = table.get(key);
    if (existing !== undefined) {
      canonical[id] = existing;
      return;
    }
    canonical[id] = id;
    table.set(key, id);
    contentHash.set(id, key);
  };

  for (let sccIdx = 0; sccIdx < sccs.length; sccIdx++) {
    const members = sccs[sccIdx]!;
    if (!cyclic[sccIdx]) {
      const id = members[0]!;
      const node = nodes[id]!;
      // Collapse a union whose distinct canonical members reduced to 1.
      if (node.kind === "union") {
        const distinct = [...new Set(node.members.map((m) => canonical[m]!))];
        if (distinct.length === 1 && ownNameOf(id) === undefined) {
          canonical[id] = distinct[0]!;
          continue;
        }
      }
      const key = nodeKey(node, (c) => `#${canonical[c]!}`);
      registerCanonical(id, key, byKey, byKeyAndName);
    } else {
      const memberSet = new Set(members);
      // Compute every member's signature before mutating `canonical`, so all
      // nodes in the SCC see the same pre-merge SCC membership.
      const sigs = members.map((u) =>
        [u, cyclicSignature(u, memberSet, nodes, canonical)] as const
      );
      for (const [u, sig] of sigs) {
        registerCanonical(u, sig, byCyclicSig, byCyclicSigAndName);
      }
    }
  }

  // Merge metadata (`ownNames`, `sides`) across nodes that share a canonical id.
  const mergedOwnNames = new Map<TypeId, Set<string>>();
  const mergedSides = new Map<TypeId, Set<"input" | "output">>();
  for (const id of reachableList) {
    const cid = canonical[id]!;
    const m = meta[id];
    if (!m) continue;
    if (m.ownNames && m.ownNames.length > 0) {
      let set = mergedOwnNames.get(cid);
      if (!set) mergedOwnNames.set(cid, set = new Set());
      for (const n of m.ownNames) set.add(n);
    }
    if (m.sides && m.sides.length > 0) {
      let set = mergedSides.get(cid);
      if (!set) mergedSides.set(cid, set = new Set());
      for (const s of m.sides) set.add(s);
    }
  }

  // ---------------------------------------------------------------------------
  // Pass 3: Canonical graph, in-degrees, SCCs, cycle breakers, TS2456 records
  // ---------------------------------------------------------------------------
  const canonNodes: TypeId[] = [];
  const canonSet = new Set<TypeId>();
  for (const id of reachableList) {
    const cid = canonical[id]!;
    if (!canonSet.has(cid)) {
      canonSet.add(cid);
      canonNodes.push(cid);
    }
  }

  const canonChildren = (cid: TypeId): TypeId[] =>
    childIds(nodes[cid]!).map((c) => canonical[c]!);

  // Edge-multiplicity in-degree across canonical nodes + roots.
  const inDegree = new Map<TypeId, number>();
  const bumpIn = (cid: TypeId): void => {
    inDegree.set(cid, (inDegree.get(cid) ?? 0) + 1);
  };
  for (const root of roots) {
    if (root.id >= 0 && root.id < nodeCount) bumpIn(canonical[root.id]!);
  }
  for (const cid of canonNodes) {
    for (const child of canonChildren(cid)) bumpIn(child);
  }

  const canonTarjan = tarjanSccs(canonNodes, canonChildren);
  const hoisted = new Set<TypeId>();
  const indexSigRecords = new Set<TypeId>();

  // Break every cyclic SCC cleanly (order-independent anchor selection).
  const isStringPrimitive = (cid: TypeId): boolean => {
    const n = nodes[cid];
    return n?.kind === "primitive" && n.name === "string";
  };

  for (let sccIdx = 0; sccIdx < canonTarjan.sccs.length; sccIdx++) {
    if (!canonTarjan.cyclic[sccIdx]) continue;
    const members = canonTarjan.sccs[sccIdx]!;
    const memberSet = new Set(members);

    // Every `Record<string, V>` inside a cyclic SCC uses an index signature.
    for (const cid of members) {
      const node = nodes[cid]!;
      if (node.kind === "record" && isStringPrimitive(canonical[node.key]!)) {
        indexSigRecords.add(cid);
      }
    }

    // Count external references into each member (from roots + outside the SCC).
    const externalRefs = new Map<TypeId, number>();
    for (const root of roots) {
      const cid = canonical[root.id]!;
      if (memberSet.has(cid)) {
        externalRefs.set(cid, (externalRefs.get(cid) ?? 0) + 1);
      }
    }
    for (const cid of canonNodes) {
      if (memberSet.has(cid)) continue;
      for (const child of canonChildren(cid)) {
        if (memberSet.has(child)) {
          externalRefs.set(child, (externalRefs.get(child) ?? 0) + 1);
        }
      }
    }

    const anchorRank = (a: TypeId, b: TypeId): number => {
      const ownA = (mergedOwnNames.get(a)?.size ?? 0) > 0 ? 1 : 0;
      const ownB = (mergedOwnNames.get(b)?.size ?? 0) > 0 ? 1 : 0;
      if (ownA !== ownB) return ownB - ownA;

      const extA = externalRefs.get(a) ?? 0;
      const extB = externalRefs.get(b) ?? 0;
      if (extA !== extB) return extB - extA;

      const kindScore = (id: TypeId): number => {
        const k = nodes[id]!.kind;
        if (k === "object" || k === "union") return 2;
        if (k === "intersection") return 1;
        return 0;
      };
      const kA = kindScore(a);
      const kB = kindScore(b);
      if (kA !== kB) return kB - kA;

      const degA = inDegree.get(a) ?? 0;
      const degB = inDegree.get(b) ?? 0;
      if (degA !== degB) return degB - degA;

      return compareStrings(
        contentHash.get(a) ?? "",
        contentHash.get(b) ?? "",
      );
    };

    // Iteratively hoist the best anchor until no cycle remains un-broken in
    // this SCC.
    const remaining = new Set(members);
    while (remaining.size > 0) {
      const sub = tarjanSccs(
        [...remaining],
        (id) => canonChildren(id).filter((c) => remaining.has(c)),
      );
      let brokeAny = false;
      for (let i = 0; i < sub.sccs.length; i++) {
        if (!sub.cyclic[i]) continue;
        const subMembers = [...sub.sccs[i]!].sort(anchorRank);
        const chosen = subMembers[0]!;
        hoisted.add(chosen);
        remaining.delete(chosen);
        brokeAny = true;
      }
      if (!brokeAny) break;
    }
  }

  // Always hoist explicit `.meta({ id })` schemas when enabled.
  if (hoistNamed) {
    for (const cid of canonNodes) {
      if ((mergedOwnNames.get(cid)?.size ?? 0) > 0) hoisted.add(cid);
    }
  }

  // ---------------------------------------------------------------------------
  // Pass 4: Top-down emitted-count propagation & hoisting of shared types
  //
  // A non-hoisted node (such as `array(T)` or `T | null | undefined`) is
  // inlined at every parent, so its children inherit its full emitted count.
  // A hoisted node is emitted once in its `export type` declaration, so its
  // children receive 1 per edge from it. Evaluating parents before children
  // (reverse Tarjan SCC order) hoists outer shared types first so their
  // private single-use sub-objects stay inline, while shared inner types
  // (`Provenance`, `SourceRef`, `Revision`, `BlockInput`, ...) receive their
  // true emitted counts through `array`/`optional`/`nullable` wrappers.
  // ---------------------------------------------------------------------------
  const isHoistCandidate = (cid: TypeId): boolean => {
    const node = nodes[cid]!;
    return (node.kind === "object" &&
      (node.props.length > 0 || node.catchall !== undefined)) ||
      (node.kind === "union" &&
        nonNullishCount(node.members, nodes, (id) => canonical[id]!) >= 2) ||
      node.kind === "intersection";
  };

  const computeEffectiveLens = (): Map<TypeId, number> => {
    const lens = new Map<TypeId, number>();
    const refLen = (cid: TypeId): number =>
      hoisted.has(cid) ? EST_NAME_LEN : (lens.get(cid) ?? EST_NAME_LEN);

    const measure = (cid: TypeId): number => {
      const node = nodes[cid]!;
      switch (node.kind) {
        case "primitive":
          return node.name.length;
        case "literal":
          return node.text.length;
        case "template":
          return 2 + node.parts.reduce(
            (acc, p) =>
              acc +
              (typeof p === "string"
                ? p.length
                : 3 + refLen(canonical[p.type]!)),
            0,
          );
        case "array":
          return refLen(canonical[node.element]!) + 2;
        case "tuple":
          return 2 +
            node.items.reduce(
              (acc, it) =>
                acc + refLen(canonical[it.type]!) + (it.optional ? 3 : 2),
              0,
            ) +
            (node.rest !== undefined ? refLen(canonical[node.rest]!) + 5 : 0);
        case "object": {
          let total = 4;
          for (const p of node.props) {
            total += p.key.length + (p.optional ? 3 : 2) +
              refLen(canonical[p.type]!) + 2;
            if (p.doc !== undefined) total += p.doc.length + 7;
          }
          if (node.catchall !== undefined) {
            total += 18 + refLen(canonical[node.catchall]!);
          }
          return total;
        }
        case "record":
          return (node.partial ? 9 : 0) + 9 +
            refLen(canonical[node.key]!) + refLen(canonical[node.value]!);
        case "map":
          return 6 + refLen(canonical[node.key]!) +
            refLen(canonical[node.value]!);
        case "set":
          return 5 + refLen(canonical[node.value]!);
        case "promise":
          return 9 + refLen(canonical[node.inner]!);
        case "function":
          return 14 + refLen(canonical[node.input]!) +
            refLen(canonical[node.output]!);
        case "readonly":
          return 10 + refLen(canonical[node.inner]!);
        case "union": {
          let total = 0;
          for (let i = 0; i < node.members.length; i++) {
            if (i > 0) total += 3;
            total += refLen(canonical[node.members[i]!]!);
          }
          return total;
        }
        case "intersection": {
          let total = 0;
          for (let i = 0; i < node.members.length; i++) {
            if (i > 0) total += 3;
            total += refLen(canonical[node.members[i]!]!);
          }
          return total;
        }
        case "dependent":
          return 24 + node.param.length + refLen(canonical[node.base]!) +
            refLen(canonical[node.fallback]!) +
            (node.relations ?? []).reduce(
              (acc, r) => acc + r.name.length + 4 + refLen(canonical[r.type]!),
              0,
            );
      }
    };

    for (const members of canonTarjan.sccs) {
      for (const cid of members) lens.set(cid, measure(cid));
    }
    return lens;
  };

  const mandatoryHoisted = new Set<TypeId>(hoisted);
  const CAP = 10_000;

  if (hoistShared) {
    const initialLens = computeEffectiveLens();
    const emittedCount = new Map<TypeId, number>();
    const addEmitted = (cid: TypeId, amount: number): void => {
      const prev = emittedCount.get(cid) ?? 0;
      emittedCount.set(cid, Math.min(CAP, prev + amount));
    };

    for (const root of roots) {
      if (root.id >= 0 && root.id < nodeCount) {
        addEmitted(canonical[root.id]!, 1);
      }
    }

    // Walk SCCs top-down (parents before children).
    for (let sccIdx = canonTarjan.sccs.length - 1; sccIdx >= 0; sccIdx--) {
      const members = canonTarjan.sccs[sccIdx]!;
      for (const cid of members) {
        const uses = emittedCount.get(cid) ?? 0;
        if (!hoisted.has(cid) && isHoistCandidate(cid) && uses >= 2) {
          const len = initialLens.get(cid) ?? 0;
          if (
            len >= MIN_HOIST_LENGTH &&
            (uses - 1) * len > uses * EST_NAME_LEN + DECL_OVERHEAD
          ) {
            hoisted.add(cid);
          }
        }
        const pushCount = hoisted.has(cid) ? 1 : uses;
        if (pushCount > 0) {
          for (const child of canonChildren(cid)) {
            addEmitted(child, pushCount);
          }
        }
      }
    }

    // Prune any auto-hoisted node whose *post-hoisting* effective length no
    // longer justifies a separate alias (e.g. a thin wrapper whose large child
    // was also hoisted).
    const finalLens = computeEffectiveLens();
    for (const cid of [...hoisted]) {
      if (mandatoryHoisted.has(cid)) continue;
      const uses = emittedCount.get(cid) ?? 0;
      const len = finalLens.get(cid) ?? 0;
      if (
        uses < 2 ||
        len < MIN_HOIST_LENGTH ||
        (uses - 1) * len <= uses * EST_NAME_LEN + DECL_OVERHEAD
      ) {
        hoisted.delete(cid);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Pass 5: Deterministic, order-independent naming
  // ---------------------------------------------------------------------------
  const forbidden = new Set<string>(BASE_FORBIDDEN);
  for (const h of helperSet) forbidden.add(h);
  for (const extra of options.forbid ?? []) forbidden.add(extra);

  // Unwrap nullish unions (`T | null | undefined` -> `T`) and arrays (`T[]` -> `T`)
  // to discover what hoisted type a property/root is pointing at.
  const unwrapTarget = (
    startCid: TypeId,
  ): { readonly target: TypeId; readonly fromArray: boolean } => {
    let cur = startCid;
    let fromArray = false;
    const seen = new Set<TypeId>();
    while (!seen.has(cur)) {
      seen.add(cur);
      if (hoisted.has(cur)) return { target: cur, fromArray };
      const node = nodes[cur]!;
      if (node.kind === "array") {
        fromArray = true;
        cur = canonical[node.element]!;
        continue;
      }
      if (
        node.kind === "record" || node.kind === "map" || node.kind === "set"
      ) {
        fromArray = true;
        cur = canonical[node.value]!;
        continue;
      }
      if (node.kind === "readonly" || node.kind === "promise") {
        cur = canonical[node.inner]!;
        continue;
      }
      if (
        node.kind === "tuple" && node.items.length > 0 &&
        node.rest === undefined
      ) {
        const distinct = [
          ...new Set(node.items.map((it) => canonical[it.type]!)),
        ];
        if (distinct.length === 1) {
          fromArray = true;
          cur = distinct[0]!;
          continue;
        }
      }
      if (node.kind === "union") {
        const nonNull = node.members
          .map((m) => canonical[m]!)
          .filter((m) => !isNullishPrimitive(nodes[m]));
        const distinct = [...new Set(nonNull)];
        if (distinct.length === 1) {
          cur = distinct[0]!;
          continue;
        }
      }
      break;
    }
    return { target: cur, fromArray };
  };

  // Collect contextual proposals for every hoisted node.
  const propCounts = new Map<TypeId, Map<string, number>>();
  const selfPropCounts = new Map<TypeId, Map<string, number>>();
  const parentRefs = new Map<TypeId, Set<TypeId>>();
  const rootHints = new Map<TypeId, Map<string, number>>();
  const discriminantHints = new Map<TypeId, Set<string>>();

  const addCount = (
    table: Map<TypeId, Map<string, number>>,
    target: TypeId,
    name: string,
  ): void => {
    if (!name || !isIdentifier(name)) return;
    let counts = table.get(target);
    if (!counts) table.set(target, counts = new Map());
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };

  for (const cid of canonNodes) {
    const node = nodes[cid]!;
    if (node.kind === "object") {
      for (const prop of node.props) {
        // Numeric HTTP status keys (`200`, `202`, `404`) are not domain names.
        if (prop.numericKey) continue;
        const { target, fromArray } = unwrapTarget(canonical[prop.type]!);
        if (!hoisted.has(target)) continue;
        const base = pascalCase(prop.key);
        const proposed = fromArray ? singularize(base) : base;
        if (target === cid) {
          // A self-referencing field (e.g. `children`, `parent`, `replies`)
          // names the recursive link rather than the type itself; keep it as a
          // lower-priority fallback behind external references and route hints.
          addCount(selfPropCounts, target, proposed);
        } else {
          addCount(propCounts, target, proposed);
          let parents = parentRefs.get(target);
          if (!parents) parentRefs.set(target, parents = new Set());
          parents.add(cid);
        }
      }
    } else if (node.kind === "union") {
      // Check for a string-literal discriminant property (`type`, `kind`, `action`, ...)
      for (const m of node.members) {
        const mc = canonical[m]!;
        if (!hoisted.has(mc)) continue;
        const mn = nodes[mc]!;
        if (mn.kind !== "object") continue;
        const tagProp = mn.props.find((p) =>
          (p.key === "type" || p.key === "kind" || p.key === "action") &&
          !p.optional &&
          nodes[canonical[p.type]!]?.kind === "literal"
        );
        if (!tagProp) continue;
        const lit = nodes[canonical[tagProp.type]!]!;
        if (lit.kind === "literal" && lit.text.startsWith('"')) {
          const raw = JSON.parse(lit.text) as string;
          const tagName = pascalCase(raw);
          if (tagName) {
            let set = discriminantHints.get(mc);
            if (!set) discriminantHints.set(mc, set = new Set());
            set.add(tagName);
          }
        }
      }
    }
  }

  for (const root of roots) {
    if (root.id < 0 || root.id >= nodeCount) continue;
    const { target, fromArray } = unwrapTarget(canonical[root.id]!);
    if (!hoisted.has(target)) continue;
    const base = pascalCase(root.hint);
    const proposed = fromArray ? singularize(base) : base;
    addCount(rootHints, target, proposed);
  }

  const pickBest = (
    counts: Map<string, number> | undefined,
  ): string | undefined => {
    if (!counts || counts.size === 0) return undefined;
    const entries = [...counts.entries()].sort(
      ([nameA, countA], [nameB, countB]) => {
        const genA = GENERIC_NAMES.has(nameA) ? 1 : 0;
        const genB = GENERIC_NAMES.has(nameB) ? 1 : 0;
        if (genA !== genB) return genA - genB;
        // Prefer full words over 1-2 letter prepositions/abbreviations (e.g. `Author` over `By`).
        const shortA = nameA.length < 3 ? 1 : 0;
        const shortB = nameB.length < 3 ? 1 : 0;
        if (shortA !== shortB) return shortA - shortB;
        if (countA !== countB) return countB - countA;
        if (nameA.length !== nameB.length) return nameA.length - nameB.length;
        return compareStrings(nameA, nameB);
      },
    );
    return entries[0]?.[0];
  };

  // Determine each hoisted node's raw proposed name.
  const hoistedList = [...hoisted].sort((a, b) =>
    compareStrings(contentHash.get(a) ?? "", contentHash.get(b) ?? "")
  );
  const taken = new Set<string>(forbidden);
  const names = new Map<TypeId, string>();

  const claimUnique = (preferred: string): string => {
    let candidate = preferred;
    for (let n = 2; taken.has(candidate); n++) candidate = `${preferred}${n}`;
    taken.add(candidate);
    return candidate;
  };

  const isInputOnly = (cid: TypeId): boolean => {
    const sides = mergedSides.get(cid);
    return sides !== undefined && sides.has("input") && !sides.has("output");
  };

  // Step 5A: Explicit `.meta({ id })` nodes claim their names first.
  const ownGroups = new Map<string, TypeId[]>();
  const autoNodes: TypeId[] = [];
  for (const cid of hoistedList) {
    const own = mergedOwnNames.get(cid);
    if (own && own.size > 0) {
      const chosenOwn = [...own].sort(compareStrings)[0]!;
      let list = ownGroups.get(chosenOwn);
      if (!list) ownGroups.set(chosenOwn, list = []);
      list.push(cid);
    } else {
      autoNodes.push(cid);
    }
  }

  for (
    const [ownName, group] of [...ownGroups.entries()].sort(([a], [b]) =>
      compareStrings(a, b)
    )
  ) {
    const hasOutput = group.some((id) => !isInputOnly(id));
    for (const cid of group) {
      const preferred = hasOutput && isInputOnly(cid)
        ? `${ownName}Input`
        : ownName;
      names.set(cid, claimUnique(preferred));
    }
  }

  // Step 5B: Pick base proposal for every auto-hoisted node.
  const baseProposal = new Map<TypeId, string>();
  for (const cid of autoNodes) {
    const fromProp = pickBest(propCounts.get(cid));
    const fromRoot = pickBest(rootHints.get(cid));
    const fromSelf = pickBest(selfPropCounts.get(cid));
    const fromDisc = discriminantHints.get(cid)
      ? [...discriminantHints.get(cid)!].sort(compareStrings)[0]
      : undefined;

    let chosen: string;
    if (fromProp && !GENERIC_NAMES.has(fromProp)) {
      chosen = fromProp;
    } else if (fromRoot && !GENERIC_NAMES.has(fromRoot)) {
      chosen = fromRoot;
    } else if (fromDisc) {
      chosen = fromDisc;
    } else if (fromProp) {
      chosen = fromProp;
    } else if (fromRoot) {
      chosen = fromRoot;
    } else if (fromSelf) {
      chosen = fromSelf;
    } else {
      // Truly anonymous cyclic or standalone type.
      const sccIdx = canonTarjan.sccOf.get(cid);
      chosen = sccIdx !== undefined && canonTarjan.cyclic[sccIdx]
        ? "Recursive"
        : "SharedType";
    }
    baseProposal.set(cid, chosen);
  }

  // Step 5C: Resolve collisions across auto-hoisted nodes deterministically:
  // 1. Input-only vs output split (`FooInput` vs `Foo`)
  // 2. Parent qualification (`ChangesetStatus` vs `WorkerStatus`)
  // 3. Content-hash-ordered numeric suffix (`Foo`, `Foo2`, ...)
  const byProposal = new Map<string, TypeId[]>();
  for (const cid of autoNodes) {
    const p = baseProposal.get(cid)!;
    let list = byProposal.get(p);
    if (!list) byProposal.set(p, list = []);
    list.push(cid);
  }

  // First pass: apply Input suffix where a colliding group mixes input-only & output.
  const refinedProposal = new Map<TypeId, string>();
  for (const [prop, group] of byProposal) {
    const hasOutput = group.some((id) => !isInputOnly(id));
    for (const cid of group) {
      refinedProposal.set(
        cid,
        group.length > 1 && hasOutput && isInputOnly(cid)
          ? `${prop}Input`
          : prop,
      );
    }
  }

  // Second pass: parent-qualify still-colliding nodes when each has a single
  // clear hoisted parent name.
  const byRefined = new Map<string, TypeId[]>();
  for (const cid of autoNodes) {
    const p = refinedProposal.get(cid)!;
    let list = byRefined.get(p);
    if (!list) byRefined.set(p, list = []);
    list.push(cid);
  }

  const parentLabel = (parentCid: TypeId): string | undefined => {
    const existing = names.get(parentCid) ?? baseProposal.get(parentCid);
    if (existing && !GENERIC_NAMES.has(existing)) return existing;
    const fromProp = pickBest(propCounts.get(parentCid));
    if (fromProp && !GENERIC_NAMES.has(fromProp)) return fromProp;
    return undefined;
  };

  const finalProposal = new Map<TypeId, string>();
  for (const [prop, group] of byRefined) {
    if (group.length <= 1) {
      finalProposal.set(group[0]!, prop);
      continue;
    }
    for (const cid of group) {
      const parents = parentRefs.get(cid);
      const labels = new Set<string>();
      for (const p of parents ?? []) {
        const label = parentLabel(p);
        if (label && !prop.startsWith(label) && label !== prop) {
          labels.add(label);
        }
      }
      if (labels.size === 1) {
        const [only] = labels;
        finalProposal.set(cid, `${only}${prop}`);
      } else {
        finalProposal.set(cid, prop);
      }
    }
  }

  // Final deterministic claim (grouped by proposal, sorted by contentHash).
  const byFinal = new Map<string, TypeId[]>();
  for (const cid of autoNodes) {
    const p = finalProposal.get(cid)!;
    let list = byFinal.get(p);
    if (!list) byFinal.set(p, list = []);
    list.push(cid);
  }

  for (
    const [prop, group] of [...byFinal.entries()].sort(([a], [b]) =>
      compareStrings(a, b)
    )
  ) {
    // Already sorted by contentHash because autoNodes came from hoistedList.
    for (const cid of group) {
      names.set(cid, claimUnique(prop));
    }
  }

  const declarations: TypeDeclaration[] = [...names.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => compareStrings(a.name, b.name));

  return {
    canonical,
    declarations,
    names,
    indexSigRecords,
    helpers: [...helperSet].sort(compareStrings),
  };
}
