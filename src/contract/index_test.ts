import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";

import { generateTypes } from "../tsgen/generate.ts";
import { type ContractOperation, generateContract } from "./index.ts";

const CONFORMANCE_FIXTURE = "e2e_tests/fixtures/conformance/routes";
const TSGEN_FIXTURE = "src/tsgen/fixtures/routes/api";

function opById(
  operations: readonly ContractOperation[],
  id: string,
): ContractOperation {
  const found = operations.find((op) => op.operationId === id);
  if (!found) throw new Error(`Missing operation "${id}"`);
  return found;
}

Deno.test("contract: every operation, ordered by path and method, with its template", async () => {
  const contract = await generateContract({
    routesDirs: [CONFORMANCE_FIXTURE],
  });

  assertEquals(contract.version, 1);
  assertEquals(
    contract.operations.map((op) =>
      `${op.method} ${op.path} ${op.operationId}`
    ),
    [
      "GET /api/echo/{+path} echoRetrieve",
      "GET /api/edges edgesList",
      "POST /api/edges edgesCreate",
      "GET /api/notes notesList",
      "POST /api/notes notesCreate",
      "DELETE /api/notes/{id} notesDelete",
      "GET /api/notes/{id} notesRetrieve",
      "PUT /api/notes/{id} notesUpdate",
      "POST /api/notes/{id}/likes notesLikesCreate",
      "POST /api/odd oddCreate",
      "POST /api/shapes shapesCreate",
      "GET /api/ticks ticksList",
      "POST /api/trees treesCreate",
      "GET /api/whoami whoamiList",
    ],
  );

  const getOp = (id: string) => opById(contract.operations, id);
  assertEquals(getOp("notesRetrieve").pathParams, [
    { name: "id", catchAll: false },
  ]);
  // A catch-all takes the rest of the path.
  assertEquals(getOp("echoRetrieve").pathParams, [
    { name: "path", catchAll: true },
  ]);
  assertEquals(getOp("notesList").pathParams, []);

  // The headers each answer declares, under its status.
  assertEquals(Object.keys(getOp("notesCreate").headers ?? {}), ["201"]);
  assertEquals(
    (getOp("notesCreate").headers?.["201"] as { required?: unknown })
      .required,
    ["location"],
  );
  assertEquals(Object.keys(getOp("notesRetrieve").headers ?? {}), ["200"]);
  assertEquals("headers" in getOp("notesList"), false);

  // The status of a success, where the endpoint sets one.
  assertEquals(getOp("notesCreate").status, 201);
  assertEquals("status" in getOp("notesList"), false);
  assertEquals("status" in getOp("notesLikesCreate"), false);
});

Deno.test("contract: operation ids are the ones the route table uses", async () => {
  const contract = await generateContract({
    routesDirs: [CONFORMANCE_FIXTURE],
  });
  const table = await generateTypes({
    routesDirs: [CONFORMANCE_FIXTURE],
    format: "routes",
  });
  for (const { operationId } of contract.operations) {
    assert(table.includes(`  ${operationId}: {`), operationId);
  }
});

Deno.test("contract: request parts are the input side, responses the output side", async () => {
  const ops = (await generateContract({ routesDirs: [CONFORMANCE_FIXTURE] }))
    .operations;
  const shapesCreate = opById(ops, "shapesCreate");
  const notesUpdate = opById(ops, "notesUpdate");

  // `unit` has a default: a client may leave it out, a response has it.
  const required = (schema: unknown) =>
    (schema as { required: string[] }).required;
  assertEquals(required(shapesCreate.body), ["shape", "from", "meta", "note"]);
  assertEquals(required(shapesCreate.response), [
    "area",
    "kind",
    "from",
    "meta",
    "unit",
    "note",
  ]);

  // A body is open (Zod strips what it does not know); a response is
  // closed.
  const body = notesUpdate.body as Record<string, unknown>;
  // The note has an id: the response refers to it.
  const document = notesUpdate.response as {
    $ref: string;
    $defs: Record<string, Record<string, unknown>>;
  };
  assertEquals(document.$ref, "#/$defs/Note");
  const response = document.$defs.Note!;
  assertEquals("additionalProperties" in body, false);
  assertEquals(response.additionalProperties, false);
  // Checks the keywords state are not stated again.
  assertEquals(
    (body.properties as Record<string, unknown>).title,
    { type: "string", minLength: 1, maxLength: 40 },
  );
});

Deno.test("contract: declared errors, named schemas, pagination", async () => {
  const ops = (await generateContract({ routesDirs: [CONFORMANCE_FIXTURE] }))
    .operations;
  const notesRetrieve = opById(ops, "notesRetrieve");
  const notesCreate = opById(ops, "notesCreate");
  const notesList = opById(ops, "notesList");
  const notesUpdate = opById(ops, "notesUpdate");

  // Statuses of 400 and above, by status.
  assertEquals(Object.keys(notesRetrieve.errors ?? {}), ["404"]);
  assertEquals(Object.keys(notesCreate.errors ?? {}), ["409"]);
  assertEquals(notesUpdate.errors, undefined);

  // A schema with an id is a definition, referred to by name.
  const notFound = notesRetrieve.errors!["404"] as Record<string, unknown>;
  assertEquals(notFound.$ref, "#/$defs/NotFound");
  assertEquals(Object.keys(notFound.$defs as object), ["NotFound"]);

  // What JSON Schema does not carry.
  assertEquals(notesList.pagination, {
    style: "cursor",
    items: "items",
    cursor: "cursor",
    cursorParam: "cursor",
    limitParam: "limit",
  });
});

Deno.test("contract: an event stream lists its events; what JSON Schema cannot state is open", async () => {
  const operations = (await generateContract({ routesDirs: [TSGEN_FIXTURE] }))
    .operations;
  const streams = operations.filter((op) => op.events);
  assert(streams.length > 0, "the fixture has an SSE endpoint");
  for (const stream of streams) {
    assertEquals(stream.method, "GET");
    for (const schema of Object.values(stream.events!)) {
      assertEquals(typeof schema, "object");
    }
  }

  // The data schema of each event, and the keep-alive interval.
  const ticksList = opById(
    (await generateContract({ routesDirs: [CONFORMANCE_FIXTURE] })).operations,
    "ticksList",
  );
  assertEquals(Object.keys(ticksList.events!), ["tick", "done"]);
  assertEquals(
    (ticksList.events!.tick as { required: string[] }).required,
    ["n"],
  );
  assertEquals(ticksList.keepAlive, 40);
  assertEquals(ticksList.response, undefined);
});

Deno.test("contract: `output` writes the same document as JSON", async () => {
  const output = await Deno.makeTempFile({ suffix: ".json" });
  try {
    const contract = await generateContract({
      routesDirs: [CONFORMANCE_FIXTURE],
      output,
    });
    assertEquals(JSON.parse(await Deno.readTextFile(output)), contract);
  } finally {
    await Deno.remove(output);
  }
});

Deno.test("contract: the headers of a wrapped or piped schema are the object they are sent as", async () => {
  const contract = await generateContract({
    routesDirs: ["src/core/fixtures/headers/routes"],
  });
  const thingsList = opById(contract.operations, "thingsList");
  const thingsCreate = opById(contract.operations, "thingsCreate");
  // `.transform(...).pipe(z.object({ "x-count": z.number() }))`
  const piped = thingsList.headers?.["200"] as {
    type?: unknown;
    properties?: Record<string, unknown>;
  };
  assertEquals(piped.type, "object");
  assertEquals(Object.keys(piped.properties ?? {}), ["x-count"]);
  // `.readonly()`: the object, without the wrapper's `readOnly`.
  assertEquals(thingsCreate.headers?.["503"], {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { "retry-after": { type: "string" } },
    additionalProperties: false,
  });

  // The request headers, input side.
  const requested = thingsCreate.requestHeaders as {
    properties?: Record<string, unknown>;
    required?: unknown;
  };
  assertEquals(Object.keys(requested.properties ?? {}), [
    "authorization",
    "idempotency-key",
  ]);
  assertEquals(requested.required, ["authorization"]);

  // The client reads them by the same names, as text.
  const client = await generateTypes({
    routesDirs: ["src/core/fixtures/headers/routes"],
    format: "client",
  });
  assert(client.includes('headers: { 200: { "x-count": string; }; };'), client);
  assert(
    client.includes('503: { "retry-after"?: string | undefined; };'),
    client,
  );
});

Deno.test("contract: operation ids that are one name once cased are refused", async () => {
  const dir = await Deno.makeTempDir({
    dir: new URL("../tsgen/fixtures", import.meta.url).pathname,
  });
  try {
    const route = (operationId: string) =>
      `import { z } from "zod";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";
export const handler = createApiHandlers({
  GET: endpoint({ operationId: ${
        JSON.stringify(operationId)
      }, response: z.object({ a: z.string() }), handler: () => ({ a: "" }) }),
});
`;
    // Under a `routes` directory, the root of the Fresh layout.
    const routes = `${dir}/routes`;
    await Deno.mkdir(routes);
    await Deno.writeTextFile(`${routes}/a.ts`, route("fooBar"));
    await Deno.writeTextFile(`${routes}/b.ts`, route("foo_bar"));
    const error = await assertRejects(
      () => generateContract({ routesDirs: [routes] }),
      Error,
      "are one name once written in snake_case or PascalCase",
    );
    assertStringIncludes(error.message, '"fooBar" (GET /a)');
    assertStringIncludes(error.message, '"foo_bar" (GET /b)');
    // Distinct once cased: both are kept.
    await Deno.writeTextFile(`${routes}/b.ts`, route("fooBaz"));
    assertEquals(
      (await generateContract({ routesDirs: [routes] })).operations.map((o) =>
        o.operationId
      ),
      ["fooBar", "fooBaz"],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
