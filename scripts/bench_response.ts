/**
 * Benchmark end-to-end HTTP response and SSE frame validation + serialization
 * (including UTF-8 wire encoding) across four realistic payload shapes:
 *
 *   1. Non-recursive flat list (~2.5 MB)
 *   2. Recursive rich document tree with tagged union + trailing preprocess (~2 MB)
 *   3. Recursive slim list with empty recursive arrays (~2.5 MB)
 *   4. Partially-dependent response (`projection()` on items, non-dependent meta)
 *
 * Compares stock `schema.safeParse` + `JSON.stringify` against
 * `typed-endpoints`'s compiled handler pipeline (`createApiHandlers`) and bare
 * `JSON.stringify` (theoretical validation-free floor). Prints numbers; asserts
 * nothing.
 */

import { z } from "zod";
import {
  createApiHandlers,
  endpoint,
  sseEndpoint,
} from "../src/integrations/fetch.ts";
import { projection } from "../src/core/dependent.ts";
import { compileSchema } from "../src/core/compile.ts";

// ---------------------------------------------------------------------------
// Realistic schemas
// ---------------------------------------------------------------------------

const SourceRefSchema = z.object({
  label: z.string().min(1),
  kind: z.enum(["file", "url", "spec", "commit"]).default("file"),
  locator: z.string().default(""),
  detail: z.string().default(""),
});

const LogEntrySchema = z.object({
  id: z.string().min(1),
  itemId: z.string().min(1),
  sessionId: z.string().nullable(),
  actor: z.enum(["agent", "human", "harness"]),
  kind: z.enum(["finding", "dead_end", "handoff", "resolution"]),
  body: z.string(),
  sources: z.array(SourceRefSchema),
  createdAt: z.string(),
});

interface DocBlock {
  id: string;
  type: "heading" | "prose" | "code" | "toggle";
  text: string;
  citations: string[];
  children?: DocBlock[];
  collapsed?: boolean;
}

const BaseBlock = {
  id: z.string().min(1),
  citations: z.array(z.string()).default([]),
};

const HeadingBlockSchema = z.object({
  ...BaseBlock,
  type: z.literal("heading"),
  text: z.string().default(""),
});
const ProseBlockSchema = z.object({
  ...BaseBlock,
  type: z.literal("prose"),
  text: z.string().default(""),
});
const CodeBlockSchema = z.object({
  ...BaseBlock,
  type: z.literal("code"),
  text: z.string().default(""),
});
const RawToggleSchema: z.ZodType<DocBlock> = z.object({
  ...BaseBlock,
  type: z.literal("toggle"),
  text: z.string().default(""),
  collapsed: z.boolean().default(false),
  children: z.array(z.lazy(() => DocBlockSchema)).default([]),
});
const ToggleBlockSchema: z.ZodType<DocBlock> = z.preprocess(
  (raw) => raw,
  RawToggleSchema,
);
const DocBlockSchema: z.ZodType<DocBlock> = z.union([
  HeadingBlockSchema,
  ProseBlockSchema,
  CodeBlockSchema,
  ToggleBlockSchema,
]);

const WorkItemSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  key: z.string().min(1),
  title: z.string().min(1).max(240),
  description: z.string(),
  status: z.enum(["draft", "ready", "in_progress", "done", "dropped"]),
  priority: z.enum(["high", "normal", "low"]).optional(),
  origin: z.string().max(120).optional(),
  isReady: z.boolean(),
  slim: z.boolean().optional(),
  blocks: z.array(DocBlockSchema).default([]),
  logs: z.array(LogEntrySchema),
  sources: z.array(SourceRefSchema),
  tags: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// ---------------------------------------------------------------------------
// Fixture builders (monomorphic object literals, like SQL row hydrators)
// ---------------------------------------------------------------------------

function makeLog(i: number) {
  return {
    id: `log_${i}`,
    itemId: `wrk_${i % 400}`,
    sessionId: i % 2 === 0 ? `sess_${i % 50}` : null,
    actor: (["agent", "human", "harness"] as const)[i % 3]!,
    kind: (["finding", "dead_end", "handoff", "resolution"] as const)[i % 4]!,
    body:
      `Completed step ${i} of read-model hydration profiling across tables.`,
    sources: i % 4 === 0
      ? [{
        label: "handlers.ts",
        kind: "file" as const,
        locator: "src/core/handlers.ts:1112",
        detail: "response path",
      }]
      : [],
    createdAt: "2026-12-29T10:00:00.000Z",
  };
}

function makeRichItem(i: number) {
  return {
    id: `wrk_${i}`,
    projectId: "proj_main",
    key: `WRK-${100 + i}`,
    title: `Optimize validation and serialization pipeline #${i}`,
    description: `Full specification for work item ${i}.`,
    status: (["draft", "ready", "in_progress", "done"] as const)[i % 4]!,
    priority: (["high", "normal", "low"] as const)[i % 3]!,
    origin: "perf",
    isReady: i % 4 === 1,
    slim: false,
    blocks: [
      { id: `b_${i}_1`, type: "heading", text: `Heading ${i}`, citations: [] },
      {
        id: `b_${i}_2`,
        type: "prose",
        text: `Detailed measurements for item ${i} on ARM64.`,
        citations: ["src/core/compile.ts"],
      },
      {
        id: `b_${i}_3`,
        type: "toggle",
        text: "Nested details",
        collapsed: true,
        citations: [],
        children: [
          {
            id: `b_${i}_3_1`,
            type: "code",
            text: "export const fast = (x: number) => x + 1;",
            citations: [],
          },
        ],
      },
    ],
    logs: [makeLog(i * 2), makeLog(i * 2 + 1)],
    sources: [],
    tags: ["perf", "zod"],
    createdAt: "2026-12-20T08:00:00.000Z",
    updatedAt: "2026-12-29T10:00:00.000Z",
  };
}

function makeSlimItem(i: number) {
  return {
    id: `wrk_${i}`,
    projectId: "proj_main",
    key: `WRK-${100 + i}`,
    title: `Optimize validation and serialization pipeline #${i}`,
    description: "",
    status: (["draft", "ready", "in_progress"] as const)[i % 3]!,
    priority: (["high", "normal", "low"] as const)[i % 3]!,
    origin: "perf",
    isReady: i % 3 === 1,
    slim: true,
    blocks: [],
    logs: [],
    sources: [],
    tags: ["perf", "zod"],
    createdAt: "2026-12-20T08:00:00.000Z",
    updatedAt: "2026-12-29T10:00:00.000Z",
  };
}

// ---------------------------------------------------------------------------
// Harness (median over warmed runs, full UTF-8 wire bytes)
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

async function benchAsync(
  fn: () => Promise<Uint8Array> | Uint8Array,
  warmup = 8,
  iters = 30,
): Promise<number> {
  for (let i = 0; i < warmup; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

async function runCase(
  title: string,
  schema: z.ZodType,
  payload: unknown,
  query = "",
): Promise<void> {
  const bytes = encoder.encode(JSON.stringify(schema.parse(payload))).length;
  console.log(`\n=== ${title} (${(bytes / 1024).toFixed(1)} KB) ===`);

  const compiled = compileSchema(schema);
  const { GET } = createApiHandlers({
    GET: endpoint({
      query: z.object({ fields: z.array(z.string()).optional() }),
      response: schema,
      handler: () => payload,
    }),
  });
  const url = `http://bench.local/data${query}`;

  const stockMs = await benchAsync(() => {
    const r = schema.safeParse(payload);
    if (!r.success) throw r.error;
    return encoder.encode(JSON.stringify(r.data));
  });
  const compiledMs = await benchAsync(() => {
    const r = compiled(payload);
    if (!r.success) throw r.error;
    return encoder.encode(JSON.stringify(r.data));
  });
  const handlerMs = await benchAsync(async () => {
    const res = await GET(new Request(url));
    return new Uint8Array(await res.arrayBuffer());
  });
  const floorMs = await benchAsync(() =>
    encoder.encode(JSON.stringify(payload))
  );

  const fmt = (ms: number) => `${ms.toFixed(2).padStart(6)} ms`;
  console.log(`  stock safeParse + stringify+utf8 : ${fmt(stockMs)}  (1.00x)`);
  console.log(
    `  compileSchema + stringify+utf8   : ${fmt(compiledMs)}  (${
      (stockMs / compiledMs).toFixed(2)
    }x)`,
  );
  console.log(
    `  full GET handler -> Response buf : ${fmt(handlerMs)}  (${
      (stockMs / handlerMs).toFixed(2)
    }x)`,
  );
  console.log(
    `  floor (JSON.stringify + utf8)    : ${fmt(floorMs)}  (${
      (stockMs / floorMs).toFixed(2)
    }x)`,
  );
}

await runCase(
  "Non-recursive flat list (10,000 logs)",
  z.object({ logs: z.array(LogEntrySchema) }),
  { logs: Array.from({ length: 10_000 }, (_, i) => makeLog(i)) },
);

await runCase(
  "Recursive rich tree (1,500 items + blocks/toggles)",
  z.object({ items: z.array(WorkItemSchema) }),
  { items: Array.from({ length: 1_500 }, (_, i) => makeRichItem(i)) },
);

await runCase(
  "Recursive slim list (5,000 items, blocks=[])",
  z.object({ items: z.array(WorkItemSchema) }),
  { items: Array.from({ length: 5_000 }, (_, i) => makeSlimItem(i)) },
);

const SlimRow = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  status: z.string(),
});
await runCase(
  "Partially-dependent response (projection on 5,000 rows + plain meta)",
  z.object({
    meta: z.object({ logs: z.array(LogEntrySchema) }),
    items: z.array(projection(SlimRow, "fields")),
  }),
  {
    meta: { logs: Array.from({ length: 2_000 }, (_, i) => makeLog(i)) },
    items: Array.from({ length: 5_000 }, (_, i) => ({
      id: `id_${i}`,
      key: `WRK-${i}`,
      title: `Item ${i}`,
      status: "ready",
    })),
  },
  "?fields=id&fields=key",
);

// SSE frame throughput (500 recursive WorkItem frames)
{
  const frames = Array.from({ length: 500 }, (_, i) => makeRichItem(i));
  const SsePayload = z.object({ workItem: WorkItemSchema });
  const { GET: sseGet } = createApiHandlers({
    GET: sseEndpoint({
      events: { work_updated: SsePayload },
      async *handler() {
        for (const workItem of frames) {
          yield { event: "work_updated", data: { workItem } };
        }
      },
    }),
  });
  const sseBytes = encoder.encode(
    frames.map((w) =>
      `event: work_updated\ndata: ${JSON.stringify({ workItem: w })}\n\n`
    ).join(""),
  ).length;
  console.log(
    `\n=== SSE stream: 500 recursive work_updated frames (${
      (sseBytes / 1024).toFixed(1)
    } KB) ===`,
  );
  const stockSseMs = await benchAsync(() => {
    let total = 0;
    for (const workItem of frames) {
      const r = SsePayload.safeParse({ workItem });
      if (!r.success) throw r.error;
      total += encoder.encode(
        `event: work_updated\ndata: ${JSON.stringify(r.data)}\n\n`,
      ).length;
    }
    return new Uint8Array(total > 0 ? 1 : 0);
  });
  const sseHandlerMs = await benchAsync(async () => {
    const res = await sseGet(new Request("http://bench.local/stream"));
    return new Uint8Array(await res.arrayBuffer());
  });
  const fmt = (ms: number) => `${ms.toFixed(2).padStart(6)} ms`;
  console.log(
    `  stock safeParse + frame encode   : ${fmt(stockSseMs)}  (1.00x)`,
  );
  console.log(
    `  full SSE handler -> stream buf   : ${fmt(sseHandlerMs)}  (${
      (stockSseMs / sseHandlerMs).toFixed(2)
    }x)`,
  );
}
