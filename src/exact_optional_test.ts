/**
 * The package under `exactOptionalPropertyTypes`.
 *
 * With that option an optional property does not accept `undefined`
 * unless its type says so, and a caller that forwards a value it may not
 * have (`summary: options.summary`) gets TS2375. deno.json turns the
 * option on, so every check of this repository runs with it; a project
 * without it is not affected by an `| undefined` it does not need.
 *
 * - Every optional property of the published sources accepts
 *   `undefined`: a scan of the source text, below.
 * - What a caller writes typechecks: the patterns at the end, which
 *   failed before.
 */

import { assertEquals } from "@std/assert";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { fail } from "./core/handlers.ts";
import {
  createApiHandlers,
  endpoint,
  sseEndpoint,
} from "./integrations/fresh.ts";
import { cursor } from "./pagination/index.ts";
import type { ApiMethodDef } from "./core/types.ts";

const SRC = new URL(".", import.meta.url).pathname.replace(/\/$/, "");

/**
 * The optional property declarations of a source whose type does not end
 * in `| undefined` (or is `unknown` or `any`), as `line: text`. A
 * declaration is a line that starts with a name and `?:`, up to the `;`
 * where the brackets it opened are closed. A parameter ends with `,` or
 * `)`, and a mapped type (`[K in T]?:`) declares no property: neither is
 * one.
 */
export function optionalWithoutUndefined(text: string): string[] {
  const found: string[] = [];
  const lines = text.split("\n");
  const start = /^\s*(?:readonly\s+)?(?:[\w$]+|"[^"]*"|\[[^\]]*\])\?:\s/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!start.test(line) || / in /.test(line.split("?:")[0] ?? "")) continue;
    let declaration = "";
    let depth = 0;
    for (let j = i; j < lines.length; j++) {
      const cur = lines[j]!;
      declaration += " " + cur.trim();
      for (const char of cur.replaceAll("=>", "")) {
        if ("([{<".includes(char)) depth++;
        else if (")]}>".includes(char)) depth--;
      }
      if (depth <= 0 && /[;,)]\s*$/.test(cur)) break;
    }
    if (!declaration.endsWith(";")) continue;
    const type = declaration.slice(declaration.indexOf("?:") + 2, -1).trim();
    const accepts = /\| undefined$/.test(type) && !isFunctionType(type) ||
      type === "unknown" || type === "any";
    if (!accepts) found.push(`${i + 1}: ${line.trim()}`);
  }
  return found;
}

/** Whether a type text is a function type: an `=>` outside brackets. */
function isFunctionType(type: string): boolean {
  let depth = 0;
  for (let i = 0; i < type.length; i++) {
    const ch = type[i]!;
    if (type.startsWith("=>", i)) {
      if (depth === 0) return true;
      i++;
    } else if ("([{<".includes(ch)) depth++;
    else if (")]}>".includes(ch)) depth--;
  }
  return false;
}

Deno.test("the scan finds an optional property that does not accept undefined", () => {
  const source = [
    "interface A {",
    "  readonly a?: string;",
    "  readonly b?: string | undefined;",
    "  c?: (value: number) => void;",
    "  d?: ((value: number) => void) | undefined;",
    "  h?: () => string | undefined;",
    "  readonly e?: {",
    "    readonly f?: number | undefined;",
    "  } | undefined;",
    "  g?: unknown;",
    "}",
    "type M = { [K in keyof T]?: T[K] };",
    "  readonly [K in keyof T]?: T[K];",
    "function f(",
    "  options?: Options,",
    ") {}",
  ].join("\n");
  assertEquals(optionalWithoutUndefined(source), [
    "2: readonly a?: string;",
    "4: c?: (value: number) => void;",
    // A function that may return undefined is not itself optional.
    "6: h?: () => string | undefined;",
  ]);
});

async function publishedSources(): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "fixtures" || entry.name === "__snapshots__") {
          continue;
        }
        await walk(join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        if (
          entry.name.endsWith("_test.ts") ||
          entry.name.endsWith(".test.ts")
        ) {
          continue;
        }
        out.push(join(dir, entry.name));
      }
    }
  };
  await walk(SRC);
  return out.sort();
}

Deno.test("every optional property of the published sources accepts undefined", async () => {
  const offenders: string[] = [];
  for (const path of await publishedSources()) {
    for (
      const found of optionalWithoutUndefined(await Deno.readTextFile(path))
    ) {
      offenders.push(`${path.slice(SRC.length + 1)}:${found}`);
    }
  }
  assertEquals(offenders, []);
});

// =============================================================================
// What a caller writes
// =============================================================================

interface Options {
  readonly summary?: string;
  readonly public?: boolean;
  readonly tags?: readonly string[];
  readonly keepAlive?: number;
}

// Metadata forwarded from options the caller may not have been given.
export function described(options: Options) {
  return endpoint({
    summary: options.summary,
    public: options.public,
    tags: options.tags,
    handler: () => new Response(null),
  });
}

// A schema that may be absent, with the type arguments given.
export function withQuery<TQuery extends z.ZodType>(query: TQuery | undefined) {
  return endpoint<unknown, undefined, TQuery>({
    query,
    handler: () => new Response(null),
  });
}

// An event stream whose keep-alive is configured elsewhere.
export function stream(options: Options) {
  return sseEndpoint({
    events: { tick: z.object({ n: z.number() }) },
    keepAlive: options.keepAlive,
    async *handler(_ctx, { lastEventId }) {
      // An id the client may not have sent.
      yield { event: "tick", data: { n: 1 }, id: lastEventId };
    },
  });
}

// A definition built apart from the endpoint.
const parts: ApiMethodDef<undefined, z.ZodType | undefined> = {
  query: undefined,
  responses: undefined,
  summary: undefined,
};
void parts;

// A page whose cursor is there only when there is a next page.
const notes = cursor.paginated({ item: z.object({ id: z.string() }) });
export const handler = createApiHandlers({
  GET: endpoint({
    ...notes,
    responses: { 404: z.object({ error: z.string() }) },
    handler: (_ctx, { query }) => {
      if (query.limit === 0) return fail(404, { error: "none" });
      const next: string | undefined = query.cursor;
      return notes.page({ items: [], cursor: next });
    },
  }),
});
