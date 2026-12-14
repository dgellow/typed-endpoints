/**
 * Writes a routes directory shaped like a real API, for the code generation
 * benchmark (`scripts/bench-codegen`).
 *
 * Each resource has its own schemas: a body with nested objects, an array
 * of objects, a discriminated union and an enum; an entity that extends the
 * body; a partial patch; cursor pagination with extra query parameters.
 * Every sixth body refers to itself. Named schemas (`Money`, `Address`,
 * `UserRef`, `NotFound`) are shared between resources. A resource has a
 * collection (GET, POST), an item (GET, PUT, PATCH, DELETE) and one or two
 * sub-collections (GET, POST): 8 or 10 operations.
 *
 * The output depends on the number of resources alone: the values are drawn
 * from a fixed seed.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const WORDS = [
  "account",
  "invoice",
  "order",
  "customer",
  "shipment",
  "payment",
  "refund",
  "product",
  "variant",
  "warehouse",
  "ticket",
  "message",
  "channel",
  "project",
  "task",
  "sprint",
  "document",
  "folder",
  "policy",
  "role",
  "team",
  "member",
  "device",
  "session",
  "token",
  "webhook",
  "event",
  "report",
  "metric",
  "alert",
  "rule",
  "plan",
  "subscription",
  "coupon",
  "tax",
  "ledger",
  "entry",
  "contract",
  "vendor",
  "quote",
  "lead",
  "campaign",
  "audience",
  "template",
  "asset",
  "build",
  "release",
  "deploy",
  "cluster",
  "node",
];

const FIELDS = [
  "name",
  "title",
  "status",
  "createdAt",
  "updatedAt",
  "ownerId",
  "amount",
  "currency",
  "description",
  "externalId",
  "priority",
  "dueDate",
  "isActive",
  "retryCount",
  "displayName",
  "email",
  "phone",
  "countryCode",
  "postalCode",
  "notes",
  "labels",
  "score",
  "version",
  "parentId",
  "region",
  "timeZone",
  "startAt",
  "endAt",
  "quantity",
  "unitPrice",
  "sku",
  "url",
  "locale",
  "source",
  "kind_code",
  "created_by",
];

/** A seeded generator (mulberry32): an integer in [0, n). */
function random(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/**
 * Write `resources` resources into `<dir>/routes/api`, with the shared
 * schemas in `<dir>/shared.ts`.
 *
 * @returns The number of operations written.
 */
export async function writeBenchRoutes(
  dir: string,
  resources: number,
): Promise<number> {
  const rnd = random(12345);
  const src = (file: string) =>
    pathToFileURL(join(import.meta.dirname!, "..", "src", file)).href;
  const fetchModule = JSON.stringify(src("integrations/fetch.ts"));
  const paginationModule = JSON.stringify(src("pagination/index.ts"));

  const scalar = (i: number): string => {
    switch (i % 12) {
      case 0:
        return `z.string().min(1).max(${40 + rnd(200)})`;
      case 1:
        return "z.number().int().min(0)";
      case 2:
        return "z.boolean()";
      case 3:
        return "z.iso.datetime()";
      case 4:
        return "z.uuid()";
      case 5:
        return `z.number().min(0).max(${100 + rnd(1000)})`;
      case 6:
        return "z.email()";
      case 7:
        return `z.string().regex(/^[A-Z]{2,3}-\\d{${3 + rnd(5)}}$/)`;
      case 8:
        return "z.number().int()";
      case 9:
        return "z.string().nullable()";
      case 10:
        return `z.array(z.string().min(1)).max(${4 + rnd(20)})`;
      default:
        return "z.string()";
    }
  };
  const fieldNames = (n: number, salt: number): string[] => {
    const names = new Set<string>();
    while (names.size < n) {
      names.add(FIELDS[(rnd(FIELDS.length) + salt) % FIELDS.length]!);
    }
    return [...names];
  };
  const defaultOf = (type: string): string =>
    type.startsWith("z.boolean")
      ? "false"
      : /^z\.number/.test(type)
      ? "0"
      : JSON.stringify("x");
  const object = (n: number, salt: number, extra: string[] = []): string => {
    const fields = fieldNames(n, salt).map((name, i) => {
      let type = scalar(rnd(12) + i);
      const r = rnd(10);
      if (r < 3) type += ".optional()";
      else if (r === 3 && !type.startsWith("z.array")) {
        type += `.default(${defaultOf(type)})`;
      }
      return `  ${name}: ${type},`;
    });
    return `z.object({\n${[...fields, ...extra].join("\n")}\n})`;
  };

  const api = join(dir, "routes", "api");
  await mkdir(api, { recursive: true });
  await writeFile(
    join(dir, "shared.ts"),
    `import { z } from "zod";
export const Money = z.object({ amount: z.number().int(), currency: z.enum(["USD", "EUR", "CHF", "GBP"]) }).meta({ id: "Money" });
export const Address = z.object({ line1: z.string().min(1), line2: z.string().optional(), city: z.string(), postalCode: z.string(), countryCode: z.string().length(2) }).meta({ id: "Address" });
export const UserRef = z.object({ id: z.uuid(), displayName: z.string(), email: z.email().optional() }).meta({ id: "UserRef" });
export const NotFound = z.object({ error: z.literal("not_found"), id: z.string() }).meta({ id: "NotFound" });
export const Problem = z.object({ error: z.string(), detail: z.string().optional(), fields: z.record(z.string(), z.array(z.string())).optional() });
export const Location = z.object({ location: z.string() });
`,
  );
  const shared = (depth: number) =>
    JSON.stringify(`${"../".repeat(depth)}shared.ts`);

  let operations = 0;
  for (let r = 0; r < resources; r++) {
    const resource = WORDS[r % WORDS.length] +
      (r >= WORDS.length ? String(Math.floor(r / WORDS.length) + 1) : "");
    const settings = object(3 + rnd(4), r);
    const item = object(2 + rnd(4), r + 7);
    const variants = ["card", "bank", "wallet", "manual"]
      .slice(0, 2 + rnd(3))
      .map((kind, i) =>
        object(2 + rnd(3), r + i * 3, [
          `  type: z.literal("${kind}_${r % 7}"),`,
        ])
      );
    const states = ["draft", "open", "closed", "void", "held", "sent"]
      .slice(0, 3 + rnd(4))
      .map((state) => JSON.stringify(state + (r % 5 ? "" : `_${r}`)));
    const status = `z.enum([${states.join(", ")}])`;
    const body = object(6 + rnd(8), r + 1, [
      `  settings: ${settings},`,
      `  items: z.array(${item}).max(${10 + rnd(90)}),`,
      `  method: z.discriminatedUnion("type", [${variants.join(", ")}]),`,
      `  state: ${status},`,
      r % 3 === 0 ? "  price: Money," : "  owner: UserRef,",
      ...(r % 4 === 0
        ? ["  billing: Address,", "  shipping: Address.optional(),"]
        : []),
      ...(r % 5 === 0
        ? [
          `  ref: z.union([z.string(), z.number().int(), ${
            object(2, r + 11)
          }]),`,
        ]
        : []),
      ...(r % 6 === 0
        ? ["  get children() { return z.array(Body).optional(); },"]
        : []),
    ]);
    await writeFile(
      join(api, `${resource}.ts`),
      `import { z } from "zod";
import { createApiHandlers, endpoint } from ${fetchModule};
import { cursor } from ${paginationModule};
import { Address, Location, Money, Problem, UserRef } from ${shared(2)};
void Address; void Money; void UserRef;
// deno-lint-ignore no-explicit-any
export const Body: z.ZodType<any> = ${body};
export const Entity = (Body as unknown as z.ZodObject).extend({ id: z.uuid(), createdAt: z.iso.datetime(), revision: z.number().int().min(0) });
export const Patch = ${object(3 + rnd(5), r + 2)}.partial();
const page = cursor.paginated({ item: Entity, defaultLimit: 20, extraQuery: { state: ${status}.optional(), q: z.string().optional(), limitTo: z.coerce.number().int().optional() } });
export const handler = createApiHandlers({
  GET: endpoint({ ...page, handler: () => page.page({ items: [] }) }),
  POST: endpoint({ body: Body, response: Entity, status: 201, responseHeaders: Location, responses: { 409: Problem, 422: Problem }, handler: () => { throw new Error("not run"); } }),
});
`,
    );
    operations += 2;

    await mkdir(join(api, resource, "[id]"), { recursive: true });
    await writeFile(
      join(api, resource, "[id].ts"),
      `import { z } from "zod";
import { createApiHandlers, endpoint } from ${fetchModule};
import { NotFound, Problem } from ${shared(3)};
import { Body, Entity, Patch } from "../${resource}.ts";
const params = z.object({ id: z.uuid() });
export const handler = createApiHandlers({
  GET: endpoint({ params, query: z.object({ expand: z.array(z.string()).optional() }), response: Entity, responses: { 404: NotFound }, handler: () => { throw new Error("not run"); } }),
  PUT: endpoint({ params, body: Body, response: Entity, responses: { 404: NotFound, 422: Problem }, handler: () => { throw new Error("not run"); } }),
  PATCH: endpoint({ params, body: Patch, response: Entity, responses: { 404: NotFound }, handler: () => { throw new Error("not run"); } }),
  DELETE: endpoint({ params, responses: { 404: NotFound }, handler: () => { throw new Error("not run"); } }),
});
`,
    );
    operations += 4;

    const subs = 1 + rnd(2);
    for (let s = 0; s < subs; s++) {
      const sub = WORDS[(r * 7 + s * 13 + 5) % WORDS.length] + "s";
      const element = object(4 + rnd(6), r + s + 20, [
        `  detail: ${object(2 + rnd(4), r + s + 30)}.nullable(),`,
      ]);
      await writeFile(
        join(api, resource, "[id]", `${sub}.ts`),
        `import { z } from "zod";
import { createApiHandlers, endpoint } from ${fetchModule};
import { NotFound } from ${shared(4)};
const params = z.object({ id: z.uuid() });
const Item = ${element};
export const handler = createApiHandlers({
  GET: endpoint({ params, query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20), after: z.string().optional() }), response: z.object({ items: z.array(Item), next: z.string().nullable() }), responses: { 404: NotFound }, handler: () => { throw new Error("not run"); } }),
  POST: endpoint({ params, body: Item, response: Item, status: 201, responses: { 404: NotFound }, handler: () => { throw new Error("not run"); } }),
});
`,
      );
      operations += 2;
    }
  }
  return operations;
}
