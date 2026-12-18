/**
 * Tests for the `ir.ts` → `plan.ts` → `format.ts` pipeline: structural
 * deduplication, input/output merging and splitting, nullish-wrapper union
 * preservation, natural cycle breaking, order-independent naming, multi-line
 * formatting, and runtime route error-list hoisting.
 */

import {
  assertEquals,
  assertNotMatch,
  assertStringIncludes,
} from "@std/assert";
import { z } from "zod";
import { TsTypeGraphBuilder } from "./ir.ts";
import { planTypes, type RootEntry } from "./plan.ts";
import { attachRhs, formatType } from "./format.ts";
import { generateTypes } from "./generate.ts";

/** Helper: plan and render a set of named roots from a builder. */
function renderPlanned(
  builder: TsTypeGraphBuilder,
  roots: readonly RootEntry[],
  options?: { readonly forbid?: Iterable<string> | undefined },
): { readonly text: string; readonly names: readonly string[] } {
  const graph = builder.build();
  const plan = planTypes(graph, roots, options);
  const lines: string[] = [];
  for (const { id, name } of plan.declarations) {
    const prefix = `export type ${name} =`;
    const body = formatType(graph, plan, id, {
      indent: "",
      linePrefixLength: prefix.length + 1,
      expandRoot: true,
    });
    lines.push(`${attachRhs(prefix, body)};`);
  }
  for (const r of roots) {
    const prefix = `// root ${r.hint}:`;
    const body = formatType(graph, plan, r.id, {
      indent: "",
      linePrefixLength: prefix.length + 1,
    });
    lines.push(`${attachRhs(prefix, body)}`);
  }
  return {
    text: lines.join("\n"),
    names: plan.declarations.map((d) => d.name),
  };
}

/** Type-check generated TypeScript in a temporary file next to this test. */
async function assertCompiles(source: string): Promise<void> {
  const dir = new URL(".", import.meta.url).pathname;
  const tmpFile = await Deno.makeTempFile({ dir, suffix: "_generated.ts" });
  try {
    await Deno.writeTextFile(tmpFile, source);
    const { code, stdout, stderr } = await new Deno.Command("deno", {
      args: ["check", tmpFile],
      env: { NO_COLOR: "1" },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const output = new TextDecoder().decode(stdout) +
      new TextDecoder().decode(stderr);
    assertEquals(code, 0, `Generated code does not compile:\n${output}`);
  } finally {
    await Deno.remove(tmpFile);
  }
}

Deno.test("planTypes: deduplicates shared types through optional, nullable, and array wrappers", () => {
  const StageSchema = z.enum([
    "draft",
    "proposal",
    "needs_call",
    "decided",
    "parked",
    "dropped",
  ]);
  const SourceRefSchema = z.object({
    label: z.string(),
    kind: z.enum(["file", "url", "spec", "commit"]),
    locator: z.string(),
    detail: z.string(),
  });
  const ProvenanceSchema = z.object({
    actorKind: z.enum(["human", "agent"]),
    actorId: z.string(),
    sourceRef: SourceRefSchema.nullable().optional(),
    verifiedAt: z.string().nullable().optional(),
  });

  const builder = new TsTypeGraphBuilder();
  const a = builder.lower(
    z.object({
      stage: StageSchema,
      provenance: ProvenanceSchema.optional(),
      sources: z.array(SourceRefSchema),
    }),
  );
  const b = builder.lower(
    z.object({
      stage: StageSchema.optional(),
      provenance: ProvenanceSchema.nullable().optional(),
    }),
  );
  const c = builder.lower(
    z.object({
      stage: StageSchema.nullable().optional(),
    }),
  );

  const { text, names } = renderPlanned(builder, [
    { id: a, hint: "DocA" },
    { id: b, hint: "DocB" },
    { id: c, hint: "DocC" },
  ]);

  assertEquals(names, ["Provenance", "Source", "Stage"]);
  assertStringIncludes(text, "stage?: Stage | undefined;");
  assertStringIncludes(text, "stage?: Stage | null | undefined;");
  assertStringIncludes(text, "provenance?: Provenance | undefined;");
  assertStringIncludes(text, "provenance?: Provenance | null | undefined;");
  assertStringIncludes(text, "sources: Source[];");
});

Deno.test("planTypes: merges identical input/output sides and splits only when they differ", () => {
  const SameBothSides = z.object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
  });
  const WithDefault = z.object({
    actorKind: z.enum(["human", "agent"]).default("human"),
    actorId: z.string().default("sam"),
    verifiedAt: z.string().nullable().optional(),
  });

  const builder = new TsTypeGraphBuilder();
  const outSame = builder.lower(
    z.object({ item: SameBothSides }),
    { io: "output", wire: "json" },
  );
  const inSame = builder.lower(
    z.object({ item: SameBothSides }),
    { io: "input", wire: "json" },
  );
  const outDef1 = builder.lower(
    z.object({ provenance: WithDefault }),
    { io: "output", wire: "json" },
  );
  const outDef2 = builder.lower(
    z.object({ provenance: WithDefault, extra: z.number() }),
    { io: "output", wire: "json" },
  );
  const inDef1 = builder.lower(
    z.object({ provenance: WithDefault }),
    { io: "input", wire: "json" },
  );
  const inDef2 = builder.lower(
    z.object({ provenance: WithDefault, extra: z.number() }),
    { io: "input", wire: "json" },
  );

  const { text, names } = renderPlanned(builder, [
    { id: outSame, hint: "OutSame" },
    { id: inSame, hint: "InSame" },
    { id: outDef1, hint: "OutDef1" },
    { id: outDef2, hint: "OutDef2" },
    { id: inDef1, hint: "InDef1" },
    { id: inDef2, hint: "InDef2" },
  ]);

  // SameBothSides collapses to one alias; WithDefault splits into Provenance + ProvenanceInput.
  assertEquals(names.includes("Provenance"), true);
  assertEquals(names.includes("ProvenanceInput"), true);
  assertEquals(names.some((n) => n === "ItemInput"), false);
  assertStringIncludes(text, "export type Provenance = {");
  assertStringIncludes(text, "export type ProvenanceInput = {");
});

Deno.test("planTypes: breaks mutual recursion at the natural domain union without Recursive2", () => {
  interface ToggleBlock {
    type: "toggle";
    text: string;
    children: Block[];
  }
  type Block =
    | { type: "heading"; level: 2 | 3; text: string }
    | { type: "prose"; text: string }
    | ToggleBlock;

  const Heading = z.object({
    type: z.literal("heading"),
    level: z.union([z.literal(2), z.literal(3)]),
    text: z.string(),
  });
  const Prose = z.object({ type: z.literal("prose"), text: z.string() });
  const Toggle: z.ZodType<ToggleBlock> = z.object({
    type: z.literal("toggle"),
    text: z.string(),
    children: z.lazy(() => z.array(BlockSchema)),
  });
  const BlockSchema: z.ZodType<Block> = z.union([Heading, Prose, Toggle]);

  const builder = new TsTypeGraphBuilder();
  const docA = builder.lower(z.object({ blocks: z.array(BlockSchema) }));
  const docB = builder.lower(z.object({ blocks: z.array(BlockSchema) }));

  const { text, names } = renderPlanned(builder, [
    { id: docA, hint: "DocA" },
    { id: docB, hint: "DocB" },
  ]);

  assertEquals(names, ["Block"]);
  assertStringIncludes(text, "children: Block[];");
  assertNotMatch(text, /\bRecursive\b/);
});

Deno.test("planTypes: preserves distinct .meta({ id }) names and avoids forbidden TS built-ins", () => {
  const UserId = z.string().meta({ id: "UserId" });
  const OrgId = z.string().meta({ id: "OrgId" });
  const BuiltinClash = z.object({ x: z.string(), y: z.number() }).meta({
    id: "Request",
  });

  const builder = new TsTypeGraphBuilder();
  const root = builder.lower(
    z.object({
      userId: UserId,
      orgId: OrgId,
      plainName: z.string(),
      payload: BuiltinClash,
    }),
  );

  const { text, names } = renderPlanned(builder, [{ id: root, hint: "Root" }]);
  assertEquals(names, ["OrgId", "Request2", "UserId"]);
  assertStringIncludes(text, "export type UserId = string;");
  assertStringIncludes(text, "export type OrgId = string;");
  assertStringIncludes(text, "export type Request2 =");
  assertStringIncludes(text, "plainName: string;");
});

Deno.test("planTypes: naming and declaration order are independent of route order", () => {
  const makeGraph = (reverse: boolean) => {
    const WorkItem = z.object({
      id: z.string(),
      title: z.string(),
      status: z.enum(["draft", "ready", "in_progress", "done", "dropped"]),
      summary: z.string(),
    });
    const Decision = z.object({
      id: z.string(),
      key: z.string(),
      status: z.enum(["draft", "proposal", "decided", "parked", "dropped"]),
      rationale: z.string(),
    });
    const routes = [
      { schema: z.object({ workItem: WorkItem }), hint: "Work" },
      { schema: z.object({ workItems: z.array(WorkItem) }), hint: "Work" },
      { schema: z.object({ decision: Decision }), hint: "Decision" },
      { schema: z.object({ decisions: z.array(Decision) }), hint: "Decision" },
    ];
    if (reverse) routes.reverse();

    const builder = new TsTypeGraphBuilder();
    const roots = routes.map((r) => ({
      id: builder.lower(r.schema),
      hint: r.hint,
    }));
    const graph = builder.build();
    const plan = planTypes(graph, roots);
    return plan.declarations.map(({ id, name }) =>
      `${name} = ${formatType(graph, plan, id, { expandRoot: true })}`
    );
  };

  assertEquals(makeGraph(false), makeGraph(true));
});

Deno.test("generateTypes: deduplicates shared schemas, ApiErrors, and routes error arrays in both formats", async () => {
  const dir = await Deno.makeTempDir({
    dir: new URL("./fixtures", import.meta.url).pathname,
  });
  const apiDir = `${dir}/routes/api`;
  try {
    await Deno.mkdir(`${apiDir}/items`, { recursive: true });
    await Deno.writeTextFile(
      `${apiDir}/_shared.ts`,
      `
import { z } from "zod";
export const ItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(["draft", "ready", "in_progress", "done", "dropped"]),
  tags: z.array(z.string()),
  createdAt: z.string(),
});
export const CommonErrors = {
  400: z.object({ error: z.string() }),
  401: z.object({ error: z.string() }),
  403: z.object({ error: z.string() }),
  404: z.object({ error: z.string() }),
  500: z.object({ error: z.string() }),
};
`,
    );
    await Deno.writeTextFile(
      `${apiDir}/items.ts`,
      `
import { z } from "zod";
import { createApiHandlers, endpoint } from "../../../../../integrations/fresh.ts";
import { CommonErrors, ItemSchema } from "./_shared.ts";

export const handler = createApiHandlers({
  GET: endpoint({
    response: z.object({ items: z.array(ItemSchema) }),
    responses: CommonErrors,
    handler: () => ({ items: [] }),
  }),
  POST: endpoint({
    body: z.object({ title: z.string() }),
    response: z.object({ item: ItemSchema }),
    responses: CommonErrors,
    handler: () => ({ item: { id: "1", title: "a", status: "draft", tags: [], createdAt: "" } }),
  }),
});
`,
    );
    await Deno.writeTextFile(
      `${apiDir}/items/[id].ts`,
      `
import { z } from "zod";
import { createApiHandlers, endpoint } from "../../../../../../integrations/fresh.ts";
import { CommonErrors, ItemSchema } from "../_shared.ts";

export const handler = createApiHandlers({
  GET: endpoint({
    params: z.object({ id: z.string() }),
    response: z.object({ item: ItemSchema }),
    responses: CommonErrors,
    handler: () => ({ item: { id: "1", title: "a", status: "draft", tags: [], createdAt: "" } }),
  }),
});
`,
    );

    const client = await generateTypes({
      routesDirs: [apiDir],
      format: "client",
    });
    assertStringIncludes(client, "export type Item = {");
    assertStringIncludes(client, "export type ApiErrors = {");
    assertStringIncludes(client, "errors: ApiErrors;");
    assertStringIncludes(
      client,
      "const _errors = [400, 401, 403, 404, 500] as const;",
    );
    assertStringIncludes(client, "errors: _errors");
    await assertCompiles(client);

    const types = await generateTypes({
      routesDirs: [apiDir],
      format: "types",
    });
    assertStringIncludes(types, "export type Item = {");
    assertStringIncludes(
      types,
      "export type ItemsGetResponse = { items: Item[]; };",
    );
    await assertCompiles(types);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
