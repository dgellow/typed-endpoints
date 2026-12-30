import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { filePathToOpenApiPath, generateOpenApiSpec } from "./openapi.ts";

// filePathToOpenApiPath tests

Deno.test("filePathToOpenApiPath basic conversion", () => {
  assertEquals(filePathToOpenApiPath("routes/api/users.ts"), "/api/users");
});

Deno.test("filePathToOpenApiPath handles .tsx extension", () => {
  assertEquals(filePathToOpenApiPath("routes/api/users.tsx"), "/api/users");
});

Deno.test("filePathToOpenApiPath handles [param]", () => {
  assertEquals(
    filePathToOpenApiPath("routes/api/users/[id].ts"),
    "/api/users/{id}",
  );
});

Deno.test("filePathToOpenApiPath handles [...param] (catch-all)", () => {
  assertEquals(
    filePathToOpenApiPath("routes/api/files/[...path].ts"),
    "/api/files/{path}",
  );
});

Deno.test("filePathToOpenApiPath handles index files", () => {
  assertEquals(
    filePathToOpenApiPath("routes/api/users/index.ts"),
    "/api/users",
  );
});

Deno.test("filePathToOpenApiPath handles root index", () => {
  assertEquals(filePathToOpenApiPath("routes/index.ts"), "/");
});

Deno.test("filePathToOpenApiPath handles route groups", () => {
  assertEquals(
    filePathToOpenApiPath("routes/api/(auth)/login.ts"),
    "/api/login",
  );
});

Deno.test("filePathToOpenApiPath handles nested route groups", () => {
  assertEquals(
    filePathToOpenApiPath("routes/api/(auth)/(admin)/settings.ts"),
    "/api/settings",
  );
});

Deno.test("filePathToOpenApiPath handles route group with params", () => {
  assertEquals(
    filePathToOpenApiPath("routes/api/(auth)/users/[id].ts"),
    "/api/users/{id}",
  );
});

Deno.test("filePathToOpenApiPath handles Windows backslashes", () => {
  assertEquals(
    filePathToOpenApiPath("routes\\api\\users\\[id].ts"),
    "/api/users/{id}",
  );
});

Deno.test("filePathToOpenApiPath handles mixed slashes", () => {
  assertEquals(
    filePathToOpenApiPath("routes\\api/users\\[id].ts"),
    "/api/users/{id}",
  );
});

Deno.test("filePathToOpenApiPath handles multiple params", () => {
  assertEquals(
    filePathToOpenApiPath("routes/api/users/[userId]/posts/[postId].ts"),
    "/api/users/{userId}/posts/{postId}",
  );
});

Deno.test("filePathToOpenApiPath handles deeply nested routes", () => {
  assertEquals(
    filePathToOpenApiPath(
      "routes/api/v1/organizations/[orgId]/teams/[teamId]/members.ts",
    ),
    "/api/v1/organizations/{orgId}/teams/{teamId}/members",
  );
});

Deno.test("filePathToOpenApiPath strips route groups but keeps structure", () => {
  assertEquals(
    filePathToOpenApiPath("routes/(marketing)/blog/posts/[slug].ts"),
    "/blog/posts/{slug}",
  );
});

Deno.test("filePathToOpenApiPath ignores what precedes the routes directory", () => {
  for (
    const prefix of ["", "./", "src/", "/home/me/project/", "C:\\project\\"]
  ) {
    assertEquals(
      filePathToOpenApiPath(`${prefix}routes/api/users/[id].ts`),
      "/api/users/{id}",
      prefix,
    );
  }
});

// =============================================================================
// generateOpenApiSpec
// =============================================================================

const FIXTURES_DIR =
  new URL("../core/fixtures/routes/api", import.meta.url).pathname;

/** Run `fn` with console.warn captured instead of printed. */
async function captureWarnings<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    return { result: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

Deno.test("generateOpenApiSpec emits operationIds and URL paths", async () => {
  const { result: spec, warnings } = await captureWarnings(() =>
    generateOpenApiSpec({ routesDir: FIXTURES_DIR })
  );

  // The routes directory is an absolute path; the spec paths are URL paths.
  assertEquals(Object.keys(spec.paths ?? {}).sort(), [
    "/api/items",
    "/api/items/{id}",
    "/api/items/{id}/copy",
  ]);

  const items = spec.paths!["/api/items"]!;
  const item = spec.paths!["/api/items/{id}"]!;
  const copy = spec.paths!["/api/items/{id}/copy"]!;
  // Derived: the same id that `--format routes` uses as the route key.
  assertEquals(items.get?.operationId, "itemsList");
  assertEquals(item.get?.operationId, "itemsRetrieve");
  // Explicit operationId wins.
  assertEquals(items.post?.operationId, "createItem");
  // PUT next to PATCH: "replace" and "update".
  assertEquals(item.put?.operationId, "itemsReplace");
  assertEquals(item.patch?.operationId, "itemsUpdate");
  // Not public.
  assertEquals(item.delete, undefined);
  // A duplicate operationId makes the spec invalid, so neither gets one.
  assertEquals(copy.post?.operationId, undefined);
  assertEquals(copy.put?.operationId, undefined);

  assertEquals(warnings.length, 2);
  assertStringIncludes(warnings.join("\n"), "broken.ts");
  assertStringIncludes(warnings.join("\n"), 'operationId "duplicateItem"');
});

Deno.test("generateOpenApiSpec strict mode reports every problem", async () => {
  const error = await assertRejects(
    () => generateOpenApiSpec({ routesDir: FIXTURES_DIR, strict: true }),
    Error,
    "OpenAPI generation failed",
  );
  assertStringIncludes(error.message, "broken.ts: route module failed to load");
  assertStringIncludes(
    error.message,
    'operationId "duplicateItem" is used by POST /api/items/{id}/copy',
  );
  assertStringIncludes(error.message, "and PUT /api/items/{id}/copy");
});

// =============================================================================
// generateOpenApiSpec: what an operation carries
// =============================================================================

const DESCRIBED_DIR =
  new URL("../core/fixtures/described/routes/api", import.meta.url).pathname;

Deno.test("generateOpenApiSpec passes info and servers through", async () => {
  const spec = await generateOpenApiSpec({
    routesDir: DESCRIBED_DIR,
    strict: true,
    info: { title: "Reports", version: "2.1.0", description: "Internal" },
    servers: [{ url: "https://api.example.test", "x-env": "prod" }],
  });

  assertEquals(spec.openapi, "3.1.0");
  assertEquals(spec.info, {
    title: "Reports",
    version: "2.1.0",
    description: "Internal",
  });
  assertEquals(spec.servers, [
    { url: "https://api.example.test", "x-env": "prod" },
  ]);
});

Deno.test("generateOpenApiSpec defaults: title, version, no servers", async () => {
  const spec = await generateOpenApiSpec({
    routesDir: DESCRIBED_DIR,
    strict: true,
  });

  assertEquals(spec.info.title, "API");
  assertEquals(spec.info.version, "1.0.0");
  assertEquals(spec.servers, undefined);
});

Deno.test("generateOpenApiSpec leaves out route files without typed handlers", async () => {
  const spec = await generateOpenApiSpec({
    routesDir: DESCRIBED_DIR,
    strict: true,
  });

  assertEquals(Object.keys(spec.paths ?? {}).sort(), [
    "/api/reports",
    "/api/reports/{id}",
    "/api/reports/{id}/tags",
  ]);
});

Deno.test("generateOpenApiSpec describes query parameters, metadata and pagination", async () => {
  const spec = await generateOpenApiSpec({
    routesDir: DESCRIBED_DIR,
    strict: true,
  });
  // deno-lint-ignore no-explicit-any
  const list = spec.paths!["/api/reports"]!.get as any;

  assertEquals(list.summary, "List reports");
  assertEquals(list.description, "Reports, newest first.");
  assertEquals(list.tags, ["reports"]);
  assertEquals(list["x-pagination"], {
    style: "cursor",
    items: "data",
    cursor: "next",
    cursorParam: "cursor",
    limitParam: "limit",
  });
  assertEquals(list.parameters, [
    {
      name: "cursor",
      in: "query",
      required: false,
      schema: { type: "string" },
    },
    {
      name: "limit",
      in: "query",
      required: false,
      schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    },
    {
      name: "tag",
      in: "query",
      required: false,
      schema: { type: "array", items: { type: "string" } },
    },
  ]);
  assertEquals(
    Object.keys(
      list.responses["200"].content["application/json"].schema.properties,
    ),
    ["data", "next"],
  );
});

Deno.test("generateOpenApiSpec registers named bodies and responses as components", async () => {
  const spec = await generateOpenApiSpec({
    routesDir: DESCRIBED_DIR,
    strict: true,
  });
  // deno-lint-ignore no-explicit-any
  const create = spec.paths!["/api/reports"]!.post as any;

  assertEquals(Object.keys(spec.components?.schemas ?? {}).sort(), [
    "InvalidRequest",
    "NewReport",
    "Report",
    "ValidationProblem",
  ]);
  assertEquals(create.requestBody.content["application/json"].schema, {
    $ref: "#/components/schemas/NewReport",
  });
  // Under the status the endpoint sets, and no 200.
  assertEquals(Object.keys(create.responses).sort(), [
    "201",
    "400",
    "409",
    "422",
  ]);
  assertEquals(create.responses["201"].content["application/json"].schema, {
    $ref: "#/components/schemas/Report",
  });
  // A bare schema under `responses` is inlined.
  assertEquals(create.responses["409"], {
    description: "Response 409",
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
        },
      },
    },
  });
  // `{ schema, name }` is a component.
  assertEquals(create.responses["422"].content["application/json"].schema, {
    $ref: "#/components/schemas/ValidationProblem",
  });
});

Deno.test("generateOpenApiSpec derives path parameters and omits a body on GET", async () => {
  const spec = await generateOpenApiSpec({
    routesDir: DESCRIBED_DIR,
    strict: true,
  });
  // deno-lint-ignore no-explicit-any
  const item = spec.paths!["/api/reports/{id}"] as any;
  const idParam = [{
    name: "id",
    in: "path",
    required: true,
    schema: { type: "string" },
  }];

  // No `params` schema: the parameter comes from the file name.
  assertEquals(item.delete.parameters, idParam);
  // No response schema: what a handler that returns nothing is answered
  // with, a 204 without content.
  assertEquals(item.delete.responses, { "204": { description: "No Content" } });

  assertEquals(item.get.parameters, idParam);
  assertEquals(item.get.requestBody, undefined);
  // `responses: { 200 }` stands in for `response`.
  assertEquals(
    item.get.responses["200"].content["application/json"].schema.required,
    ["id"],
  );
});

Deno.test("generateOpenApiSpec can run twice over routes with named components", async () => {
  const first = await generateOpenApiSpec({
    routesDir: DESCRIBED_DIR,
    strict: true,
  });
  const second = await generateOpenApiSpec({
    routesDir: DESCRIBED_DIR,
    strict: true,
  });

  assertEquals(second, first);
});

Deno.test("generateOpenApiSpec describes a body on DELETE and the 400 of a failed validation", async () => {
  const spec = await generateOpenApiSpec({
    routesDir: DESCRIBED_DIR,
    strict: true,
  });
  // deno-lint-ignore no-explicit-any
  const paths = spec.paths as any;
  const invalid = { $ref: "#/components/schemas/InvalidRequest" };
  // deno-lint-ignore no-explicit-any
  const schemaOf = (response: any) =>
    response.content["application/json"].schema;

  // An operation that validates something answers 400 with the issues.
  const create = paths["/api/reports"].post;
  assertEquals(schemaOf(create.responses["400"]), invalid);
  assertEquals(
    create.responses["400"].description,
    "The request failed validation",
  );
  assertEquals(
    // deno-lint-ignore no-explicit-any
    Object.keys((spec.components!.schemas!.InvalidRequest as any).properties),
    ["error", "in", "issues"],
  );

  // A body declared on DELETE is described, as it is validated.
  const untag = paths["/api/reports/{id}/tags"].delete;
  assertEquals(
    Object.keys(
      untag.requestBody.content["application/json"].schema.properties,
    ),
    ["tags"],
  );
  // A 400 the operation declares itself is left as declared.
  assertEquals(Object.keys(schemaOf(untag.responses["400"]).properties), [
    "reason",
  ]);

  // An operation that validates nothing has no 400; a body on GET is not
  // read, so it does not count.
  const item = paths["/api/reports/{id}"];
  assertEquals(Object.keys(item.delete.responses), ["204"]);
  assertEquals(item.get.requestBody, undefined);
  assertEquals(Object.keys(item.get.responses), ["200"]);
});

Deno.test("generateOpenApiSpec lists the headers an answer declares", async () => {
  const spec = await generateOpenApiSpec({
    routesDir: new URL("../core/fixtures/headers/routes/api", import.meta.url)
      .pathname,
    strict: true,
  });
  // deno-lint-ignore no-explicit-any
  const post = (spec.paths as any)["/api/things"].post;
  assertEquals(post.responses["201"].headers.location.required, true);
  assertEquals(post.responses["201"].headers.location.schema, {
    type: "string",
  });
  assertEquals(post.responses["503"].headers["retry-after"].required, false);
  // The request headers are header parameters, and a 400 is described.
  assertEquals(post.parameters, [
    {
      schema: { type: "string" },
      required: true,
      name: "authorization",
      in: "header",
    },
    {
      schema: { type: "string" },
      required: false,
      name: "idempotency-key",
      in: "header",
    },
  ]);
  assertEquals(Object.keys(post.responses).includes("400"), true);
  // The headers a pipe sends: the object at its end.
  // deno-lint-ignore no-explicit-any
  const get = (spec.paths as any)["/api/things"].get;
  assertEquals(Object.keys(get.responses["200"].headers), ["x-count"]);
  assertEquals(get.responses["200"].headers["x-count"].schema, {
    type: "number",
  });
});

Deno.test("generateOpenApiSpec describes a schema that refers to itself with components", async () => {
  const spec = await generateOpenApiSpec({
    routesDir: new URL("../core/fixtures/recursive/routes/api", import.meta.url)
      .pathname,
    strict: true,
  });
  // deno-lint-ignore no-explicit-any
  const paths = spec.paths as any;
  // deno-lint-ignore no-explicit-any
  const schemas = spec.components?.schemas as any;
  const post = paths["/api/trees"].post;

  // A body that refers to itself is a component, named after the
  // operation, whose reference to itself is a reference to the component.
  assertEquals(post.requestBody.content["application/json"].schema, {
    $ref: "#/components/schemas/TreesCreateBody",
  });
  assertEquals(schemas.TreesCreateBody, {
    type: "object",
    properties: {
      name: { type: "string" },
      children: {
        type: "array",
        items: { $ref: "#/components/schemas/TreesCreateBody" },
      },
    },
    required: ["name", "children"],
  });

  // A schema that holds recursive ones stays where it is, and they are
  // components; `z.lazy()` included.
  const response = post.responses["200"].content["application/json"].schema;
  assertEquals(response.properties.root, {
    $ref: "#/components/schemas/TreesCreateResponse0",
  });
  assertEquals(
    schemas.TreesCreateResponse0.properties.children.items,
    { $ref: "#/components/schemas/TreesCreateResponse0" },
  );
  assertEquals(
    response.properties.extra.$ref.startsWith("#/components/schemas/"),
    true,
  );

  // A name of its own is the component's. The input side comes first;
  // the output side, which the default makes different, does not replace
  // it, and refers to itself under its own name.
  const put = paths["/api/trees"].put;
  assertEquals(put.requestBody.content["application/json"].schema, {
    $ref: "#/components/schemas/Comment",
  });
  assertEquals(put.responses["200"].content["application/json"].schema, {
    $ref: "#/components/schemas/CommentOutput",
  });
  assertEquals(schemas.Comment.required, ["text", "replies"]);
  assertEquals(schemas.Comment.properties.replies.items, {
    $ref: "#/components/schemas/Comment",
  });
  assertEquals(schemas.CommentOutput.required, ["text", "likes", "replies"]);
  assertEquals(schemas.CommentOutput.properties.replies.items, {
    $ref: "#/components/schemas/CommentOutput",
  });

  // A list in the query may be left out: no occurrence is the empty list.
  assertEquals(post.parameters, [{
    schema: { type: "array", items: { type: "string" } },
    required: false,
    name: "tag",
    in: "query",
  }]);
});

Deno.test("generateOpenApiSpec describes an event stream by its events", async () => {
  const routesDir =
    new URL("../core/fixtures/events/routes/api", import.meta.url)
      .pathname;
  // The schema of an event (OpenAPI 3.2, 4.14.4): its name, and its data
  // as the JSON text the handlers write.
  const tick = {
    type: "object",
    required: ["event", "data"],
    properties: {
      event: { const: "tick" },
      data: {
        type: "string",
        contentMediaType: "application/json",
        contentSchema: {
          type: "object",
          properties: {
            n: {
              type: "integer",
              minimum: -9007199254740991,
              maximum: 9007199254740991,
            },
          },
          required: ["n"],
          additionalProperties: false,
        },
      },
      id: { type: "string" },
      retry: { type: "integer", minimum: 0 },
    },
  };

  // 3.1: the stream as the array of its events.
  const v31 = await generateOpenApiSpec({ routesDir, strict: true });
  assertEquals(v31.openapi, "3.1.0");
  // deno-lint-ignore no-explicit-any
  const paths31 = v31.paths as any;
  assertEquals(paths31["/api/ticks"].get.responses, {
    200: {
      description: "A stream of events",
      content: {
        "text/event-stream": { schema: { type: "array", items: tick } },
      },
    },
  });

  // 3.2: the schema of each event, as it is read.
  const v32 = await generateOpenApiSpec({
    routesDir,
    strict: true,
    openapi: "3.2.0",
  });
  assertEquals(v32.openapi, "3.2.0");
  // deno-lint-ignore no-explicit-any
  const paths32 = v32.paths as any;
  assertEquals(
    paths32["/api/ticks"].get.responses["200"].content["text/event-stream"],
    { itemSchema: tick },
  );

  // Several events: one of them, by name. The data of a schema that refers
  // to itself has an `$id`, so that `#` is that schema, not the spec.
  const feed = paths32["/api/feed"].get;
  assertEquals(feed.operationId, "feedSubscribe");
  const { oneOf } = feed.responses["200"].content["text/event-stream"]
    .itemSchema;
  assertEquals(
    oneOf.map((variant: { properties: { event: unknown } }) =>
      variant.properties.event
    ),
    [{ const: "post" }, { const: "thread" }],
  );
  const thread = oneOf[1].properties.data.contentSchema;
  assertEquals(
    thread.$id,
    "urn:typed-endpoints:event-data:GET:%2Fapi%2Ffeed:thread",
  );
  assertEquals(thread.properties.replies.items, { $ref: "#" });
  assertEquals("$id" in oneOf[0].properties.data.contentSchema, false);
  // A query is validated: its 400 is described, as for any operation.
  assertEquals(Object.keys(feed.responses), ["200", "400"]);
});

Deno.test("generateOpenApiSpec with a config imports the routes in a subprocess, to the same spec", async () => {
  const routesDir =
    new URL("../core/fixtures/headers/routes/api", import.meta.url)
      .pathname;
  const inProcess = await generateOpenApiSpec({ routesDir, strict: true });
  const withConfig = await generateOpenApiSpec({
    routesDirs: [routesDir],
    strict: true,
    config: new URL("../../deno.json", import.meta.url).pathname,
  });
  // As JSON, which is what is written: the subprocess's result has been
  // through JSON, which leaves out members whose value is undefined.
  assertEquals(withConfig, JSON.parse(JSON.stringify(inProcess)));

  // A route the subprocess cannot import is an error that names it.
  const broken = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${broken}/api`);
    await Deno.writeTextFile(
      `${broken}/api/x.ts`,
      'throw new Error("boom");\n',
    );
    await assertRejects(
      () =>
        generateOpenApiSpec({
          routesDir: `${broken}/api`,
          strict: true,
          config: new URL("../../deno.json", import.meta.url).pathname,
        }),
      Error,
      "x.ts",
    );
  } finally {
    await Deno.remove(broken, { recursive: true });
  }
});
