/**
 * What a handler returns.
 *
 * A handler may return a value instead of a `Response`. The value is typed
 * by the response schema, parsed with it, reduced by its request-dependent
 * rules, and sent as JSON. These tests use the fetch integration, the
 * thinnest wrapper around the shared handler code.
 */

import { assertEquals } from "@std/assert";
import { z } from "zod";

import { applyDependentResponse, expansion, projection } from "./dependent.ts";
import {
  createApiHandlers,
  endpoint,
  sseEndpoint,
} from "../integrations/fetch.ts";
import { fail, ok, withHeaders } from "./handlers.ts";

const User = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]).default("member"),
});
const Team = z.object({ id: z.string(), title: z.string() });

const ada = { id: "1", name: "Ada", email: "ada@example.test" };

async function captureErrors<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; errors: unknown[][] }> {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    return { result: await fn(), errors };
  } finally {
    console.error = original;
  }
}

// =============================================================================
// Returned values
// =============================================================================

Deno.test("a returned value is parsed by the response schema and sent as JSON", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      response: User,
      // Not a Response: the value, typed by the schema's input type. `role`
      // has a default and may be left out; `secret` is not in the schema.
      handler: () => ({ ...ada, secret: "do not send" }),
    }),
  });

  const response = await GET(new Request("http://x/users/1"));

  assertEquals(response.status, 200);
  assertEquals(response.headers.get("Content-Type"), "application/json");
  // The default is applied and the unknown key is stripped.
  assertEquals(await response.json(), { ...ada, role: "member" });
});

Deno.test("a returned value that the schema rejects is a 500, logged, not leaked", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      response: User,
      // The types are bypassed, as a database row of the wrong shape would.
      handler: () =>
        ({ id: 1, name: "Ada" }) as unknown as z.input<typeof User>,
    }),
  });

  const { result: response, errors } = await captureErrors(() =>
    GET(new Request("http://x/users/1"))
  );

  assertEquals(response.status, 500);
  assertEquals(await response.json(), { error: "Internal Server Error" });
  assertEquals(errors.length, 1);
  assertEquals(
    errors[0]![0],
    "GET /users/1: the handler returned a value that does not match the response schema:",
  );
  // The issues name the fields; they stay in the log.
  assertEquals(
    (errors[0]![1] as { path: string[] }[]).map((issue) => issue.path[0])
      .sort(),
    ["email", "id"],
  );
});

Deno.test("the returned value is checked at compile time", () => {
  createApiHandlers({
    GET: endpoint({
      response: User,
      // @ts-expect-error `email` is missing
      handler: () => ({ id: "1", name: "Ada" }),
    }),
  });

  createApiHandlers({
    GET: endpoint({
      response: User,
      // @ts-expect-error `id` is a string in the schema
      handler: () => Promise.resolve({ ...ada, id: 1 }),
    }),
  });

  // Without a response schema there is nothing to return but a Response.
  createApiHandlers({
    GET: endpoint({
      // @ts-expect-error a value needs a `response` schema
      handler: () => ({ anything: true }),
    }),
  });
});

Deno.test("a Response is sent as it is, unchecked", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      response: User,
      handler: () =>
        Response.json({ error: "not found" }, {
          status: 404,
          headers: { "X-Reason": "missing" },
        }),
    }),
  });

  const response = await GET(new Request("http://x/users/9"));

  assertEquals(response.status, 404);
  assertEquals(response.headers.get("X-Reason"), "missing");
  assertEquals(await response.json(), { error: "not found" });
});

Deno.test("an async handler and a transforming schema", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      // The handler returns the input side; the client gets the output side.
      response: z.object({ at: z.date().transform((d) => d.toISOString()) }),
      handler: async () => {
        await Promise.resolve();
        return { at: new Date(0) };
      },
    }),
  });

  const response = await GET(new Request("http://x/now"));
  assertEquals(await response.json(), { at: "1970-01-01T00:00:00.000Z" });
});

Deno.test("an undefined value that the schema allows is 204", async () => {
  const { DELETE } = createApiHandlers({
    DELETE: endpoint({
      response: z.undefined(),
      handler: () => undefined,
    }),
  });

  const response = await DELETE(
    new Request("http://x/users/1", { method: "DELETE" }),
  );
  assertEquals(response.status, 204);
  assertEquals(await response.text(), "");
});

// =============================================================================
// Request-dependent rules are applied by the server
// =============================================================================

Deno.test("a projection is applied to what the handler returns", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      query: z.object({
        fields: z.array(z.enum(["id", "name", "email"])).optional(),
      }),
      response: z.object({
        data: z.array(projection(User.omit({ role: true }), "fields")),
        total: z.number(),
      }),
      // The handler returns complete objects, whatever was asked for.
      handler: () => ({ data: [ada], total: 1 }),
    }),
  });

  const some = await GET(new Request("http://x/users?fields=id&fields=name"));
  assertEquals(await some.json(), {
    data: [{ id: "1", name: "Ada" }],
    total: 1,
  });

  const all = await GET(new Request("http://x/users"));
  assertEquals(await all.json(), { data: [ada], total: 1 });
});

Deno.test("an expansion drops the relations that were not asked for", async () => {
  const Base = User.omit({ role: true });
  const relations = { team: Team, manager: Base };
  const { GET } = createApiHandlers({
    GET: endpoint({
      query: z.object({
        expand: z.array(z.enum(["team", "manager"])).optional(),
      }),
      response: expansion(Base, "expand", relations),
      // The handler loads everything.
      handler: () => ({
        ...ada,
        team: { id: "t1", title: "Compilers" },
        manager: { id: "2", name: "Grace", email: "grace@example.test" },
      }),
    }),
  });

  const plain = await GET(new Request("http://x/users/1"));
  assertEquals(await plain.json(), ada);

  const withTeam = await GET(new Request("http://x/users/1?expand=team"));
  assertEquals(await withTeam.json(), {
    ...ada,
    team: { id: "t1", title: "Compilers" },
  });
});

Deno.test("applyDependentResponse: nested places, wrappers, and what it leaves alone", () => {
  const Item = z.object({ id: z.string(), name: z.string() });
  const schema = z.object({
    first: projection(Item, "fields").optional(),
    list: z.array(projection(Item, "fields")).nullable(),
    plain: Item,
    either: z.union([projection(Item, "fields"), z.string()]),
  });
  const item = { id: "1", name: "A" };
  const value = { first: item, list: [item, item], plain: item, either: item };
  const query = { fields: ["id"] };

  assertEquals(applyDependentResponse(schema, value, query), {
    first: { id: "1" },
    list: [{ id: "1" }, { id: "1" }],
    // Not a dependent place.
    plain: item,
    // A union member: the schema does not say which one the value is.
    either: item,
  });

  // No list in the query: everything.
  assertEquals(applyDependentResponse(schema, value, {}), value);
  assertEquals(applyDependentResponse(schema, value, undefined), value);
  // Values that are not objects pass through.
  assertEquals(applyDependentResponse(schema, null, query), null);
  assertEquals(
    applyDependentResponse(schema, { ...value, list: null }, query),
    { first: { id: "1" }, list: null, plain: item, either: item },
  );
});

// =============================================================================
// Declared error responses: fail()
// =============================================================================

const NotFound = z.object({ error: z.literal("not_found"), id: z.string() });
const Conflict = z.object({
  error: z.literal("conflict"),
  current: z.number(),
  holders: z.array(z.string()).default([]),
});

Deno.test("fail(): a declared error is parsed by its schema and sent with its status", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      response: User,
      responses: { 404: NotFound, 409: { schema: Conflict, name: "Conflict" } },
      handler: (request) => {
        const id = new URL(request.url).searchParams.get("id") ?? "";
        if (id === "1") return ada;
        if (id === "busy") {
          // `holders` has a default and may be left out.
          return fail(409, { error: "conflict", current: 3 });
        }
        return fail(404, { error: "not_found", id, extra: "not sent" });
      },
    }),
  });

  const found = await GET(new Request("http://x/users?id=1"));
  assertEquals(found.status, 200);

  const missing = await GET(new Request("http://x/users?id=nope"));
  assertEquals(missing.status, 404);
  assertEquals(missing.headers.get("Content-Type"), "application/json");
  // Parsed with the schema declared for 404: the unknown key is stripped.
  assertEquals(await missing.json(), { error: "not_found", id: "nope" });

  const busy = await GET(new Request("http://x/users?id=busy"));
  assertEquals(busy.status, 409);
  // The schema given as `{ schema, name }`; its default is applied.
  assertEquals(await busy.json(), {
    error: "conflict",
    current: 3,
    holders: [],
  });
});

Deno.test("fail(): the status and the body are checked at compile time", () => {
  const never = false as boolean;
  if (never) {
    createApiHandlers({
      GET: endpoint({
        response: User,
        responses: { 404: NotFound, 409: Conflict },
        // @ts-expect-error 500 is not a status the endpoint declares
        handler: () => fail(500, { error: "boom" }),
      }),
    });
    createApiHandlers({
      GET: endpoint({
        response: User,
        responses: { 404: NotFound, 409: Conflict },
        // @ts-expect-error the body declared for 404 has `error: "not_found"`
        handler: () => fail(404, { error: "gone", id: "1" }),
      }),
    });
    createApiHandlers({
      GET: endpoint({
        response: User,
        responses: { 404: NotFound, 409: Conflict },
        // @ts-expect-error the body of another status
        handler: () => fail(409, { error: "not_found", id: "1" }),
      }),
    });
    createApiHandlers({
      GET: endpoint({
        response: User,
        responses: { 404: NotFound },
        // @ts-expect-error `id` is missing
        handler: () => fail(404, { error: "not_found" }),
      }),
    });
    createApiHandlers({
      GET: endpoint({
        response: User,
        // @ts-expect-error the endpoint declares no error response
        handler: () => fail(404, { error: "not_found", id: "1" }),
      }),
    });
    createApiHandlers({
      GET: endpoint({
        response: User,
        // A success entry is not an error to fail with.
        responses: { 201: User, 404: NotFound },
        // @ts-expect-error 201 is not an error status
        handler: () => fail(201, ada),
      }),
    });
  }
});

Deno.test("the fail() and ok() a handler is given answer as the exported ones", async () => {
  const { PUT } = createApiHandlers({
    PUT: endpoint({
      response: User,
      responses: { 201: User, 404: NotFound },
      handler: (request, { fail, ok }) => {
        const id = new URL(request.url).searchParams.get("id") ?? "";
        if (id === "new") return ok(201, ada);
        if (id === "1") return ada;
        return fail(404, { error: "not_found", id });
      },
    }),
  });
  const put = (id: string) =>
    PUT(new Request(`http://x/users?id=${id}`, { method: "PUT" }));
  const created = await put("new");
  assertEquals(created.status, 201);
  // Parsed with the schema declared for 201, which has a default.
  assertEquals(await created.json(), { ...ada, role: "member" });
  assertEquals((await put("1")).status, 200);
  const missing = await put("nope");
  assertEquals(missing.status, 404);
  assertEquals(await missing.json(), { error: "not_found", id: "nope" });
});

Deno.test("the fail() and ok() a handler is given are checked where they are called", () => {
  const never = false as boolean;
  if (never) {
    // Each mistake is reported on its own line, not on `handler`: a
    // handler with several answers says which one is wrong.
    createApiHandlers({
      GET: endpoint({
        response: User,
        responses: { 201: User, 404: NotFound, 409: Conflict },
        handler: (request, { fail, ok }) => {
          const id = new URL(request.url).searchParams.get("id");
          if (id === "a") {
            // @ts-expect-error 500 is not a status the endpoint declares
            return fail(500, { error: "boom" });
          }
          if (id === "b") {
            // @ts-expect-error the body declared for 404 has `error: "not_found"`
            return fail(404, { error: "gone", id: "1" });
          }
          if (id === "c") {
            // @ts-expect-error 404 is not a success
            return ok(404, { error: "not_found", id: "1" });
          }
          if (id === "d") {
            // @ts-expect-error 201 is not an error
            return fail(201, ada);
          }
          if (id === "e") return ok(201, ada);
          if (id === "f") return fail(409, { error: "conflict", current: 1 });
          return fail(404, { error: "not_found", id: id ?? "" });
        },
      }),
    });
    createApiHandlers({
      GET: endpoint({
        response: User,
        handler: (_request, { fail }) => {
          // @ts-expect-error the endpoint declares no error response
          return fail(404, { error: "not_found", id: "1" });
        },
      }),
    });
    // The headers an answer declares are an argument, required when one
    // of them is.
    createApiHandlers({
      GET: endpoint({
        response: User,
        responses: {
          503: {
            schema: NotFound,
            headers: z.object({ "retry-after": z.string() }),
          },
        },
        handler: (request, { fail }) => {
          if (request.url.endsWith("/a")) {
            // @ts-expect-error `retry-after` is required
            return fail(503, { error: "not_found", id: "1" });
          }
          return fail(503, { error: "not_found", id: "1" }, {
            "retry-after": "5",
          });
        },
      }),
    });
  }
});

Deno.test("fail(): a body the declared schema rejects is a 500, logged, not sent", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      response: User,
      responses: { 404: NotFound },
      // Past the types.
      // deno-lint-ignore no-explicit-any
      handler: () => fail(404, { error: "not_found", id: 7 }) as any,
    }),
  });

  const { result: response, errors } = await captureErrors(() =>
    GET(new Request("http://x/users/7"))
  );

  assertEquals(response.status, 500);
  assertEquals(await response.json(), { error: "Internal Server Error" });
  assertEquals(errors.length, 1);
  assertEquals(
    errors[0]![0],
    "GET /users/7: the handler failed with a body that does not match the schema declared for 404:",
  );
});

Deno.test("fail(): a status the endpoint does not declare is a 500, logged", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      response: User,
      responses: { 404: NotFound },
      // Past the types.
      // deno-lint-ignore no-explicit-any
      handler: () => fail(403, { error: "forbidden" }) as any,
    }),
  });

  const { result: response, errors } = await captureErrors(() =>
    GET(new Request("http://x/users/7"))
  );

  assertEquals(response.status, 500);
  assertEquals(errors, [[
    "GET /users/7: the handler failed with status 403, which the endpoint does not declare in `responses`",
  ]]);
});

Deno.test("fail(): an async handler, and a Response next to it", async () => {
  const { DELETE } = createApiHandlers({
    DELETE: endpoint({
      responses: { 404: NotFound },
      handler: async (request) => {
        await Promise.resolve();
        return new URL(request.url).pathname.endsWith("/1")
          ? new Response(null, { status: 204 })
          : fail(404, { error: "not_found", id: "2" });
      },
    }),
  });

  assertEquals((await DELETE(new Request("http://x/users/1"))).status, 204);
  const missing = await DELETE(new Request("http://x/users/2"));
  assertEquals(missing.status, 404);
  assertEquals(await missing.json(), { error: "not_found", id: "2" });
});

// =============================================================================
// A request that fails validation
// =============================================================================

Deno.test("a request that fails validation is a 400 that names the part and each issue", async () => {
  let reached = false;
  const { POST } = createApiHandlers({
    POST: endpoint({
      body: z.object({ name: z.string(), age: z.number().int() }),
      query: z.object({ dryRun: z.enum(["true", "false"]).optional() }),
      handler: () => {
        reached = true;
        return new Response(null, { status: 204 });
      },
    }),
  });
  const post = (
    body: string,
    query = "",
    headers: HeadersInit = { "content-type": "application/json" },
  ) =>
    POST(
      new Request(`http://x/users${query}`, { method: "POST", body, headers }),
    );

  const invalid = await post(JSON.stringify({ name: 1, age: 1.5 }));
  assertEquals(invalid.status, 400);
  assertEquals(await invalid.json(), {
    error:
      "Validation error: name: Invalid input: expected string, received number, age: Invalid input: expected int, received number",
    in: "body",
    issues: [
      {
        path: ["name"],
        message: "Invalid input: expected string, received number",
        code: "invalid_type",
      },
      {
        path: ["age"],
        message: "Invalid input: expected int, received number",
        code: "invalid_type",
      },
    ],
  });

  const query = await post(
    JSON.stringify({ name: "Ada", age: 36 }),
    "?dryRun=maybe",
  );
  assertEquals(query.status, 400);
  const queryBody = await query.json();
  assertEquals(queryBody.in, "query");
  assertEquals(queryBody.issues.map((i: { path: unknown }) => i.path), [[
    "dryRun",
  ]]);

  const malformed = await post("{name:");
  assertEquals(malformed.status, 400);
  assertEquals(await malformed.json(), {
    error: "Invalid JSON body",
    in: "json",
    issues: [],
  });

  // A body that is not JSON and says so: 415, not "invalid JSON".
  const form = await post("name=Ada&age=36", "", {
    "Content-Type": "application/x-www-form-urlencoded",
  });
  assertEquals(form.status, 415);
  assertEquals(await form.json(), {
    error:
      'Unsupported content type "application/x-www-form-urlencoded": the body has to be JSON',
    in: "content-type",
    issues: [],
  });

  // JSON under a type that is not JSON: refused too, by its content type.
  const plain = await post(JSON.stringify({ name: "Ada", age: 36 }), "", {
    "Content-Type": "text/plain;charset=UTF-8",
  });
  assertEquals(plain.status, 415);
  assertEquals((await plain.json()).in, "content-type");

  assertEquals(reached, false);
});

Deno.test("a body declared on DELETE reaches the handler parsed, or is refused", async () => {
  const seen: unknown[] = [];
  const { DELETE } = createApiHandlers({
    DELETE: endpoint({
      body: z.object({ ids: z.array(z.string()).min(1) }),
      response: z.object({ deleted: z.number() }),
      handler: (_request, { body }) => {
        seen.push(body);
        return { deleted: body.ids.length };
      },
    }),
  });
  const send = (body?: unknown) =>
    DELETE(
      new Request("http://x/items", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );

  const deleted = await send({ ids: ["1", "2"] });
  assertEquals(await deleted.json(), { deleted: 2 });
  assertEquals(seen, [{ ids: ["1", "2"] }]);

  // Before, the schema was not read for DELETE and the handler received
  // `undefined` typed as the body.
  assertEquals((await send({ ids: [] })).status, 400);
  const missing = await send();
  assertEquals(missing.status, 400);
  assertEquals((await missing.json()).in, "body");
  assertEquals(seen.length, 1);
});

Deno.test("a body schema that allows no body accepts a request without one", async () => {
  const { DELETE } = createApiHandlers({
    DELETE: endpoint({
      body: z.object({ reason: z.string() }).optional(),
      response: z.object({ reason: z.string() }),
      handler: (_request, { body }) => ({ reason: body?.reason ?? "none" }),
    }),
  });

  const bare = await DELETE(
    new Request("http://x/items/1", { method: "DELETE" }),
  );
  assertEquals(await bare.json(), { reason: "none" });

  const withReason = await DELETE(
    new Request("http://x/items/1", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "spam" }),
    }),
  );
  assertEquals(await withReason.json(), { reason: "spam" });
});

// =============================================================================
// The status of a success
// =============================================================================

Deno.test("status: a value is parsed with the response schema and sent with the status", async () => {
  const { POST } = createApiHandlers({
    POST: endpoint({
      body: User.omit({ id: true }),
      response: User,
      status: 201,
      handler: (_request, { body }) => ({ id: "2", ...body, extra: "x" }),
    }),
  });
  const response = await POST(
    new Request("http://x/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Grace", email: "grace@example.test" }),
    }),
  );
  assertEquals(response.status, 201);
  assertEquals(response.headers.get("Content-Type"), "application/json");
  // Parsed: the default applied, the unknown key stripped.
  assertEquals(await response.json(), {
    id: "2",
    name: "Grace",
    email: "grace@example.test",
    role: "member",
  });
});

Deno.test("status: a value the schema rejects is still a 500", async () => {
  const { POST } = createApiHandlers({
    POST: endpoint({
      response: User,
      status: 201,
      // @ts-expect-error `email` is missing
      handler: () => ({ id: "2", name: "Grace" }),
    }),
  });
  const { result, errors } = await captureErrors(() =>
    POST(new Request("http://x/users", { method: "POST" }))
  );
  assertEquals(result.status, 500);
  assertEquals(errors.length, 1);
});

Deno.test("status: without a response the answer has no body, 204 unless set", async () => {
  const { POST, DELETE } = createApiHandlers({
    POST: endpoint({ status: 202, handler: () => {} }),
    DELETE: endpoint({ handler: () => {} }),
  });
  const accepted = await POST(new Request("http://x/jobs", { method: "POST" }));
  assertEquals([accepted.status, await accepted.text()], [202, ""]);
  const deleted = await DELETE(
    new Request("http://x/jobs", { method: "DELETE" }),
  );
  assertEquals([deleted.status, await deleted.text()], [204, ""]);
});

Deno.test("status: a declared error and a Response keep their own status", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      response: User,
      status: 203,
      responses: { 404: NotFound },
      handler: (request) => {
        const id = new URL(request.url).searchParams.get("id") ?? "";
        if (id === "raw") return new Response("raw", { status: 299 });
        return id === "1" ? ada : fail(404, { error: "not_found", id });
      },
    }),
  });
  assertEquals((await GET(new Request("http://x/u?id=1"))).status, 203);
  assertEquals((await GET(new Request("http://x/u?id=2"))).status, 404);
  assertEquals((await GET(new Request("http://x/u?id=raw"))).status, 299);
});

Deno.test("status: one that is not a success of a value is refused when the handlers are made", () => {
  const refused = (def: Record<string, unknown>) => {
    try {
      createApiHandlers({ POST: { handler: () => {}, ...def } });
    } catch (error) {
      return (error as Error).message;
    }
    return undefined;
  };
  assertEquals(
    refused({ status: 204, response: User }),
    "POST: `status` is 204, which has no body, and the method has a `response` schema",
  );
  assertEquals(
    refused({ status: 302 }),
    "POST: `status` is 302; the status of a returned value is one of 200, 201, 202, 203, 204",
  );
  assertEquals(refused({ status: 201, response: User }), undefined);
});

Deno.test("status: a value returned for a 204 is not sent", async () => {
  const { POST } = createApiHandlers({
    // A handler that bypasses its type.
    POST: endpoint({ status: 204, handler: () => ({ id: "1" }) as never }),
  });
  const { result, errors } = await captureErrors(() =>
    POST(new Request("http://x/jobs", { method: "POST" }))
  );
  assertEquals(result.status, 500);
  assertEquals(errors.length, 1);
});

Deno.test("status: what a handler may return follows the status, at compile time", () => {
  const never = false as boolean;
  if (never) {
    endpoint({
      response: User,
      // @ts-expect-error a 204 has no body
      status: 204,
      handler: () => ada,
    });
    endpoint({
      response: User,
      // @ts-expect-error not the status of a success
      status: 404,
      handler: () => ada,
    });
    endpoint({
      status: 202,
      // @ts-expect-error without a response schema there is no value to send
      handler: () => ada,
    });
    // Without a response: nothing, or a Response.
    endpoint({ status: 202, handler: () => {} });
    endpoint({ handler: () => new Response(null, { status: 202 }) });
  }
});

// =============================================================================
// Declared successes: ok()
// =============================================================================

Deno.test("ok(): a declared success is parsed by its schema and sent with its status", async () => {
  const stored = new Map<string, z.input<typeof User>>([["1", ada]]);
  const { PUT } = createApiHandlers({
    PUT: endpoint({
      body: User,
      response: User,
      responses: { 201: User, 404: NotFound },
      handler: (_request, { body }) => {
        const created = !stored.has(body.id);
        stored.set(body.id, body);
        return created ? ok(201, { ...body, extra: "not sent" }) : body;
      },
    }),
  });
  const put = (user: unknown) =>
    PUT(
      new Request("http://x/users", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(user),
      }),
    );

  const created = await put({ id: "2", name: "Grace", email: "g@x.test" });
  assertEquals(created.status, 201);
  assertEquals(created.headers.get("Content-Type"), "application/json");
  // Parsed with the schema declared for 201: default applied, key stripped.
  assertEquals(await created.json(), {
    id: "2",
    name: "Grace",
    email: "g@x.test",
    role: "member",
  });
  const replaced = await put({ id: "2", name: "Grace", email: "g@x.test" });
  assertEquals(replaced.status, 200);
});

Deno.test("ok(): a status the endpoint does not declare as a success is not sent", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      response: User,
      responses: { 201: User, 404: NotFound },
      handler: (request) => {
        const kind = new URL(request.url).searchParams.get("kind");
        // Handlers that bypass their types.
        if (kind === "undeclared") return ok(202, ada) as never;
        if (kind === "error") return ok(404, { error: "not_found" }) as never;
        if (kind === "body") return ok(201, { id: "1" }) as never;
        return fail(201, ada) as never;
      },
    }),
  });
  for (const kind of ["undeclared", "error", "body", "fail"]) {
    const { result, errors } = await captureErrors(() =>
      GET(new Request(`http://x/users?kind=${kind}`))
    );
    assertEquals(result.status, 500, kind);
    assertEquals(errors.length, 1, kind);
  }
});

Deno.test("ok(): a success in responses that cannot be one is refused when the handlers are made", () => {
  const refused = (def: Record<string, unknown>) => {
    try {
      createApiHandlers({ POST: { handler: () => {}, ...def } });
    } catch (error) {
      return (error as Error).message;
    }
    return undefined;
  };
  assertEquals(
    refused({ response: User, responses: { 200: User } }),
    "POST: `responses` declares 200, the status a returned value is answered with; that one is `response`",
  );
  assertEquals(
    refused({ response: User, status: 201, responses: { 201: User } }),
    "POST: `responses` declares 201, the status a returned value is answered with; that one is `response`",
  );
  assertEquals(
    refused({ responses: { 204: User } }),
    "POST: `responses` declares 204, which has no body; a success in `responses` is one of 200, 201, 202, 203",
  );
  // Without a response, a returned nothing is a 204: a 200 can be declared.
  assertEquals(refused({ responses: { 200: User } }), undefined);
  assertEquals(
    refused({ response: User, status: 201, responses: { 200: User } }),
    undefined,
  );
});

Deno.test("ok(): the status and the body are checked at compile time", () => {
  const never = false as boolean;
  if (never) {
    endpoint({
      response: User,
      responses: { 201: User, 404: NotFound },
      handler: () => ok(201, ada),
    });
    endpoint({
      response: User,
      responses: { 201: User, 404: NotFound },
      // @ts-expect-error 202 is not a success the endpoint declares
      handler: () => ok(202, ada),
    });
    endpoint({
      response: User,
      responses: { 201: User, 404: NotFound },
      // @ts-expect-error 404 is an error: fail(), not ok()
      handler: () => ok(404, { error: "not_found", id: "1" }),
    });
    endpoint({
      response: User,
      responses: { 201: Team },
      // @ts-expect-error the body declared for 201 is a team
      handler: () => ok(201, ada),
    });
    endpoint({
      response: User,
      responses: { 201: User },
      // @ts-expect-error a success is not a failure
      handler: () => fail(201, ada),
    });
    // Without a response: a declared success, or nothing.
    endpoint({
      responses: { 200: Team },
      handler: () => ok(200, { id: "t", title: "Core" }),
    });
  }
});

// =============================================================================
// noImplicitReturns: a handler without a response may fall off its end
// =============================================================================

Deno.test("noImplicitReturns: a handler without a response needs no return after an answer", async () => {
  // deno.json compiles every check with `noImplicitReturns`: these compile
  // without `return;` on the path that answers nothing.
  let found = true;
  const { DELETE, POST } = createApiHandlers({
    DELETE: endpoint({
      status: 204,
      responses: { 404: NotFound },
      handler: () => {
        if (!found) return fail(404, { error: "not_found", id: "1" });
      },
    }),
    POST: endpoint({
      responses: { 200: Team, 404: NotFound },
      handler: async () => {
        await Promise.resolve();
        if (!found) return fail(404, { error: "not_found", id: "1" });
        if (found) return ok(200, { id: "t", title: "Core" });
      },
    }),
  });
  const request = (method: string) => new Request("http://x/t", { method });
  assertEquals((await DELETE(request("DELETE"))).status, 204);
  assertEquals((await POST(request("POST"))).status, 200);
  found = false;
  assertEquals((await DELETE(request("DELETE"))).status, 404);
});

Deno.test("noImplicitReturns: the answers of such a handler are still checked", () => {
  const never = false as boolean;
  if (never) {
    endpoint({ handler: () => {} });
    endpoint({ handler: async () => {} });
    // An answer the endpoint does not declare: the call misses the argument
    // `answerTheEndpointDoesNotDeclare`, which hovering it shows.
    // @ts-expect-error 500 is not a status the endpoint declares
    endpoint({
      responses: { 404: NotFound },
      handler: () => {
        if (never) return fail(500, { error: "boom" });
      },
    });
    // @ts-expect-error the body declared for 404 has `error: "not_found"`
    endpoint({
      responses: { 404: NotFound },
      handler: async () => {
        await Promise.resolve();
        if (never) return fail(404, { error: "gone", id: "1" });
      },
    });
    // @ts-expect-error 201 is not a success the endpoint declares
    endpoint({
      responses: { 200: Team },
      handler: () => {
        if (never) return ok(201, { id: "t", title: "Core" });
      },
    });
    // @ts-expect-error without a response, a value is not an answer
    endpoint({ handler: () => ({ id: "1" }) });
  }
});

// =============================================================================
// Response headers
// =============================================================================

const Location = z.object({ location: z.string().startsWith("/") });

Deno.test("headers: declared headers are parsed and sent with the answer", async () => {
  const { POST, GET } = createApiHandlers({
    POST: endpoint({
      body: User.omit({ id: true }),
      response: User,
      status: 201,
      responseHeaders: Location,
      handler: (_request, { body }) =>
        withHeaders({ id: "2", ...body }, { location: "/users/2" }),
    }),
    GET: endpoint({
      response: User,
      responses: {
        202: { schema: Team, headers: z.object({ "retry-after": z.number() }) },
        503: {
          schema: z.object({ error: z.string() }),
          headers: z.object({ "retry-after": z.number().int() }),
        },
      },
      handler: (request) => {
        const kind = new URL(request.url).searchParams.get("kind");
        if (kind === "busy") {
          return fail(503, { error: "busy" }, { "retry-after": 30 });
        }
        return ok(202, { id: "t", title: "Core" }, { "retry-after": 5 });
      },
    }),
  });
  const created = await POST(
    new Request("http://x/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Grace", email: "g@x.test" }),
    }),
  );
  assertEquals(created.status, 201);
  assertEquals(created.headers.get("Location"), "/users/2");
  assertEquals(created.headers.get("Content-Type"), "application/json");

  const accepted = await GET(new Request("http://x/users"));
  assertEquals([accepted.status, accepted.headers.get("retry-after")], [
    202,
    "5",
  ]);
  const busy = await GET(new Request("http://x/users?kind=busy"));
  assertEquals([busy.status, busy.headers.get("retry-after")], [503, "30"]);
});

Deno.test("headers: headers the schema rejects, or that are not declared, are not sent", async () => {
  const { GET } = createApiHandlers({
    GET: endpoint({
      response: User,
      responseHeaders: Location,
      responses: { 404: NotFound },
      handler: (request) => {
        const kind = new URL(request.url).searchParams.get("kind");
        // Handlers that bypass their types.
        if (kind === "rejected") {
          return withHeaders(ada, { location: "elsewhere" });
        }
        if (kind === "missing") return ada as never;
        return fail(404, { error: "not_found", id: "1" }, { x: "1" } as never);
      },
    }),
  });
  for (const kind of ["rejected", "missing", "undeclared"]) {
    const { result, errors } = await captureErrors(() =>
      GET(new Request(`http://x/users?kind=${kind}`))
    );
    assertEquals(result.status, 500, kind);
    assertEquals(result.headers.get("location"), null, kind);
    assertEquals(errors.length, 1, kind);
  }
});

Deno.test("headers: a header schema is an object of lower-case names", () => {
  const refused = (def: Record<string, unknown>) => {
    try {
      createApiHandlers({ GET: { handler: () => {}, ...def } });
    } catch (error) {
      return (error as Error).message;
    }
    return undefined;
  };
  assertEquals(
    refused({ responseHeaders: z.object({ Location: z.string() }) }),
    'GET: `responseHeaders` names the header "Location"; header names are written lower-case: "location"',
  );
  assertEquals(
    refused({
      responses: {
        404: { schema: NotFound, headers: z.object({ "X-Trace": z.string() }) },
      },
    }),
    'GET: the headers of 404 names the header "X-Trace"; header names are written lower-case: "x-trace"',
  );
  assertEquals(
    refused({ responseHeaders: z.string() }),
    "GET: `responseHeaders` is not an object schema: the headers it parses to name the headers sent, so a transform is piped into an object (`.pipe(z.object(...))`)",
  );
  // The names sent by a transform are known once it has run.
  assertEquals(
    refused({
      responseHeaders: z.object({ etag: z.string() }).transform((v) => v),
    }),
    "GET: `responseHeaders` is not an object schema: the headers it parses to name the headers sent, so a transform is piped into an object (`.pipe(z.object(...))`)",
  );
  // Wrappers and pipes are looked through to the object the headers are
  // once parsed; its names are the ones checked.
  assertEquals(
    refused({
      responseHeaders: z.object({ etag: z.string() })
        .transform(({ etag }) => ({ ETag: etag }))
        .pipe(z.object({ ETag: z.string() })),
    }),
    'GET: `responseHeaders` names the header "ETag"; header names are written lower-case: "etag"',
  );
  for (
    const schema of [
      z.object({ etag: z.string() }).readonly(),
      z.object({ etag: z.string() }).optional(),
      z.lazy(() => z.object({ etag: z.string() })),
    ]
  ) {
    assertEquals(refused({ responseHeaders: schema }), undefined);
  }
});

Deno.test("headers: a wrapped header schema is parsed as it is declared", async () => {
  const handlers = createApiHandlers({
    // Given in one shape, sent in another.
    GET: endpoint({
      response: User,
      responseHeaders: z.object({ revision: z.number().int() })
        .transform(({ revision }) => ({ etag: `"${revision}"` }))
        .pipe(z.object({ etag: z.string() })),
      handler: () => withHeaders(ada, { revision: 3 }),
    }),
    // Read-only, and the headers left out have a default.
    POST: endpoint({
      response: User,
      status: 201,
      responseHeaders: z.object({ location: z.string() }).readonly()
        .default({ location: "/users/1" }),
      handler: () => ada,
    }),
    // May be left out, and then there are none.
    PUT: endpoint({
      response: User,
      responseHeaders: z.object({ etag: z.string() }).optional(),
      handler: () => ada,
    }),
  });
  const piped = await handlers.GET(new Request("http://x/users/1"));
  assertEquals([piped.status, piped.headers.get("etag")], [200, '"3"']);
  assertEquals(piped.headers.get("revision"), null);
  const created = await handlers.POST(
    new Request("http://x/users", { method: "POST", body: "{}" }),
  );
  assertEquals([created.status, created.headers.get("location")], [
    201,
    "/users/1",
  ]);
  const put = await handlers.PUT(
    new Request("http://x/users/1", { method: "PUT", body: "{}" }),
  );
  assertEquals([put.status, put.headers.get("etag")], [200, null]);
});

Deno.test("headers: a content-type given replaces application/json and is JSON", async () => {
  const Headers = z.object({ "content-type": z.string() });
  const { GET, POST } = createApiHandlers({
    GET: endpoint({
      query: z.object({ type: z.string() }),
      response: User,
      responseHeaders: Headers,
      handler: (_request, { query }) =>
        withHeaders(ada, { "content-type": query.type }),
    }),
    POST: endpoint({
      response: User,
      responses: { 409: { schema: NotFound, headers: Headers } },
      handler: () =>
        fail(409, { error: "not_found", id: "1" }, {
          "content-type": "application/problem+json",
        }),
    }),
  });
  // One header, the one given: not two joined.
  const vendor = await GET(
    new Request("http://x/u?type=application/vnd.user%2Bjson"),
  );
  assertEquals(vendor.headers.get("content-type"), "application/vnd.user+json");
  assertEquals((await vendor.json()).id, ada.id);
  const problem = await POST(new Request("http://x/u", { method: "POST" }));
  assertEquals([problem.status, problem.headers.get("content-type")], [
    409,
    "application/problem+json",
  ]);

  // The body is JSON whatever the header says.
  const { result, errors } = await captureErrors(() =>
    GET(new Request("http://x/u?type=text/html"))
  );
  assertEquals([result.status, result.headers.get("content-type")], [
    500,
    "application/json",
  ]);
  assertEquals(errors.length, 1);
});

Deno.test("headers: a content-type is refused for an answer without a body", () => {
  let refused: string | undefined;
  try {
    createApiHandlers({
      POST: endpoint({
        status: 202,
        responseHeaders: z.object({ "content-type": z.string() }),
        handler: () => withHeaders(undefined, { "content-type": "a/b" }),
      }),
    });
  } catch (error) {
    refused = (error as Error).message;
  }
  assertEquals(
    refused,
    "POST: `responseHeaders` names content-type, and the answer has no body to describe",
  );
});

Deno.test("headers: a required header is required, and an undeclared one refused, at compile time", () => {
  const never = false as boolean;
  if (never) {
    endpoint({
      response: User,
      responseHeaders: Location,
      handler: () => withHeaders(ada, { location: "/users/1" }),
    });
    endpoint({
      response: User,
      responseHeaders: Location,
      // @ts-expect-error `location` is required: a plain value has none
      handler: () => ada,
    });
    endpoint({
      response: User,
      responseHeaders: Location,
      // @ts-expect-error `location` is missing
      handler: () => withHeaders(ada, {}),
    });
    // Headers that are all optional may be left out.
    endpoint({
      response: User,
      responseHeaders: z.object({ etag: z.string().optional() }),
      handler: () => ada,
    });
    endpoint({
      response: User,
      responses: { 404: { schema: NotFound, headers: Location } },
      // @ts-expect-error the 404 declares `location`
      handler: () => fail(404, { error: "not_found", id: "1" }),
    });
    endpoint({
      response: User,
      responses: { 404: NotFound },
      // @ts-expect-error the 404 declares no headers
      handler: () => fail(404, { error: "not_found", id: "1" }, { a: "b" }),
    });
    endpoint({
      response: User,
      responses: { 201: { schema: User, headers: Location } },
      handler: () => ok(201, ada, { location: "/users/1" }),
    });
    endpoint({
      response: User,
      // @ts-expect-error the endpoint declares no response headers
      handler: () => withHeaders(ada, { location: "/users/1" }),
    });
  }
});

Deno.test("headers: a value is written as text; one that has none is a 500", async () => {
  const send = (headers: Record<string, unknown>) => {
    const { GET } = createApiHandlers({
      GET: endpoint({
        response: User,
        responseHeaders: z.object({}).catchall(z.unknown()),
        handler: () => withHeaders(ada, headers as never),
      }),
    });
    return captureErrors(() => GET(new Request("http://x/users")));
  };
  const { result: sent } = await send({
    a: "a\tb c",
    b: 1.5,
    c: true,
    d: 2.0,
    e: 0.000015,
    f: 1e-7,
    g: 1e21,
    h: undefined,
  });
  assertEquals(sent.status, 200);
  assertEquals(
    [..."abcdefg"].map((name) => sent.headers.get(name)),
    ["a\tb c", "1.5", "true", "2", "0.000015", "1e-7", "1e+21"],
  );
  assertEquals(sent.headers.has("h"), false);

  // Not visible ASCII, a line break, whitespace a client would strip, and
  // a value that is not a string, a number or a boolean.
  for (
    const value of [
      "été",
      "€",
      "a\r\nb",
      " a",
      "a\t",
      null,
      [1, 2],
      { a: 1 },
    ]
  ) {
    const { result, errors } = await send({ x: value });
    assertEquals(result.status, 500, JSON.stringify(value));
    assertEquals(result.headers.has("x"), false);
    assertEquals(errors.length, 1);
  }
});

Deno.test("request headers: parsed by lower-case name, typed, and refused with 400", async () => {
  const Headers_ = z.object({
    authorization: z.string().startsWith("Bearer "),
    "idempotency-key": z.uuid().optional(),
    "x-retries": z.coerce.number().int().default(0),
  });
  const { POST } = createApiHandlers({
    POST: endpoint({
      headers: Headers_,
      response: z.object({
        token: z.string(),
        key: z.string().nullable(),
        retries: z.number(),
      }),
      handler: (_request, { headers }) => {
        // Typed by the schema's output.
        const token: string = headers.authorization.slice("Bearer ".length);
        const retries: number = headers["x-retries"];
        return { token, key: headers["idempotency-key"] ?? null, retries };
      },
    }),
  });

  // A name is matched whatever its case on the wire; other headers are
  // not read.
  const accepted = await POST(
    new Request("http://x/", {
      method: "POST",
      headers: { Authorization: "Bearer abc", "X-Retries": "2", Accept: "*/*" },
    }),
  );
  assertEquals(await accepted.json(), { token: "abc", key: null, retries: 2 });

  // A missing header is a 400 that names it, as for the other parts.
  const refused = await POST(new Request("http://x/", { method: "POST" }));
  assertEquals(refused.status, 400);
  const body = await refused.json();
  assertEquals(body.in, "headers");
  assertEquals(
    body.issues.map((issue: { path: unknown[] }) => issue.path),
    [["authorization"]],
  );

  // A value the schema refuses.
  const wrong = await POST(
    new Request("http://x/", {
      method: "POST",
      headers: { authorization: "Bearer abc", "idempotency-key": "nope" },
    }),
  );
  assertEquals([wrong.status, (await wrong.json()).in], [400, "headers"]);
});

Deno.test("request headers: a schema of names that are not lower-case is refused", () => {
  let refused: string | undefined;
  try {
    createApiHandlers({
      GET: endpoint({
        headers: z.object({ Authorization: z.string() }),
        handler: () => {},
      }),
    });
  } catch (error) {
    refused = (error as Error).message;
  }
  assertEquals(
    refused,
    'GET: `headers` names the header "Authorization"; header names are written lower-case: "authorization"',
  );
});

Deno.test("request headers: a header read as a list is refused, and one split by a transform is not", async () => {
  const refusal = (headers: z.ZodType) => {
    try {
      createApiHandlers({ GET: endpoint({ headers, handler: () => {} }) });
    } catch (error) {
      return (error as Error).message;
    }
    return undefined;
  };
  const list =
    'GET: `headers` reads "accept" as a list, and a header is one text value: the values of a header sent several times are joined by commas; split them in a transform (`z.string().transform(...)`)';
  assertEquals(
    refusal(z.object({ accept: z.array(z.string()) })),
    list,
  );
  assertEquals(
    refusal(z.object({ accept: z.array(z.string()).optional() })),
    list,
  );
  assertEquals(
    refusal(z.object({ accept: z.tuple([z.string()]) })),
    list,
  );

  const split = z.object({
    accept: z.string().transform((text) => text.split(/, */)),
  });
  assertEquals(refusal(split), undefined);
  const { GET } = createApiHandlers({
    GET: endpoint({
      headers: split,
      response: z.object({ accept: z.array(z.string()) }),
      handler: (_request, { headers }) => ({ accept: headers.accept }),
    }),
  });
  const request = new Request("http://x/");
  request.headers.append("accept", "a/b");
  request.headers.append("accept", "c/d");
  const answer = await GET(request);
  assertEquals(await answer.json(), { accept: ["a/b", "c/d"] });
});

Deno.test("request headers: an event stream reads them too", async () => {
  const { GET } = createApiHandlers({
    GET: sseEndpoint({
      headers: z.object({ authorization: z.string() }),
      events: { who: z.object({ token: z.string() }) },
      async *handler(_request, { headers }) {
        yield { event: "who", data: { token: headers.authorization } };
      },
    }),
  });
  const stream = await GET(
    new Request("http://x/", { headers: { authorization: "t1" } }),
  );
  assertEquals(await stream.text(), 'event: who\ndata: {"token":"t1"}\n\n');
  const refused = await GET(new Request("http://x/"));
  assertEquals([refused.status, (await refused.json()).in], [400, "headers"]);
});

Deno.test("request headers: an undeclared header is not in the handler's argument, at compile time", () => {
  const never = false as boolean;
  if (never) {
    endpoint({
      headers: z.object({ authorization: z.string() }),
      handler: (_request, { headers }) => {
        // @ts-expect-error `cookie` is not declared
        void headers.cookie;
      },
    });
  }
});

Deno.test("buildHandlers: lazy first-request compilation survives TDZ forward-declared recursive schemas", async () => {
  // Alpha references Beta (via both ES getter and z.lazy) BEFORE Beta is initialized.
  // deno-lint-ignore no-explicit-any
  const Alpha: z.ZodType<any> = z.object({
    name: z.string(),
    get beta() {
      return Beta.optional();
    },
  });
  // deno-lint-ignore no-explicit-any
  const LazyBeta: z.ZodType<any> = z.lazy(() => Beta);

  // Must NOT throw ReferenceError (TDZ) or corrupt Alpha.shape during buildHandlers():
  const { POST } = createApiHandlers({
    POST: endpoint({
      body: Alpha,
      response: z.object({ alpha: Alpha, lazy: LazyBeta }),
      handler: (_request, { body }) => ({
        alpha: { ...body, extra: "stripped" },
        lazy: { count: 7, extra: "stripped" },
      }),
    }),
  });

  // Now initialize Beta after createApiHandlers() returned:
  // deno-lint-ignore no-explicit-any
  const Beta: z.ZodType<any> = z.object({
    count: z.number().int(),
    get alpha() {
      return Alpha.optional();
    },
  });

  const res = await POST(
    new Request("http://x/tdz", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "a", beta: { count: 3, extra: "drop" } }),
    }),
  );
  assertEquals(res.status, 200);
  assertEquals(await res.json(), {
    alpha: { name: "a", beta: { count: 3 } },
    lazy: { count: 7 },
  });
});

Deno.test("SSE: compiled recursive event schemas validate and strip excess keys", async () => {
  // deno-lint-ignore no-explicit-any
  const Node: z.ZodType<any> = z.object({
    id: z.string(),
    children: z.array(z.lazy(() => Node)).default([]),
  });
  const { GET } = createApiHandlers({
    GET: sseEndpoint({
      events: { tree: Node },
      async *handler() {
        yield {
          event: "tree",
          data: {
            id: "r",
            secret: "drop",
            children: [{ id: "c", secret: "x" }],
          },
        };
      },
    }),
  });

  const res = await GET(new Request("http://x/sse"));
  assertEquals(
    await res.text(),
    'event: tree\ndata: {"id":"r","children":[{"id":"c","children":[]}]}\n\n',
  );
});
