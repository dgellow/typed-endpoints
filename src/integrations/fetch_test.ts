/**
 * Plain fetch integration (`@dgellow/typed-endpoints/fetch`) and behaviour
 * shared across all integrations (`fresh` and `fetch`).
 */

import { assertEquals, assertRejects } from "@std/assert";
import type { Context } from "@fresh/core";
import { z } from "zod";

import * as core from "../core/handlers.ts";
import * as fetchRoutes from "./fetch.ts";
import * as fresh from "./fresh.ts";

const FIXTURES = new URL("./fixtures", import.meta.url).pathname;

function json(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

// =============================================================================
// Plain fetch: (request, params) and a router
// =============================================================================

Deno.test("fetch: createRouter matches static segments before parameters before catch-alls", async () => {
  const which = (name: string) => ({
    GET: (_request: Request, params?: fetchRoutes.RouteParams) =>
      Response.json({ name, params }),
  });
  const router = fetchRoutes.createRouter({
    "/files/[...path]": which("files"),
    "/users/[id]": which("user"),
    "/users/me": which("me"),
    "/users/:id/posts/:postId": which("post"),
    "/": which("root"),
    "/assets/*": which("assets"),
  });
  const at = async (path: string) =>
    await (await router(new Request(`http://x${path}`))).json();

  assertEquals(await at("/users/me"), { name: "me", params: {} });
  assertEquals(await at("/users/7"), { name: "user", params: { id: "7" } });
  assertEquals(await at("/users/7/posts/9"), {
    name: "post",
    params: { id: "7", postId: "9" },
  });
  assertEquals(await at("/files/a/b/c.txt"), {
    name: "files",
    params: { path: "a/b/c.txt" },
  });
  assertEquals(await at("/assets/img/logo.png"), {
    name: "assets",
    params: { rest: "img/logo.png" },
  });
  assertEquals(await at("/"), { name: "root", params: {} });
  // Values are URL-decoded.
  assertEquals(await at("/users/a%20b"), {
    name: "user",
    params: { id: "a b" },
  });
});

Deno.test("fetch: createRouter answers 404, 405 and a custom notFound", async () => {
  const router = fetchRoutes.createRouter({
    "/users": { GET: () => new Response("ok"), POST: () => new Response("ok") },
  });

  const missing = await router(new Request("http://x/nope"));
  assertEquals(missing.status, 404);
  assertEquals(await missing.json(), { error: "Not found" });

  const wrongMethod = await router(
    new Request("http://x/users", { method: "DELETE" }),
  );
  assertEquals(wrongMethod.status, 405);
  assertEquals(wrongMethod.headers.get("Allow"), "GET, POST");

  // A longer path is not a match for a shorter route.
  assertEquals((await router(new Request("http://x/users/1"))).status, 404);

  const custom = fetchRoutes.createRouter({}, {
    notFound: () => new Response("custom", { status: 418 }),
  });
  assertEquals((await custom(new Request("http://x/x"))).status, 418);
});

Deno.test("fetch: createRouter takes what createApiHandlers returns", async () => {
  const handlers = fetchRoutes.createApiHandlers({
    GET: fetchRoutes.endpoint({
      params: z.object({ id: z.string() }),
      response: z.object({ id: z.string() }),
      handler: (_request, { params }) => ({ id: params.id }),
    }),
  });
  // The handlers carry the route's definition; the router takes them as
  // they are, next to handlers written by hand.
  const router = fetchRoutes.createRouter({
    "/users/[id]": handlers,
    "/ping": { GET: () => new Response("pong") },
  });

  const found = await router(new Request("http://x/users/7"));
  assertEquals(await found.json(), { id: "7" });

  // `Allow` lists methods, also for a route object whose definition is an
  // ordinary, enumerable property.
  const visible = { GET: handlers.GET, __apiDef: handlers.__apiDef };
  const other = fetchRoutes.createRouter({ "/users/[id]": visible });
  const refused = await other(
    new Request("http://x/users/7", { method: "DELETE" }),
  );
  assertEquals(refused.status, 405);
  assertEquals(refused.headers.get("Allow"), "GET");

  fetchRoutes.createRouter({
    // @ts-expect-error a route's members are handlers by HTTP method
    "/users": { GET: "not a handler" },
  });
});

Deno.test("fetch: fileRouter serves a directory of route files", async () => {
  const router = await fetchRoutes.fileRouter(`${FIXTURES}/fetch/routes`);
  const get = (path: string) => router(new Request(`http://x${path}`));

  assertEquals(await (await get("/api/users/2")).json(), {
    id: "2",
    name: "Grace",
  });
  assertEquals(await (await get("/api/users/me")).json(), { id: "me" });
  assertEquals((await get("/api/users/abc")).status, 400);
  assertEquals(await (await get("/api/files/docs/a.md")).json(), {
    path: "docs/a.md",
  });

  const created = await router(
    new Request("http://x/api/users", json("POST", { name: "Edsger" })),
  );
  assertEquals(await created.json(), { id: "3", name: "Edsger" });

  await assertRejects(() => fetchRoutes.fileRouter("no/such/routes"));
});

Deno.test("fetch: a real server with Deno.serve", async () => {
  const controller = new AbortController();
  const server = Deno.serve(
    { port: 0, signal: controller.signal, onListen: () => {} },
    await fetchRoutes.fileRouter(`${FIXTURES}/fetch/routes`),
  );
  try {
    const response = await fetch(
      `http://localhost:${server.addr.port}/api/users/1`,
    );
    assertEquals(await response.json(), { id: "1", name: "Ada" });
  } finally {
    controller.abort();
    await server.finished;
  }
});

// =============================================================================
// Shared behaviour
// =============================================================================

Deno.test("every integration exports the ok(), fail(), Success and Failure of the core", () => {
  const integrations = {
    fetchRoutes,
    fresh,
  };
  for (const [name, integration] of Object.entries(integrations)) {
    assertEquals(integration.fail, core.fail, name);
    assertEquals(integration.Failure, core.Failure, name);
    assertEquals(integration.ok, core.ok, name);
    assertEquals(integration.Success, core.Success, name);
  }
});

Deno.test("every integration streams server-sent events", async () => {
  const events = { tick: z.object({ n: z.number() }) };
  async function* ticks() {
    yield { event: "tick" as const, data: { n: 1 } };
  }
  const request = new Request("http://x/ticks");
  const expected = 'event: tick\ndata: {"n":1}\n\n';
  const freshCtx = {
    req: request,
    params: {},
    state: {},
  } as unknown as Context<unknown>;

  const responses = [
    await fresh.createApiHandlers({
      GET: fresh.sseEndpoint({ events, handler: ticks }),
    }).GET(freshCtx),
    await fetchRoutes.createApiHandlers({
      GET: fetchRoutes.sseEndpoint({ events, handler: ticks }),
    }).GET(request),
  ];

  for (const response of responses) {
    assertEquals(response.headers.get("Content-Type"), "text/event-stream");
    assertEquals(await response.text(), expected);
  }
});
