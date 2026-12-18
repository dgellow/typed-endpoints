/**
 * AST pretty-printer for `TsTypeGraph` + `TypePlan`.
 *
 * Emits clean, deterministic TypeScript type text:
 * - Short types stay on one line (`{ id: string; }`, `"a" | "b"`).
 * - Wide objects, unions, intersections, tuples and `Dependent<...>` types
 *   break across lines with 2-space indentation so schema edits produce small,
 *   localised git diffs.
 * - Non-hoisted nested unions are flattened and deduplicated at emission time
 *   while hoisted unions stay intact as references (`DecisionStage | undefined`).
 *
 * @module
 */

import { propertyKey, type TsTypeGraph, type TypeId } from "./ir.ts";
import type { TypePlan } from "./plan.ts";

// =============================================================================
// Precedence & options
// =============================================================================

/** Precedence of a TypeScript type expression, lowest binds loosest. */
const Prec = { Function: 0, Union: 1, Intersection: 2, Atom: 3 } as const;
type Prec = (typeof Prec)[keyof typeof Prec];

interface Rendered {
  readonly text: string;
  readonly prec: Prec;
  /**
   * True when `text` begins with a newline (e.g. a broken leading-`|` union or
   * leading-`&` intersection), so an assignment/property prefix attaches
   * directly without a trailing space.
   */
  readonly leadingBreak?: boolean | undefined;
}

/** Options controlling how `formatType()` lays out a type expression. */
export interface FormatOptions {
  /** Base indentation of the line containing this expression. Default: `""`. */
  readonly indent?: string | undefined;
  /**
   * Characters already consumed on the current line before this expression
   * (excluding `indent`), used to decide whether the single-line form fits.
   */
  readonly linePrefixLength?: number | undefined;
  /**
   * Target line width for breaking wide types. Pass `Infinity` for strictly
   * single-line output (`zodToTypeString()`). Default: `88`.
   */
  readonly maxWidth?: number | undefined;
  /**
   * Expand the root node's body even though it has a hoisted name (used when
   * emitting `export type <Name> = <body>;`). Recursive self-references inside
   * its children still render as `<Name>`.
   */
  readonly expandRoot?: boolean | undefined;
}

const DEFAULT_MAX_WIDTH = 88;

function templateText(text: string): string {
  return text.replace(/[\\`]/g, "\\$&").replace(/\$\{/g, "\\${");
}

function formatDocComment(doc: string): string {
  return `/** ${doc.replace(/\*\//g, "*\\/")} */`;
}

function wrapInline(rendered: Rendered, minPrec: Prec): string {
  return rendered.prec < minPrec ? `(${rendered.text})` : rendered.text;
}

/** Attach a formatted RHS to a prefix (`export type Foo =` or `prop:`). */
export function attachRhs(prefix: string, rendered: string): string {
  return rendered.startsWith("\n")
    ? `${prefix}${rendered}`
    : `${prefix} ${rendered}`;
}

// =============================================================================
// Flattening helpers for non-hoisted unions / intersections
// =============================================================================

/**
 * Collect the flat list of canonical member `TypeId`s of a union node,
 * expanding nested unions ONLY when they are not hoisted to a named type.
 */
function flatUnionMembers(
  rootMembers: readonly TypeId[],
  graph: TsTypeGraph,
  plan: TypePlan,
): TypeId[] {
  const result: TypeId[] = [];
  const seen = new Set<TypeId>();

  const visit = (rawId: TypeId): void => {
    const cid = plan.canonical[rawId]!;
    const node = graph.nodes[cid]!;
    if (node.kind === "union" && !plan.names.has(cid)) {
      for (const m of node.members) visit(m);
      return;
    }
    if (!seen.has(cid)) {
      seen.add(cid);
      result.push(cid);
    }
  };

  for (const m of rootMembers) visit(m);
  return result;
}

/**
 * Collect the flat list of canonical member `TypeId`s of an intersection node,
 * expanding nested intersections ONLY when they are not hoisted.
 */
function flatIntersectionMembers(
  rootMembers: readonly TypeId[],
  graph: TsTypeGraph,
  plan: TypePlan,
): TypeId[] {
  const result: TypeId[] = [];
  const visit = (rawId: TypeId): void => {
    const cid = plan.canonical[rawId]!;
    const node = graph.nodes[cid]!;
    if (node.kind === "intersection" && !plan.names.has(cid)) {
      for (const m of node.members) visit(m);
      return;
    }
    result.push(cid);
  };
  for (const m of rootMembers) visit(m);
  return result;
}

// =============================================================================
// Core emitter
// =============================================================================

/**
 * Format node `id` from `graph` using `plan`.
 *
 * When `maxWidth` is finite and the single-line representation exceeds
 * `maxWidth`, compound nodes break cleanly across multiple lines.
 */
export function formatType(
  graph: TsTypeGraph,
  plan: TypePlan,
  id: TypeId,
  options: FormatOptions = {},
): string {
  const indent = options.indent ?? "";
  const linePrefixLength = options.linePrefixLength ?? 0;
  const maxWidth = options.maxWidth ?? DEFAULT_MAX_WIDTH;
  const expandRoot = options.expandRoot ?? false;

  // Memoise single-line renderings of canonical nodes (excluding expandSelf).
  const inlineCache = new Map<TypeId, Rendered>();

  const renderInline = (rawId: TypeId, expandSelf: boolean): Rendered => {
    const cid = plan.canonical[rawId]!;
    if (!expandSelf) {
      const name = plan.names.get(cid);
      if (name !== undefined) return { text: name, prec: Prec.Atom };
      const cached = inlineCache.get(cid);
      if (cached !== undefined) return cached;
    }

    const node = graph.nodes[cid]!;
    let res: Rendered;

    switch (node.kind) {
      case "primitive":
        res = { text: node.name, prec: Prec.Atom };
        break;

      case "literal":
        res = { text: node.text, prec: Prec.Atom };
        break;

      case "template": {
        const parts = node.parts.map((p) =>
          typeof p === "string"
            ? templateText(p)
            : `\${${renderInline(p.type, false).text}}`
        );
        res = { text: `\`${parts.join("")}\``, prec: Prec.Atom };
        break;
      }

      case "array": {
        const elem = renderInline(node.element, false);
        res = {
          text: `${wrapInline(elem, Prec.Atom)}[]`,
          prec: Prec.Atom,
        };
        break;
      }

      case "tuple": {
        const parts = node.items.map((it) => {
          const item = renderInline(it.type, false);
          return it.optional ? `${wrapInline(item, Prec.Atom)}?` : item.text;
        });
        if (node.rest !== undefined) {
          parts.push(
            `...${wrapInline(renderInline(node.rest, false), Prec.Atom)}[]`,
          );
        }
        res = { text: `[${parts.join(", ")}]`, prec: Prec.Atom };
        break;
      }

      case "object": {
        const props = node.props.map((p) => {
          const doc = p.doc !== undefined ? `${formatDocComment(p.doc)} ` : "";
          const opt = p.optional ? "?" : "";
          const keyText = p.numericKey ? p.key : propertyKey(p.key);
          return `${doc}${keyText}${opt}: ${renderInline(p.type, false).text}`;
        });
        let indexed: string | undefined;
        if (node.catchall !== undefined) {
          const val = renderInline(node.catchall, false).text;
          if (node.catchallOpen) {
            props.push(`[key: string]: ${val}`);
          } else {
            indexed = `{ [key: string]: ${val}; }`;
          }
        }
        const own = props.length === 0 ? "{}" : `{ ${props.join("; ")}; }`;
        res = indexed === undefined
          ? { text: own, prec: Prec.Atom }
          : { text: `${own} & ${indexed}`, prec: Prec.Intersection };
        break;
      }

      case "record": {
        const key = renderInline(node.key, false).text;
        const val = renderInline(node.value, false).text;
        const base = plan.indexSigRecords.has(cid)
          ? `{ [key: string]: ${val}; }`
          : `Record<${key}, ${val}>`;
        res = {
          text: node.partial ? `Partial<${base}>` : base,
          prec: Prec.Atom,
        };
        break;
      }

      case "map":
        res = {
          text: `Map<${renderInline(node.key, false).text}, ${
            renderInline(node.value, false).text
          }>`,
          prec: Prec.Atom,
        };
        break;

      case "set":
        res = {
          text: `Set<${renderInline(node.value, false).text}>`,
          prec: Prec.Atom,
        };
        break;

      case "promise":
        res = {
          text: `Promise<${renderInline(node.inner, false).text}>`,
          prec: Prec.Atom,
        };
        break;

      case "function":
        res = {
          text: `(...args: ${renderInline(node.input, false).text}) => ${
            renderInline(node.output, false).text
          }`,
          prec: Prec.Function,
        };
        break;

      case "readonly": {
        const inner = renderInline(node.inner, false);
        switch (node.style) {
          case "array":
            res = { text: `readonly ${inner.text}`, prec: Prec.Union };
            break;
          case "map":
            res = {
              text: inner.text.replace(/^Map</, "ReadonlyMap<"),
              prec: Prec.Atom,
            };
            break;
          case "set":
            res = {
              text: inner.text.replace(/^Set</, "ReadonlySet<"),
              prec: Prec.Atom,
            };
            break;
          case "object":
            res = { text: `Readonly<${inner.text}>`, prec: Prec.Atom };
            break;
        }
        break;
      }

      case "union": {
        const members = flatUnionMembers(node.members, graph, plan);
        const texts: string[] = [];
        const seenTexts = new Set<string>();
        for (const m of members) {
          const rendered = renderInline(m, false);
          const t = wrapInline(rendered, Prec.Union);
          if (!seenTexts.has(t)) {
            seenTexts.add(t);
            texts.push(t);
          }
        }
        if (texts.length === 1) {
          const onlyId = members[0]!;
          res = renderInline(onlyId, false);
        } else {
          res = { text: texts.join(" | "), prec: Prec.Union };
        }
        break;
      }

      case "intersection": {
        const members = flatIntersectionMembers(node.members, graph, plan);
        if (members.length === 1) {
          res = renderInline(members[0]!, false);
        } else {
          const texts = members.map((m) =>
            wrapInline(renderInline(m, false), Prec.Intersection)
          );
          res = { text: texts.join(" & "), prec: Prec.Intersection };
        }
        break;
      }

      case "dependent": {
        const base = renderInline(node.base, false).text;
        const param = JSON.stringify(node.param);
        const fallback = renderInline(node.fallback, false).text;
        let family: string;
        if (node.familyKind === "projection") {
          family = `Projection<${base}, ${param}>`;
        } else if (node.familyKind === "selection") {
          family = `Selection<${base}, ${param}>`;
        } else {
          const rels = (node.relations ?? []).map((r) =>
            `${propertyKey(r.name)}: ${renderInline(r.type, false).text};`
          );
          family = `Expansion<${base}, ${param}, { ${rels.join(" ")} }>`;
        }
        res = {
          text: `Dependent<${family}, ${fallback}>`,
          prec: Prec.Atom,
        };
        break;
      }
    }

    if (!expandSelf) inlineCache.set(cid, res);
    return res;
  };

  if (!Number.isFinite(maxWidth)) {
    return renderInline(id, expandRoot).text;
  }

  /**
   * Render a node with line-width awareness. `allowLeadingBreak` is true only
   * when the node is the RHS of `export type X =` or `prop:`, where a broken
   * union/intersection looks cleanest starting with `\n  | ...`.
   */
  const renderPretty = (
    rawId: TypeId,
    curIndent: string,
    colOffset: number,
    expandSelf: boolean,
    allowLeadingBreak: boolean,
  ): Rendered => {
    const cid = plan.canonical[rawId]!;
    if (!expandSelf) {
      const name = plan.names.get(cid);
      if (name !== undefined) return { text: name, prec: Prec.Atom };
    }

    const single = renderInline(cid, expandSelf);
    if (curIndent.length + colOffset + single.text.length <= maxWidth) {
      return single;
    }

    const node = graph.nodes[cid]!;
    const childIndent = curIndent + "  ";

    switch (node.kind) {
      case "object": {
        const propLines: string[] = [];
        for (const p of node.props) {
          if (p.doc !== undefined) {
            propLines.push(`${childIndent}${formatDocComment(p.doc)}`);
          }
          const opt = p.optional ? "?" : "";
          const keyText = p.numericKey ? p.key : propertyKey(p.key);
          const keyPrefix = `${keyText}${opt}:`;
          const val = renderPretty(
            p.type,
            childIndent,
            keyPrefix.length + 1,
            false,
            true,
          );
          propLines.push(
            `${childIndent}${attachRhs(keyPrefix, val.text)};`,
          );
        }
        let indexed: string | undefined;
        if (node.catchall !== undefined) {
          const val = renderPretty(
            node.catchall,
            childIndent,
            16,
            false,
            false,
          );
          if (node.catchallOpen) {
            propLines.push(`${childIndent}[key: string]: ${val.text};`);
          } else {
            indexed = `{ [key: string]: ${val.text}; }`;
          }
        }
        const own = propLines.length === 0
          ? "{}"
          : `{\n${propLines.join("\n")}\n${curIndent}}`;
        return indexed === undefined
          ? { text: own, prec: Prec.Atom }
          : { text: `${own} & ${indexed}`, prec: Prec.Intersection };
      }

      case "union": {
        const members = flatUnionMembers(node.members, graph, plan);
        if (members.length <= 1) {
          return renderPretty(
            members[0]!,
            curIndent,
            colOffset,
            false,
            allowLeadingBreak,
          );
        }

        // Special case: a single large compound type plus `| null` / `| undefined`
        // (e.g. `{ ... } | null | undefined`) reads much better with the object
        // broken inline and `| null | undefined` attached to its closing brace.
        const nullishSuffix: string[] = [];
        const nonNullish: TypeId[] = [];
        for (const m of members) {
          const mn = graph.nodes[m]!;
          if (
            mn.kind === "primitive" &&
            (mn.name === "null" || mn.name === "undefined")
          ) {
            nullishSuffix.push(mn.name);
          } else {
            nonNullish.push(m);
          }
        }
        if (nonNullish.length === 1 && nullishSuffix.length > 0) {
          const main = renderPretty(
            nonNullish[0]!,
            curIndent,
            colOffset,
            false,
            false,
          );
          const mainText = main.prec < Prec.Union
            ? `(${main.text})`
            : main.text;
          return {
            text: `${mainText} | ${nullishSuffix.join(" | ")}`,
            prec: Prec.Union,
          };
        }

        const branchIndent = allowLeadingBreak ? childIndent : curIndent;
        const renderedBranches: string[] = [];
        const seen = new Set<string>();
        for (const m of members) {
          const r = renderPretty(m, branchIndent, 2, false, false);
          const t = r.prec < Prec.Union ? `(${r.text})` : r.text;
          if (!seen.has(t)) {
            seen.add(t);
            renderedBranches.push(t);
          }
        }

        if (allowLeadingBreak) {
          return {
            text: `\n${
              renderedBranches.map((b) => `${childIndent}| ${b}`).join("\n")
            }`,
            prec: Prec.Union,
            leadingBreak: true,
          };
        }
        return {
          text: renderedBranches.join(`\n${curIndent}| `),
          prec: Prec.Union,
        };
      }

      case "intersection": {
        const members = flatIntersectionMembers(node.members, graph, plan);
        if (members.length <= 1) {
          return renderPretty(
            members[0]!,
            curIndent,
            colOffset,
            false,
            allowLeadingBreak,
          );
        }
        const branchIndent = allowLeadingBreak ? childIndent : curIndent;
        const renderedBranches = members.map((m) => {
          const r = renderPretty(m, branchIndent, 2, false, false);
          return r.prec < Prec.Intersection ? `(${r.text})` : r.text;
        });
        if (allowLeadingBreak) {
          return {
            text: `\n${
              renderedBranches.map((b) => `${childIndent}& ${b}`).join("\n")
            }`,
            prec: Prec.Intersection,
            leadingBreak: true,
          };
        }
        return {
          text: renderedBranches.join(`\n${curIndent}& `),
          prec: Prec.Intersection,
        };
      }

      case "array": {
        const elem = renderPretty(
          node.element,
          curIndent,
          colOffset,
          false,
          false,
        );
        if (elem.prec < Prec.Atom) {
          if (elem.text.includes("\n")) {
            const inner = renderPretty(
              node.element,
              childIndent,
              2,
              false,
              false,
            );
            const innerLines = inner.text.startsWith("| ") ||
                inner.text.startsWith("& ")
              ? `${childIndent}${inner.text}`
              : `${childIndent}${inner.text}`;
            return {
              text: `(\n${innerLines}\n${curIndent})[]`,
              prec: Prec.Atom,
            };
          }
          return { text: `(${elem.text})[]`, prec: Prec.Atom };
        }
        return { text: `${elem.text}[]`, prec: Prec.Atom };
      }

      case "tuple": {
        const itemLines = node.items.map((it) => {
          const r = renderPretty(it.type, childIndent, 0, false, false);
          const text = it.optional
            ? `${r.prec < Prec.Atom ? `(${r.text})` : r.text}?`
            : r.text;
          return `${childIndent}${text},`;
        });
        if (node.rest !== undefined) {
          const r = renderPretty(node.rest, childIndent, 3, false, false);
          const text = r.prec < Prec.Atom ? `(${r.text})` : r.text;
          itemLines.push(`${childIndent}...${text}[],`);
        }
        return {
          text: `[\n${itemLines.join("\n")}\n${curIndent}]`,
          prec: Prec.Atom,
        };
      }

      case "dependent": {
        const base =
          renderPretty(node.base, childIndent, 12, false, false).text;
        const param = JSON.stringify(node.param);
        const fallback = renderPretty(
          node.fallback,
          childIndent,
          0,
          false,
          false,
        ).text;
        let family: string;
        if (node.familyKind === "projection") {
          family = `Projection<${base}, ${param}>`;
        } else if (node.familyKind === "selection") {
          family = `Selection<${base}, ${param}>`;
        } else {
          const relIndent = childIndent + "  ";
          const rels = (node.relations ?? []).map((r) => {
            const kp = `${propertyKey(r.name)}:`;
            const v = renderPretty(
              r.type,
              relIndent,
              kp.length + 1,
              false,
              true,
            );
            return `${relIndent}${attachRhs(kp, v.text)};`;
          });
          family = rels.length === 0
            ? `Expansion<${base}, ${param}, {}>`
            : `Expansion<${base}, ${param}, {\n${
              rels.join("\n")
            }\n${childIndent}}>`;
        }
        return {
          text:
            `Dependent<\n${childIndent}${family},\n${childIndent}${fallback}\n${curIndent}>`,
          prec: Prec.Atom,
        };
      }

      case "record": {
        const key = renderInline(node.key, false).text;
        const val = renderPretty(
          node.value,
          curIndent,
          colOffset + key.length + (node.partial ? 18 : 9),
          false,
          false,
        ).text;
        const base = plan.indexSigRecords.has(cid)
          ? `{ [key: string]: ${val}; }`
          : `Record<${key}, ${val}>`;
        return {
          text: node.partial ? `Partial<${base}>` : base,
          prec: Prec.Atom,
        };
      }

      case "map": {
        const key = renderInline(node.key, false).text;
        const val = renderPretty(
          node.value,
          curIndent,
          colOffset + key.length + 6,
          false,
          false,
        ).text;
        return { text: `Map<${key}, ${val}>`, prec: Prec.Atom };
      }

      case "set": {
        const val = renderPretty(
          node.value,
          curIndent,
          colOffset + 4,
          false,
          false,
        ).text;
        return { text: `Set<${val}>`, prec: Prec.Atom };
      }

      case "promise": {
        const inner = renderPretty(
          node.inner,
          curIndent,
          colOffset + 8,
          false,
          false,
        ).text;
        return { text: `Promise<${inner}>`, prec: Prec.Atom };
      }

      case "readonly": {
        const inner = renderPretty(
          node.inner,
          curIndent,
          colOffset + 9,
          false,
          false,
        );
        switch (node.style) {
          case "array":
            return { text: `readonly ${inner.text}`, prec: Prec.Union };
          case "map":
            return {
              text: inner.text.replace(/^Map</, "ReadonlyMap<"),
              prec: Prec.Atom,
            };
          case "set":
            return {
              text: inner.text.replace(/^Set</, "ReadonlySet<"),
              prec: Prec.Atom,
            };
          case "object":
            return { text: `Readonly<${inner.text}>`, prec: Prec.Atom };
          default:
            return single;
        }
      }

      default:
        return single;
    }
  };

  return renderPretty(id, indent, linePrefixLength, expandRoot, true).text;
}
