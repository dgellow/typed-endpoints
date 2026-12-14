/**
 * One API, two servers, the same tests.
 *
 * The routes of `e2e_tests/fixtures/conformance` are served twice: by their
 * TypeScript handlers, and by FastAPI from the Python module the
 * generator writes for them (`api_generated.py`) with handlers written in
 * Python (`app.py`). `conformance()` registers the tests below against a
 * base URL; they use the TypeScript client generated from the same routes.
 *
 * What is compared across the two is the contract: statuses, bodies,
 * which part of a request failed and where. The wording of a validation
 * message is each validator's own (Zod's, Pydantic's) and is not compared.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import { ClientError, createClient } from "@/client/index.ts";
import { checkResourceLaws, formatResourceLawsReport } from "@/core/laws.ts";

import { type Api, routes } from "../fixtures/conformance/api.generated.ts";
import { handler as note } from "../fixtures/conformance/routes/api/notes/[id].ts";

/** Each type is assignable to the other. */
type Equal<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false;
function assertType<_T extends true>(): void {}

/** An outcome without its headers, to compare with a literal. */
function withoutHeaders<T extends { readonly headers: unknown }>(
  { headers: _, ...rest }: T,
): T extends unknown ? Omit<T, "headers"> : never {
  return rest as never;
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

interface Invalid {
  error: string;
  in: string;
  issues: { path: (string | number)[]; message: string; code: string }[];
}

/**
 * Places where a server is known to answer differently from the
 * TypeScript handlers. Naming one here does not skip its test: the test
 * then asserts the different answer, so the list stays true.
 */
export type Difference =
  /**
   * An encoded slash (`%2F`) in a path is a slash: the path has a segment
   * more, and is another route's or no route's.
   */
  "encoded-slash-is-a-slash";

/** A request a server has to refuse. */
export interface Refusal {
  readonly method: string;
  readonly path: string;
  readonly body?: string | undefined;
  /**
   * Content type of the body; JSON when left out. `null` sends none: the
   * body goes as bytes, to which `fetch()` adds no type of its own.
   */
  readonly type?: string | null | undefined;
  /** Headers sent besides the content type, by name. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

const ODD = {
  type: "memo",
  createdAt: "a",
  created_at: "b",
  "2fa": true,
  pair: ["width", 2.5],
  scores: { first: 1 },
  loose: "x",
  looseOrNull: null,
  version: 2,
  level: "low",
  anything: 1,
  chain: { name: "a", origin: null },
  json: null,
  expr: 1,
};
const SHAPE = {
  shape: { kind: "circle", radius: 1 },
  from: "x",
  meta: { "data-id": "m" },
  note: null,
};
const post = (path: string, body: unknown): Refusal => ({
  method: "POST",
  path,
  body: typeof body === "string" ? body : JSON.stringify(body),
});

/**
 * Requests that are refused, one or several things wrong with each. What
 * the TypeScript handlers answer (status and body) is recorded in
 * `refusals.json`; a server that validates as Zod does answers the same.
 */
export const REFUSALS: readonly Refusal[] = [
  // Several things wrong: every one is reported, in the schema's order.
  post("/api/notes", { title: "", tags: "x", pinned: 1, extra: true }),
  // Nothing there, or not an object.
  post("/api/notes", {}),
  post("/api/notes", []),
  post("/api/notes", "null"),
  post("/api/notes", "{not json"),
  { method: "DELETE", path: "/api/notes/n1" },
  { method: "DELETE", path: "/api/notes/n1", body: '{"reason":""}' },
  { ...post("/api/notes", "a=b"), type: "application/x-www-form-urlencoded" },
  // JSON under a type that is not JSON, or under none: a body is JSON when
  // its Content-Type says so. Without one it is application/octet-stream
  // (RFC 9110, 8.3), not a guess.
  { ...post("/api/notes", { title: "t", tags: [] }), type: "text/plain" },
  { ...post("/api/notes", { title: "t", tags: [] }), type: null },
  // Text that is not the number it should be; blank text is 0.
  { method: "GET", path: "/api/notes?limit=abc&tag=a" },
  { method: "GET", path: "/api/notes?limit=500" },
  { method: "GET", path: "/api/notes?limit=1.5" },
  { method: "GET", path: "/api/notes?limit=" },
  // Lengths, patterns, formats, numbers, null for a value.
  post("/api/edges", {
    short: "abcde",
    digits: "x",
    count: 1.5,
    step: 0.25,
    flag: null,
    when: "yesterday",
    id: "nope",
    email: "nope",
    maybe: 3,
    plain: "3",
  }),
  post("/api/edges", { count: "1", flag: "true", short: 4 }),
  // An integer JavaScript cannot hold exactly.
  post("/api/edges", '{"count":1152921504606846976}'),
  // A union told apart by a field: a wrong field, a variant without its
  // member, no object, no field, a member out of bounds.
  post("/api/shapes", { ...SHAPE, shape: { kind: "triangle" } }),
  post("/api/shapes", { ...SHAPE, shape: { kind: "circle" } }),
  post("/api/shapes", { ...SHAPE, shape: "circle" }),
  post("/api/shapes", { ...SHAPE, shape: { radius: 2 } }),
  post("/api/shapes", { ...SHAPE, shape: { kind: "circle", radius: -1 } }),
  // A literal, a nullable, a missing member of each kind.
  post("/api/shapes", { ...SHAPE, unit: "km", note: 3, meta: {} }),
  post("/api/shapes", { from: "x" }),
  // Tuples, records, unions without a field, constants.
  post("/api/odd", {
    ...ODD,
    version: 3,
    pair: ["a", 1, 2],
    loose: true,
    looseOrNull: true,
  }),
  post("/api/odd", {
    ...ODD,
    pair: ["a"],
    scores: { a: 1.5, b: "x" },
    expr: { op: "neg", of: "two" },
  }),
  // Deep inside a type that refers to itself.
  post("/api/odd", {
    ...ODD,
    chain: { name: "a", origin: null, next: { name: 1 } },
  }),
  post("/api/odd", {}),
  post("/api/trees", { name: "r", children: [{ name: "c" }, 3] }),
  // Headers: one that has to be there and is not; then each one wrong.
  // A header is text, read as a number where its schema asks for one.
  { method: "GET", path: "/api/whoami" },
  {
    method: "GET",
    path: "/api/whoami",
    headers: {
      Authorization: "Basic dTpw",
      "X-Attempt": "0",
      "X-Trace-Id": "nope",
    },
  },
  {
    method: "GET",
    path: "/api/whoami",
    headers: { Authorization: "Bearer t", "X-Attempt": "two" },
  },
];

/** What a server answers to a request it refuses. */
export interface RefusalAnswer {
  readonly request: string;
  readonly status: number;
  readonly body: unknown;
}

/** Send every request of `REFUSALS`; what came back. */
export async function refusals(baseUrl: string): Promise<RefusalAnswer[]> {
  const answers: RefusalAnswer[] = [];
  for (const { method, path, body, type, headers = {} } of REFUSALS) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      ...(body !== undefined && type === null &&
        { body: new TextEncoder().encode(body) }),
      ...(body !== undefined && type !== null && { body }),
      headers: {
        ...headers,
        ...(body !== undefined && type !== null &&
          { "Content-Type": type ?? "application/json" }),
      },
    });
    const sent = type === undefined ? "" : ` (${type ?? "no content type"})`;
    const named = Object.entries(headers).map(([name, value]) =>
      ` ${name}: ${value}`
    ).join(",");
    answers.push({
      request: `${method} ${path}${named}${
        body === undefined ? "" : ` ${body}`
      }${sent}`,
      status: response.status,
      body: await response.json(),
    });
  }
  return answers;
}

/** Where the answers of the TypeScript handlers are recorded. */
export const RECORDED_REFUSALS = new URL("./refusals.json", import.meta.url);

/** What a server under test does not implement, with the reason. */
export interface ConformanceOptions {
  /** The known differences of the server, each with its reason. */
  readonly differences?: Partial<Record<Difference, string>> | undefined;
  /**
   * Set when the generator for the server's language does not generate
   * event streams yet: the three stream tests are not registered. The
   * reason is printed, so a run says what it left out.
   */
  readonly withoutEventStreams?: string | undefined;
}

/**
 * Register the conformance tests against the server at `baseUrl()`.
 *
 * @param label Names the server in the test names.
 * @param baseUrl Where the server listens; read when a test runs.
 * @param options What the server does not implement.
 */
export function conformance(
  label: string,
  baseUrl: () => string,
  options: ConformanceOptions = {},
): void {
  const client = () => createClient<Api>({ baseUrl: baseUrl(), routes });
  const send = (method: string, path: string, body?: string, type?: string) =>
    fetch(`${baseUrl()}${path}`, {
      method,
      ...(body !== undefined && {
        body,
        headers: { "Content-Type": type ?? "application/json" },
      }),
    });
  const test = (name: string, fn: () => Promise<void>) =>
    Deno.test(`${label}: ${name}`, fn);

  const differs = (difference: Difference) =>
    options.differences?.[difference] !== undefined;
  for (const [name, reason] of Object.entries(options.differences ?? {})) {
    console.log(`${label}: known difference "${name}": ${reason}`);
  }

  test("create, retrieve and replace a note", async () => {
    const api = client();
    const created = await api.notes.create({
      title: `first of ${label}`,
      tags: ["a", "b"],
    });
    assertType<
      Equal<
        typeof created,
        {
          title: string;
          tags: string[];
          pinned?: boolean | undefined;
          id: string;
          likes: number;
        }
      >
    >();
    assertEquals(created.title, `first of ${label}`);
    assertEquals(created.likes, 0);
    // A field that was not sent is absent from the answer, not null.
    assertEquals("pinned" in created, false);

    assertEquals(await api.notes.retrieve(created.id), created);

    const replaced = await api.notes.update(created.id, {
      title: "renamed",
      tags: [],
      pinned: true,
    });
    assertEquals(replaced, {
      id: created.id,
      likes: 0,
      title: "renamed",
      tags: [],
      pinned: true,
    });
    assertEquals(await api.notes.retrieve(created.id), replaced);
  });

  test("a created note says where it is", async () => {
    const api = client();
    const created = await api.notes.create.result({
      title: `located on ${label}`,
      tags: [],
    });
    if (!created.ok) throw new Error("the create failed");
    // Typed by the headers the endpoint declares for its 201.
    const location: string = created.headers.location;
    assertEquals(location, `/api/notes/${created.data.id}`);
    const there = await send("GET", location);
    assertEquals(await there.json(), created.data);
  });

  test("a header is written as text, and one that cannot be is a 500", async () => {
    const api = client();
    const echoed = await api.echo.retrieve.result("a/b/c");
    if (!echoed.ok) throw new Error("the echo failed");
    // A number, a fraction and a boolean, as JavaScript writes them; a
    // header left out is not sent.
    assertEquals(
      [
        echoed.headers["x-segments"],
        echoed.headers["x-share"],
        echoed.headers["x-nested"],
        echoed.headers["x-said"],
      ],
      ["3", "0.3333333333333333", "true", undefined],
    );
    const said = await api.echo.retrieve.result("say/hello world");
    if (!said.ok) throw new Error("the echo failed");
    assertEquals(said.headers["x-said"], "hello world");

    // A header carries tab, space and visible ASCII: "été" is refused, not
    // sent in some encoding a client would have to guess.
    const refused = await send("GET", "/api/echo/say/%C3%A9t%C3%A9");
    assertEquals([refused.status, await refused.json()], [500, {
      error: "Internal Server Error",
    }]);
    assertEquals(refused.headers.get("x-said"), null);
    // Nor whitespace at an end, which a client strips (RFC 9110, 5.5).
    const padded = await send("GET", "/api/echo/say/hi%20");
    assertEquals([padded.status, await padded.json()], [500, {
      error: "Internal Server Error",
    }]);
  });

  test("a content-type a handler gives names the JSON its body is", async () => {
    const api = client();
    // Without one, the body is application/json.
    const plain = await send("GET", "/api/echo/a");
    assertEquals(plain.headers.get("content-type"), "application/json");
    await plain.body?.cancel();
    // One given replaces it: one header, not two joined.
    const problem = await send("GET", "/api/echo/as/application/problem+json");
    assertEquals(
      problem.headers.get("content-type"),
      "application/problem+json",
    );
    assertEquals((await problem.json()).segments, [
      "as",
      "application",
      "problem+json",
    ]);
    // The client reads a +json body as JSON (RFC 6839, 3.1).
    const vendor = await api.echo.retrieve.result(
      "as/application/vnd.echo+json; charset=utf-8",
    );
    if (!vendor.ok) throw new Error("the echo failed");
    assertEquals(
      vendor.headers["content-type"],
      "application/vnd.echo+json; charset=utf-8",
    );
    assertEquals(vendor.data.segments.length, 3);
    // The body is JSON whatever the header says: another media type is a
    // 500, and the reason is logged.
    const text = await send("GET", "/api/echo/as/text/plain");
    assertEquals([text.status, await text.json()], [500, {
      error: "Internal Server Error",
    }]);
    assertEquals(text.headers.get("content-type"), "application/json");
  });

  test("a note has an ETag that changes when the note does", async () => {
    const api = client();
    const id = `tagged-${label}`;
    await api.notes.update(id, { title: "tagged", tags: [] });
    const first = await api.notes.retrieve.result(id);
    const again = await api.notes.retrieve.result(id);
    if (!first.ok || !again.ok) throw new Error("the retrieve failed");
    const etag: string = first.headers.etag;
    assert(/^"[!#-~]*"$/.test(etag), etag);
    assertEquals(again.headers.etag, etag);

    await api.notes.likes.create({ params: { id } });
    const liked = await api.notes.retrieve.result(id);
    if (!liked.ok) throw new Error("the retrieve failed");
    assert(liked.headers.etag !== etag, "the ETag did not change");
  });

  test("an upsert answers 201 when it creates and 200 when it replaces", async () => {
    const api = client();
    const id = `upsert-${label}`;
    const body = { title: "first", tags: [] };
    const created = await api.notes.update.result(id, body);
    assertType<Equal<typeof created.status, 200 | 201>>();
    assertEquals(created.ok && created.status, 201);
    const replaced = await api.notes.update.result(id, {
      ...body,
      tags: ["b"],
    });
    assertEquals(replaced.ok && replaced.status, 200);
    if (!replaced.ok) throw new Error("the replace failed");
    assertEquals(replaced.data, { id, likes: 0, title: "first", tags: ["b"] });
    // A plain call resolves with the body of either success.
    assertEquals((await api.notes.update(id, body)).tags, []);
  });

  test("a success has the status the operation sets", async () => {
    const api = client();
    const created = await api.notes.create.result({
      title: `status on ${label}`,
      tags: [],
    });
    assertEquals(created.ok && created.status, 201);
    const id = created.ok ? created.data.id : "";

    // Without a response: 204, no body.
    const liked = await send("POST", `/api/notes/${id}/likes`);
    assertEquals([liked.status, await liked.text()], [204, ""]);
    const result = await api.notes.likes.create.result({
      params: { id },
    });
    assertEquals(withoutHeaders(result), {
      ok: true,
      status: 204,
      data: undefined,
    });
    assertEquals((await api.notes.retrieve(id)).likes, 2);

    const missing = await api.notes.likes.create.result({
      params: { id: "no-such-note" },
    });
    assertEquals(withoutHeaders(missing), {
      ok: false,
      status: 404,
      error: { error: "not_found", id: "no-such-note" },
    });
  });

  test("request headers are read whatever their case, and typed for the call", async () => {
    const api = client();
    // The client requires the header the endpoint requires.
    // @ts-expect-error: `authorization` has to be given.
    await assertRejects(() => api.whoami.list());
    const notText = { authorization: 1 };
    // @ts-expect-error: and it is text.
    await assertRejects(() => api.whoami.list({ headers: notText }));

    // A header left out is its default, or absent.
    assertEquals(
      await api.whoami.list({ headers: { authorization: "Bearer abc" } }),
      { token: "abc", attempt: 1 },
    );
    const traceId = "0b6f3c1e-8d2a-4f5b-9c7e-1a2b3c4d5e6f";
    const given = await api.whoami.list({
      headers: {
        authorization: "Bearer abc.def",
        "x-attempt": 3,
        "x-trace-id": traceId,
      },
    });
    assertType<
      Equal<
        typeof given,
        { token: string; attempt: number; traceId?: string | undefined }
      >
    >();
    assertEquals(given, { token: "abc.def", attempt: 3, traceId });

    // A name is the same name in any case; the number is read from text.
    const response = await fetch(`${baseUrl()}/api/whoami`, {
      headers: { AUTHORIZATION: "Bearer x", "X-ATTEMPT": "0x10" },
    });
    assertEquals([response.status, await response.json()], [200, {
      token: "x",
      attempt: 16,
    }]);
  });

  test("declared errors come back as values, typed by status", async () => {
    const api = client();

    const missing = await api.notes.retrieve.result("no-such-note");
    assertEquals(withoutHeaders(missing), {
      ok: false,
      status: 404,
      error: { error: "not_found", id: "no-such-note" },
    });

    await api.notes.create({ title: `taken on ${label}`, tags: [] });
    const again = await api.notes.create.result({
      title: `taken on ${label}`,
      tags: [],
    });
    assertEquals(withoutHeaders(again), {
      ok: false,
      status: 409,
      error: { error: "conflict", title: `taken on ${label}` },
    });

    // The throwing call throws for the same answer.
    const error = await assertRejects(
      () => api.notes.retrieve("no-such-note"),
      ClientError,
    );
    assertEquals(error.status, 404);
  });

  test("a list is paginated by cursor and filtered by tag", async () => {
    const api = client();
    const tag = `listed-${label}`;
    for (const id of ["l1", "l2", "l3", "l4", "l5"]) {
      await api.notes.update(`${label}-${id}`, {
        title: id,
        tags: id === "l3" ? [tag, "odd"] : [tag],
      });
    }

    // Pages of two, followed by cursor until the server gives none.
    const pages: string[][] = [];
    for await (const page of api.notes.list.pages({ query: { tag: [tag] } })) {
      pages.push(page.items.map((item) => item.title));
    }
    assertEquals(pages, [["l1", "l2"], ["l3", "l4"], ["l5"]]);

    const titles: string[] = [];
    for await (
      const item of api.notes.list.items({ query: { tag: [tag], limit: 4 } })
    ) {
      titles.push(item.title);
    }
    assertEquals(titles, ["l1", "l2", "l3", "l4", "l5"]);

    // Every given tag has to be on the note.
    const odd = await api.notes.list({ query: { tag: [tag, "odd"] } });
    assertEquals(odd.items.map((item) => item.title), ["l3"]);
    // The last page has no cursor: the member is absent.
    assertEquals("cursor" in odd, false);
  });

  test("a request that fails validation is a 400 that names the part and the place", async () => {
    const invalid = async (response: Response) => {
      assertEquals(response.status, 400);
      const body = await response.json() as Invalid;
      assertEquals(typeof body.error, "string");
      return {
        in: body.in,
        paths: body.issues.map((issue) => issue.path.join(".")).sort(),
      };
    };

    // A body with two wrong fields and one missing.
    assertEquals(
      await invalid(
        await send(
          "PUT",
          "/api/notes/v1",
          JSON.stringify({ title: "", tags: ["a", 2] }),
        ),
      ),
      { in: "body", paths: ["tags.1", "title"] },
    );
    assertEquals(
      await invalid(await send("PUT", "/api/notes/v1", JSON.stringify({}))),
      { in: "body", paths: ["tags", "title"] },
    );

    // Types are not coerced in a body: "5" is not a boolean, 5 not a string.
    assertEquals(
      await invalid(
        await send(
          "PUT",
          "/api/notes/v1",
          JSON.stringify({ title: 5, tags: [], pinned: "true" }),
        ),
      ),
      { in: "body", paths: ["pinned", "title"] },
    );

    // A query parameter out of range; in a query, text becomes a number.
    assertEquals(await invalid(await send("GET", "/api/notes?limit=0")), {
      in: "query",
      paths: ["limit"],
    });
    assertEquals((await send("GET", "/api/notes?limit=3")).status, 200);

    // Malformed JSON.
    const malformed = await send("PUT", "/api/notes/v1", "{title:");
    assertEquals(malformed.status, 400);
    assertEquals(await malformed.json(), {
      error: "Invalid JSON body",
      in: "json",
      issues: [],
    });

    // Nothing was stored by any of them.
    assertEquals((await send("GET", "/api/notes/v1")).status, 404);
  });

  test("a DELETE carries a body, which is validated", async () => {
    const api = client();
    await api.notes.update(`${label}-d1`, { title: "to delete", tags: [] });

    const short = await assertRejects(
      () => api.notes.delete(`${label}-d1`, { reason: "no" }),
      ClientError,
    );
    assertEquals(short.status, 400);
    assertEquals((short.body as Invalid).in, "body");

    assertEquals(
      await api.notes.delete(`${label}-d1`, { reason: "obsolete" }),
      { deleted: true, reason: "obsolete" },
    );
    const gone = await api.notes.delete.result(`${label}-d1`, {
      reason: "obsolete",
    });
    assertEquals(withoutHeaders(gone), {
      ok: false,
      status: 404,
      error: { error: "not_found", id: `${label}-d1` },
    });
  });

  test("a catch-all parameter keeps its slashes", async () => {
    const api = client();
    assertEquals(await api.echo.retrieve("docs/guide/intro.md"), {
      path: "docs/guide/intro.md",
      segments: ["docs", "guide", "intro.md"],
    });
  });

  test("unions, defaults, nulls and names Python cannot spell cross unchanged", async () => {
    const api = client();
    const circle = await api.shapes.create({
      shape: { kind: "circle", radius: 2 },
      from: "sketch",
      meta: { "data-id": "m1" },
      note: null,
    });
    assertEquals(circle, {
      area: 12,
      kind: "circle",
      from: "sketch",
      meta: { "data-id": "m1" },
      // The default of a field that was left out.
      unit: "mm",
      // Null where the schema allows null.
      note: null,
    });

    const rect = await api.shapes.create({
      shape: { kind: "rect", width: 2, height: 2.5 },
      from: "plan",
      meta: { "data-id": "m2", class: "wide" },
      unit: "cm",
      note: "checked",
    });
    assertEquals(rect, {
      area: 5,
      kind: "rect",
      from: "plan",
      meta: { "data-id": "m2", class: "wide" },
      unit: "cm",
      note: "checked",
    });

    // A member of the union that is neither variant, and a variant
    // without its field.
    for (
      const shape of [{ kind: "triangle", side: 1 }, { kind: "circle" }]
    ) {
      const response = await send(
        "POST",
        "/api/shapes",
        JSON.stringify({
          shape,
          from: "x",
          meta: { "data-id": "m" },
          note: null,
        }),
      );
      assertEquals(response.status, 400);
      const body = await response.json() as Invalid;
      assertEquals(body.in, "body");
      assert(
        body.issues.every((issue) => issue.path[0] === "shape"),
        JSON.stringify(body.issues),
      );
    }
  });

  test("a schema that refers to itself", async () => {
    const api = client();
    const leaf = (name: string) => ({ name, children: [] });
    const root = {
      name: "root",
      children: [leaf("a"), { name: "b", children: [leaf("c")] }],
    };
    assertEquals(await api.trees.create(root), { depth: 3, root });

    // Checked at every level.
    const response = await send(
      "POST",
      "/api/trees",
      JSON.stringify({
        name: "root",
        children: [{ name: "b", children: [{ name: 7, children: [] }] }],
      }),
    );
    assertEquals(response.status, 400);
    const body = await response.json() as Invalid;
    assertEquals(body.issues.map((issue) => issue.path), [
      ["children", 0, "children", 0, "name"],
    ]);
  });

  test("a body nested deeper than the server reads is refused as one it cannot read", async () => {
    // Each server reads JSON to a depth of its own (the JavaScript stack,
    // Python's recursion limit, serde_json's 128 levels), far below this
    // one. Past it, the body is one the server cannot read: a 400, as a
    // parser with a nesting limit refuses it (RFC 8259, 9), not a 500.
    let tree = '{"name":"leaf","children":[]}';
    for (let level = 1; level < 10_000; level++) {
      tree = `{"name":"n","children":[${tree}]}`;
    }
    const response = await send("POST", "/api/trees", tree);
    assertEquals([response.status, await response.json()], [400, {
      error: "Invalid JSON body",
      in: "json",
      issues: [],
    }]);
  });

  test("shapes another language has to find a way to say", async () => {
    const api = client();
    const odd = {
      type: "memo",
      createdAt: "2026-11-14",
      created_at: "2026-11-13",
      "2fa": true,
      pair: ["width", 2.5] as [string, number],
      scores: { first: 1, second: 2 },
      loose: ["a", "b"] as string | number | string[],
      looseOrNull: null as string | number | null,
      version: 2 as const,
      level: "very-high" as const,
      anything: { nested: [1, "two", null] } as unknown,
      chain: {
        name: "a",
        origin: null,
        next: { name: "b", origin: { name: "c", origin: null } },
      },
      json: { list: [1, "two", null, { deep: [true] }] } as Json,
      expr: {
        op: "add" as const,
        args: [1, { op: "neg" as const, of: 2 }],
      },
    };
    // The default arrives; nothing else is added and nothing is lost.
    assertEquals(await api.odd.create(odd), { ...odd, limit: null });

    // Every member of a union without a field to tell them apart.
    for (const loose of ["text", 4.5, 3]) {
      const answer = await api.odd.create({
        ...odd,
        loose,
        looseOrNull: loose,
        anything: loose,
        limit: 7,
      });
      assertEquals(
        [answer.loose, answer.looseOrNull, answer.anything, answer.limit],
        [loose, loose, loose, 7],
      );
    }

    // A null that is there is a value; a field that is not there is not.
    const withNull = await api.odd.create({ ...odd, jsonIfAny: null });
    assertEquals("jsonIfAny" in withNull && withNull.jsonIfAny, null);
    assertEquals("jsonIfAny" in await api.odd.create(odd), false);

    // What the types of a language may not say is still refused.
    const refusals: [Record<string, unknown>, (string | number)[]][] = [
      [{ expr: { op: "neg", of: "two" } }, ["expr"]],
      [{ version: 3 }, ["version"]],
      [{ pair: ["width", "wide"] }, ["pair", 1]],
      [{ scores: { first: 1.5 } }, ["scores", "first"]],
      [{ loose: true }, ["loose"]],
      [{ created_at: 1 }, ["created_at"]],
      [{ "2fa": "yes" }, ["2fa"]],
      [
        { chain: { name: "a", origin: null, next: { name: "b" } } },
        ["chain", "next", "origin"],
      ],
    ];
    for (const [change, path] of refusals) {
      const response = await send(
        "POST",
        "/api/odd",
        JSON.stringify({ ...odd, ...change }),
      );
      assertEquals(response.status, 400, JSON.stringify(change));
      const body = await response.json() as Invalid;
      const paths = body.issues.map((issue) => issue.path);
      // Also for a union: one issue, at the union.
      assertEquals(paths, [path], JSON.stringify(body.issues));
    }
  });

  test("a handler that fails outside the contract is a 500 that does not say why", async () => {
    const response = await send("GET", "/api/echo/fail");
    assertEquals(response.status, 500);
    // The cause is for the log, not for the client.
    const text = await response.text();
    assert(!text.includes("backend"), text);
    // Not asserted: the shape of the body. Measured on 2026-11-14 it is
    // plain text from the TypeScript handlers (the error is thrown to
    // whatever serves them) and from FastAPI, and JSON from axum.

    // The server goes on answering.
    const after = await send("GET", "/api/echo/a/b");
    assertEquals(after.status, 200);
    assertEquals((await after.json()).segments, ["a", "b"]);
  });

  test("a deeply nested value is checked in time that grows with its size", async () => {
    // A union that refers to itself, 40 levels deep. A checker that tries
    // each alternative and then checks the one that fits again doubles
    // its work at every level.
    const nest = (depth: number, wrap: (inner: unknown) => unknown) => {
      let value: unknown = 1;
      for (let i = 0; i < depth; i++) value = wrap(value);
      return value;
    };
    const bodies = [
      { ...ODD, json: nest(40, (inner) => [inner]) },
      { ...ODD, json: nest(40, (inner) => ({ a: inner })) },
      { ...ODD, expr: nest(40, (inner) => ({ op: "neg", of: inner })) },
    ];
    for (const body of bodies) {
      const started = performance.now();
      const response = await fetch(`${baseUrl()}/api/odd`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await response.text();
      const elapsed = performance.now() - started;
      assertEquals(response.status, 200, text);
      assert(elapsed < 2_000, `took ${Math.round(elapsed)} ms`);
    }
  });

  test("a refusal says what the TypeScript handlers say, word for word", async () => {
    const recorded = JSON.parse(
      await Deno.readTextFile(RECORDED_REFUSALS),
    ) as RefusalAnswer[];
    const answers = await refusals(baseUrl());
    assertEquals(answers.length, recorded.length);

    for (const [i, answer] of answers.entries()) {
      assertEquals(answer, recorded[i], answer.request);
    }
  });

  /** POST one field to /api/edges; the status, and what came back. */
  const edge = async (body: unknown, type?: string) => {
    const response = await send(
      "POST",
      "/api/edges",
      typeof body === "string" ? body : JSON.stringify(body),
      type,
    );
    const answer = await response.json() as
      & Invalid
      & {
        received?: string[] | undefined;
        maybe?: string | null | undefined;
        count?: number | undefined;
      };
    return {
      status: response.status,
      answer,
      paths: (answer.issues ?? []).map((issue) => issue.path.join(".")),
    };
  };
  const accepted = async (body: unknown) =>
    assertEquals((await edge(body)).status, 200, JSON.stringify(body));
  const refused = async (body: unknown, path: string) => {
    const result = await edge(body);
    assertEquals(result.status, 400, JSON.stringify(body));
    assertEquals(result.answer.in, "body");
    assertEquals(result.paths, [path], JSON.stringify(body));
  };

  test("edge: a string's length is counted in code points", async () => {
    // Measured, not assumed: Zod counts code points, as JSON Schema does.
    // An emoji is one code point and two UTF-16 code units, so four of
    // them have the JavaScript `length` 8 and fit `max(4)`.
    const emoji = (count: number) => "\u{1F600}".repeat(count);
    await accepted({ short: "abcd" });
    await accepted({ short: emoji(4) });
    await refused({ short: "abcde" }, "short");
    await refused({ short: emoji(5) }, "short");
    // A letter and a combining accent are two code points.
    await accepted({ short: "e\u0301e\u0301" });
    await refused({ short: "e\u0301e\u0301e\u0301" }, "short");
  });

  test("edge: a pattern is a JavaScript pattern", async () => {
    await accepted({ digits: "2026" });
    await refused({ digits: "20x6" }, "digits");
    // An Arabic-Indic digit is not 0-9.
    await refused({ digits: "\u0663" }, "digits");
    // So it is in the complement, also when that is written in a class.
    await refused({ plain: "a3" }, "plain");
    await accepted({ plain: "\u0663" });

    // A lookahead: any word that does not begin with "admin".
    await accepted({ word: "ada" });
    await refused({ word: "administrator" }, "word");
  });

  test("edge: a pattern ends where the text ends", async () => {
    // In JavaScript `$` is the end of the text. In some engines it is
    // also before a line break that ends the text.
    await accepted({ digits: "123" });
    await refused({ digits: "123\n" }, "digits");
    await refused({ email: "a@b.co\n" }, "email");
    await refused({ when: "2026-11-14T10:00:00Z\n" }, "when");
    // `\w` is a letter of ASCII, a digit or an underscore.
    await accepted({ word: "cafe_1" });
    await refused({ word: "caf\u00e9" }, "word");
  });

  test("edge: numbers are JavaScript numbers", async () => {
    // 2.0 is an integer; the handler sees 2.
    const whole = await edge(JSON.parse('{"count": 2}'));
    assertEquals(whole.answer.count, 2);
    const written = await send("POST", "/api/edges", '{"count": 2.0}');
    assertEquals(written.status, 200);
    assertEquals((await written.json()).count, 2);
    await refused({ count: 2.5 }, "count");

    // Also where the schema names the number: 2.0 is the constant 2.
    const constant = await send(
      "POST",
      "/api/odd",
      JSON.stringify(ODD).replace('"version":2', '"version":2.0'),
    );
    assertEquals(constant.status, 200, "version: 2.0");
    await constant.body?.cancel();

    // The largest integer a number holds exactly is the bound of every
    // int. As a bound a schema's author wrote for a number, it is a
    // bound of a number, and the issue says so.
    await accepted({ huge: 2.5 });
    const huge = await send("POST", "/api/edges", '{"huge": 1e300}');
    assertEquals(huge.status, 400);
    const [issue] = (await huge.json() as Invalid).issues;
    assertEquals(issue!.path, ["huge"]);
    assertEquals(
      issue!.message,
      "Too big: expected number to be <=9007199254740991",
    );

    // A number JSON does not have is not a number of a body: neither the
    // words some parsers read, nor a literal too large to be one.
    for (const number of ["-Infinity", "NaN", "1e999"]) {
      const response = await send("POST", "/api/edges", `{"huge": ${number}}`);
      assertEquals(response.status, 400, number);
      await response.body?.cancel();
    }

    // A multiple of 0.1, whatever binary floating point makes of it.
    await accepted({ step: 0.3 });
    await accepted({ step: 1.1 });
    await accepted({ step: 0.5 });
    await refused({ step: 0.35 }, "step");
  });

  test("edge: absent, null and a value are three things", async () => {
    const absent = await edge({});
    assertEquals(absent.answer.received, []);
    assertEquals("maybe" in absent.answer, false);

    const nothing = await edge({ maybe: null });
    assertEquals(nothing.answer.received, ["maybe"]);
    assertEquals(nothing.answer.maybe, null);

    const something = await edge({ maybe: "x" });
    assertEquals(something.answer.received, ["maybe"]);
    assertEquals(something.answer.maybe, "x");

    // Optional is not nullable.
    await refused({ flag: null }, "flag");
    // A member the schema does not name is dropped, not refused.
    const extra = await edge({ flag: true, extra: 1 });
    assertEquals(extra.status, 200);
    assertEquals(extra.answer.received, ["flag"]);
  });

  test("edge: string formats", async () => {
    await accepted({ when: "2026-01-01T12:30:00Z" });
    await accepted({ when: "2026-01-01T12:30:00.123Z" });
    await refused({ when: "2026-01-01" }, "when");
    await refused({ when: "2026-01-01 12:30:00" }, "when");

    await accepted({ id: "f47ac10b-58cc-4372-a567-0e02b2c3d479" });
    await refused({ id: "f47ac10b58cc4372a5670e02b2c3d479" }, "id");

    await accepted({ email: "ada@example.test" });
    await refused({ email: "ada@" }, "email");
  });

  test("edge: a scalar query parameter given twice", async () => {
    const response = await send("GET", "/api/notes?limit=1&limit=2");
    assertEquals(response.status, 400);
    const body = await response.json() as Invalid;
    assertEquals(body.in, "query");
    assertEquals(body.issues.map((issue) => issue.path), [["limit"]]);
  });

  test("edge: a list in a query", async () => {
    const labels = async (query: string) => {
      const response = await send("GET", `/api/edges${query}`);
      assertEquals(response.status, 200, query);
      return (await response.json()).labels;
    };
    assertEquals(await labels("?label=a&label=b"), ["a", "b"]);
    // One occurrence is a list of one. None, of a list that has to be
    // there, is an empty list: a query cannot say that otherwise.
    assertEquals(await labels("?label=a"), ["a"]);
    assertEquals(await labels(""), []);
  });

  test("edge: text is read as a number the way JavaScript reads it", async () => {
    /** The status for `?limit=`, and what is wrong with it. */
    const limit = async (text: string) => {
      const response = await send("GET", `/api/notes?limit=${text}`);
      if (response.status === 200) {
        await response.body?.cancel();
        return [];
      }
      assertEquals(response.status, 400, text);
      const body = await response.json() as Invalid;
      assertEquals(body.in, "query", text);
      return body.issues.map((issue) => issue.message);
    };

    // Another base, an exponent, no digit before or after the point, a sign.
    for (const text of ["0x10", "0b11", "1e1", ".5e1", "5.", "%2B5"]) {
      assertEquals(await limit(text), [], text);
    }
    // Blank text is 0.
    assertEquals(await limit("%20"), ["Too small: expected number to be >=1"]);
    // What other languages read as a number, and JavaScript does not.
    for (const text of ["abc", "1_0", "%D9%A1", "0x", "-0x1", "infinity"]) {
      assertEquals(
        await limit(text),
        ["Invalid input: expected number, received NaN"],
        text,
      );
    }
    // Infinity, and a number too large to be one, are refused by name.
    for (
      const [text, received] of [
        ["Infinity", "Infinity"],
        ["%2BInfinity", "Infinity"],
        ["-Infinity", "-Infinity"],
        ["1e999", "Infinity"],
      ] as const
    ) {
      assertEquals(
        await limit(text),
        [`Invalid input: expected number, received ${received}`],
        text,
      );
    }
    // An integer is one a JavaScript number holds exactly: said before
    // the bound the schema states.
    assertEquals(await limit("9007199254740993"), [
      "Too big: expected int to be <=9007199254740991",
      "Too big: expected number to be <=100",
    ]);
  });

  /**
   * Send a GET with these header lines as they are, which `fetch()` would
   * not: it joins the values of one name before it sends them, and sends
   * text only. The status and the body of the answer.
   */
  const sendHeaderLines = async (path: string, lines: Uint8Array[]) => {
    const { hostname, port } = new URL(baseUrl());
    const connection = await Deno.connect({ hostname, port: Number(port) });
    const text = (line: string) => new TextEncoder().encode(line);
    const request = [
      text(`GET ${path} HTTP/1.1\r\nHost: ${hostname}\r\n`),
      text("Connection: close\r\n"),
      ...lines.flatMap((line) => [line, text("\r\n")]),
      text("\r\n"),
    ];
    await connection.write(
      new Uint8Array(request.flatMap((bytes) => [...bytes])),
    );
    const answer = new TextDecoder().decode(
      await new Response(connection.readable).arrayBuffer(),
    );
    const [head = "", body = ""] = answer.split("\r\n\r\n", 2);
    return [Number(head.split(" ")[1]), JSON.parse(body)];
  };

  test("edge: a header sent twice is one, its values joined by commas", async () => {
    const line = (text: string) => new TextEncoder().encode(text);
    // "2, 3", which is not a number.
    assertEquals(
      await sendHeaderLines("/api/whoami", [
        line("Authorization: Bearer t"),
        line("X-Attempt: 2"),
        line("X-Attempt: 3"),
      ]),
      [400, {
        error:
          "Header validation error: x-attempt: Invalid input: expected number, received NaN",
        in: "headers",
        issues: [{
          path: ["x-attempt"],
          message: "Invalid input: expected number, received NaN",
          code: "invalid_type",
        }],
      }],
    );
  });

  test("edge: a byte of a header that is not ASCII is the character of its number", async () => {
    // As fetch's `Headers` read it (isomorphic decode): 0xE9 is "é", not
    // the start of a UTF-8 sequence.
    const value = new Uint8Array([
      ...new TextEncoder().encode("Authorization: Bearer caf"),
      0xe9,
    ]);
    assertEquals(await sendHeaderLines("/api/whoami", [value]), [200, {
      token: "café",
      attempt: 1,
    }]);
  });

  test("edge: a path that cannot be decoded is refused", async () => {
    // Not UTF-8 once decoded, and a percent sign that starts no escape.
    for (const id of ["%FF", "%E0%A4%A", "%zz", "%"]) {
      const response = await send("GET", `/api/notes/${id}`);
      assertEquals(response.status, 400);
      // JSON, as every refusal is.
      assertEquals(await response.json(), { error: "Malformed URL path" });
    }
  });

  test("edge: an encoded slash is part of a path parameter", async () => {
    const response = await send("GET", "/api/notes/a%2Fb");
    assertEquals(response.status, 404);
    const body = await response.json();
    if (differs("encoded-slash-is-a-slash")) {
      // No route has that many segments: the handler is not reached.
      assertEquals(body.error === "not_found", false, JSON.stringify(body));
    } else {
      // The handler looked for that note.
      assertEquals(body, { error: "not_found", id: "a/b" });
    }
  });

  test("edge: what counts as a JSON body", async () => {
    // JSON is read under a JSON media type: application/json, with
    // parameters, in any case; a +json subtype.
    for (
      const type of [
        "application/json",
        "Application/JSON; charset=utf-8",
        "application/merge-patch+json",
      ]
    ) {
      const json = await edge('{"flag": true}', type);
      assertEquals(json.status, 200, type);
    }

    // Under any other type it is refused by its type, without being read:
    // the three types a page on another origin can send without a CORS
    // preflight among them.
    for (
      const type of [
        "text/plain;charset=UTF-8",
        "application/x-www-form-urlencoded",
        "multipart/form-data; boundary=x",
        "image/png",
      ]
    ) {
      const refused = await send("POST", "/api/edges", '{"flag": true}', type);
      assertEquals([refused.status, await refused.json()], [415, {
        error: `Unsupported content type "${type}": the body has to be JSON`,
        in: "content-type",
        issues: [],
      }], type);
    }

    // Without a type, a body is application/octet-stream (RFC 9110, 8.3).
    const untyped = await fetch(`${baseUrl()}/api/edges`, {
      method: "POST",
      body: new TextEncoder().encode('{"flag": true}'),
    });
    assertEquals([untyped.status, await untyped.json()], [415, {
      error: "No content type: the body has to be JSON",
      in: "content-type",
      issues: [],
    }]);

    // No body at all: a missing value, reported at the root.
    const empty = await fetch(`${baseUrl()}/api/edges`, { method: "POST" });
    assertEquals(empty.status, 400);
    const body = await empty.json() as Invalid;
    assertEquals(body.in, "body");
    assertEquals(body.issues.map((issue) => issue.path), [[]]);
  });

  if (options.withoutEventStreams !== undefined) {
    console.log(
      `${label}: event stream tests not run: ${options.withoutEventStreams}`,
    );
  } else {
    eventStreams();
  }

  function eventStreams(): void {
    test("an event stream: typed events, in order, in the same frames", async () => {
      const api = client();
      const seen: unknown[] = [];
      for await (const event of api.ticks.subscribe({ query: { count: 2 } })) {
        seen.push([event.event, event.data, event.id]);
        if (event.event === "tick") {
          assertType<Equal<typeof event.data, { n: number }>>();
        }
      }
      assertEquals(seen, [
        ["tick", { n: 0 }, "0"],
        ["tick", { n: 1 }, "1"],
        ["done", { total: 2 }, undefined],
      ]);

      // Byte for byte what is on the wire.
      const response = await send("GET", "/api/ticks?count=2");
      assertEquals(response.status, 200);
      assertEquals(
        response.headers.get("content-type")?.split(";")[0],
        "text/event-stream",
      );
      assertEquals(
        await response.text(),
        'event: tick\nid: 0\ndata: {"n":0}\n\n' +
          'event: tick\nid: 1\ndata: {"n":1}\n\n' +
          'event: done\ndata: {"total":2}\n\n',
      );

      // The query is validated before the stream begins.
      const invalid = await send("GET", "/api/ticks?count=-1");
      assertEquals(invalid.status, 400);
      assertEquals((await invalid.json() as Invalid).in, "query");
    });

    test("an event stream that fails says so, and the client resumes after the event it has", async () => {
      const api = client();
      const seen: number[] = [];
      for await (
        const event of api.ticks.subscribe({
          query: { count: 4, failAt: 2 },
          reconnectDelay: 5,
        })
      ) {
        if (event.event === "tick") seen.push(event.data.n);
      }
      // The first connection failed before tick 2; the second was asked
      // for with Last-Event-ID: 1 and continued from there.
      assertEquals(seen, [0, 1, 2, 3]);

      // On the wire: the events before the failure, then the comment.
      const failed = await send("GET", "/api/ticks?count=4&failAt=1");
      assertEquals(
        await failed.text(),
        'event: tick\nid: 0\ndata: {"n":0}\n\n: error\n\n',
      );

      // An event its schema rejects is a failure too, and is never sent.
      const bad = await send("GET", "/api/ticks?count=4&badAt=1");
      assertEquals(
        await bad.text(),
        'event: tick\nid: 0\ndata: {"n":0}\n\n: error\n\n',
      );
    });

    test("an event stream asked to resume after an id it never gave", async () => {
      // The header is the client's: a handler does not fail on it.
      const response = await fetch(`${baseUrl()}/api/ticks?count=2`, {
        headers: { "Last-Event-ID": "not-a-number" },
      });
      assertEquals(response.status, 200);
      assertEquals(await response.text(), 'event: done\ndata: {"total":2}\n\n');
    });

    test("an event stream that is silent is kept alive with comments", async () => {
      const response = await send("GET", "/api/ticks?count=1&pause=150");
      const text = await response.text();
      const comments = text.split(": keep-alive\n\n").length - 1;
      assert(comments >= 1, `no keep-alive comment in ${JSON.stringify(text)}`);
      assertEquals(
        text.replaceAll(": keep-alive\n\n", ""),
        'event: tick\nid: 0\ndata: {"n":0}\n\nevent: done\ndata: {"total":1}\n\n',
      );
    });
  }

  test("the note is a lawful resource", async () => {
    const url = `${baseUrl()}/api/notes/${label}-lawful`;
    const created = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "lawful", tags: ["x"] }),
    });
    // A PUT that creates the note is a 201, one that replaces it a 200.
    assertEquals(created.status, 201);
    await created.body?.cancel();

    // Generated bodies, GET and PUT: the four lens laws hold.
    const report = await checkResourceLaws(note, { url, runs: 10 });
    assertEquals(report.ok, true, formatResourceLawsReport(report));
  });
}
