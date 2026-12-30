import { assertEquals, assertExists } from "@std/assert";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { generateContract } from "../contract/index.ts";
import { generateOpenApiSpec } from "../contract/openapi.ts";
import {
  createCapabilityMint,
  definePolicy,
  refusePolicy,
  scopePolicy,
} from "./policy.ts";
import { withPolicy } from "../integrations/fresh.ts";
import { generateTypes } from "../tsgen/generate.ts";

interface TestState {
  readonly authedRole: "none" | "user";
  readonly allowedProject: string;
}

const UserMint = createCapabilityMint<"user", { readonly userId: string }>(
  "user",
);
const ProjectMint = createCapabilityMint<
  "project-user",
  { readonly userId: string; readonly projectId: string }
>("project-user");

const basePolicy = definePolicy({
  name: "userPolicy",
  authenticate(ctx: { req: Request; state: TestState }) {
    if (ctx.state.authedRole === "none") {
      return refusePolicy(401, { error: "Unauthorized" });
    }
    return UserMint.mint({ userId: "u_1" });
  },
});

const projectPolicy = scopePolicy(
  basePolicy,
  (cap, validated: { readonly params: { readonly id: string } }, ctx) => {
    const verified = UserMint.verify(cap);
    if (validated.params.id !== ctx.state.allowedProject) {
      return refusePolicy(403, { error: "Forbidden project" });
    }
    return ProjectMint.mint({
      userId: verified.userId,
      projectId: validated.params.id,
    });
  },
  "projectScopedPolicy",
);

const protectedApi = withPolicy<TestState>();

Deno.test("streamEndpoint: Stage 1 rejects before reading body and Stage 3 hands capability with unconsumed body", async () => {
  let bodyReadCount = 0;
  const handlers = protectedApi.createApiHandlers({
    POST: protectedApi.streamEndpoint({
      policy: projectPolicy,
      params: z.object({ id: z.string().min(1) }),
      query: z.object({ tag: z.string().default("default") }),
      accept: ["application/octet-stream"],
      response: z.object({
        projectId: z.string(),
        tag: z.string(),
        bytes: z.number(),
      }),
      status: 201,
      responses: {
        400: z.object({ error: z.string() }),
      },
      async handler(ctx, { query, fail }, cap) {
        const verified = ProjectMint.verify(cap);
        const buf = new Uint8Array(await ctx.req.arrayBuffer());
        if (buf.byteLength === 0) {
          return fail(400, { error: "Empty stream" });
        }
        return {
          projectId: verified.projectId,
          tag: query.tag,
          bytes: buf.byteLength,
        };
      },
    }),
    HEAD: protectedApi.streamEndpoint({
      policy: basePolicy,
      params: z.object({ id: z.string().min(1) }),
      status: 200,
      handler(_ctx, { params }) {
        return new Response(null, {
          status: 200,
          headers: { "x-item-id": params.id },
        });
      },
    }),
  });

  const makePoisonBody = () =>
    new ReadableStream<Uint8Array>(
      {
        pull() {
          bodyReadCount++;
          throw new Error("Body must not be read before auth/scope checks!");
        },
      },
      { highWaterMark: 0 },
    );

  // Stage 1 refusal: never touches request.body
  const unauthedRes = await handlers.POST({
    req: new Request("http://localhost/api/projects/p1/blob?tag=v1", {
      method: "POST",
      body: makePoisonBody(),
      duplex: "half",
    } as RequestInit),
    params: { id: "p1" },
    state: { authedRole: "none", allowedProject: "p1" },
  } as never);
  assertEquals(unauthedRes.status, 401);
  assertEquals(bodyReadCount, 0);

  // Stage 3 scope refusal: never touches request.body
  const wrongProjRes = await handlers.POST({
    req: new Request("http://localhost/api/projects/p2/blob?tag=v1", {
      method: "POST",
      body: makePoisonBody(),
      duplex: "half",
    } as RequestInit),
    params: { id: "p2" },
    state: { authedRole: "user", allowedProject: "p1" },
  } as never);
  assertEquals(wrongProjRes.status, 403);
  assertEquals(bodyReadCount, 0);

  // Authorized stream: handler consumes raw bytes and returns validated 201 JSON
  const payload = new Uint8Array([1, 2, 3, 4, 5]);
  const okRes = await handlers.POST({
    req: new Request("http://localhost/api/projects/p1/blob?tag=rel", {
      method: "POST",
      body: payload,
    }),
    params: { id: "p1" },
    state: { authedRole: "user", allowedProject: "p1" },
  } as never);
  assertEquals(okRes.status, 201);
  assertEquals(await okRes.json(), {
    projectId: "p1",
    tag: "rel",
    bytes: 5,
  });

  // Declared fail() inside streamEndpoint
  const emptyRes = await handlers.POST({
    req: new Request("http://localhost/api/projects/p1/blob", {
      method: "POST",
      body: new Uint8Array(0),
    }),
    params: { id: "p1" },
    state: { authedRole: "user", allowedProject: "p1" },
  } as never);
  assertEquals(emptyRes.status, 400);
  assertEquals(await emptyRes.json(), { error: "Empty stream" });

  // HEAD inside same createApiHandlers call
  const headRes = await handlers.HEAD({
    req: new Request("http://localhost/api/projects/p1/blob", {
      method: "HEAD",
    }),
    params: { id: "p1" },
    state: { authedRole: "user", allowedProject: "p1" },
  } as never);
  assertEquals(headRes.status, 200);
  assertEquals(headRes.headers.get("x-item-id"), "p1");
});

Deno.test("streamEndpoint & HEAD: generateTypes (client), generateContract, and generateOpenApiSpec compile cleanly", async () => {
  const dir = await Deno.makeTempDir({ prefix: "te-stream-codegen-" });
  try {
    const routesApiDir = join(dir, "routes", "api", "projects", "[id]");
    await Deno.mkdir(routesApiDir, { recursive: true });
    const freshModUrl = new URL("../integrations/fresh.ts", import.meta.url)
      .href;
    const clientModUrl = new URL("../client/index.ts", import.meta.url).href;

    await writeFile(
      join(routesApiDir, "attachments.ts"),
      `import { z } from "zod";
import { createApiHandlers, endpoint, streamEndpoint } from ${
        JSON.stringify(freshModUrl)
      };

const JsonAttach = z.object({ name: z.string(), content: z.string() });
const AttachRes = z.object({ id: z.string(), size: z.number() });

export const handler = createApiHandlers({
  GET: streamEndpoint({
    public: true,
    summary: "Download raw binary snapshot",
    params: z.object({ id: z.string() }),
    contentType: "application/octet-stream",
    handler: () => new Response(new Uint8Array([1, 2, 3])),
  }),
  HEAD: streamEndpoint({
    public: true,
    summary: "Probe binary snapshot headers",
    params: z.object({ id: z.string() }),
    responseHeaders: z.object({ etag: z.string() }),
    status: 200,
    handler: () => new Response(null, { status: 200, headers: { etag: '"v1"' } }),
  }),
  POST: streamEndpoint({
    public: true,
    summary: "Attach via multipart or JSON",
    params: z.object({ id: z.string() }),
    accept: ["multipart/form-data", "application/json"],
    body: JsonAttach,
    response: AttachRes,
    status: 201,
    handler: () => Response.json({ id: "att_1", size: 3 }, { status: 201 }),
  }),
  DELETE: endpoint({
    public: true,
    params: z.object({ id: z.string() }),
    handler: () => {},
  }),
});
`,
    );

    const routesDirs = [join(dir, "routes", "api")];
    const generatedClient = await generateTypes({
      routesDirs,
      format: "client",
      clientImport: clientModUrl,
    });

    const contract = await generateContract({ routesDirs });
    assertEquals(contract.operations.length, 4);
    const postOp = contract.operations.find((o) => o.method === "POST");
    assertExists(postOp);
    assertEquals(postOp.stream, true);
    assertEquals(postOp.accept, ["multipart/form-data", "application/json"]);

    const openapi = await generateOpenApiSpec({ routesDirs, strict: true });
    assertExists(openapi.paths?.["/api/projects/{id}/attachments"]);

    // Verify generated client + callers using FormData, JSON, HEAD, Uint8Array, and .raw() typecheck!
    const checkFile = join(dir, "usage_check.ts");
    await writeFile(
      checkFile,
      `${generatedClient}
import { createClient } from ${JSON.stringify(clientModUrl)};

const client = createClient<Api>({ baseUrl: "http://localhost:8000", routes });

async function verifyTypes() {
  const bytes: Uint8Array = await client.projects.attachments.list({ params: { id: "p1" } });
  const rawSnap = await client.projects.attachments.list.raw({ params: { id: "p1" } });
  const stream: ReadableStream<Uint8Array> | null = rawSnap.body;
  const headRes = await client.projects.attachments.head.result({ params: { id: "p1" } });
  if (headRes.ok) {
    const etag: string = headRes.headers.etag;
    void etag;
  }
  const fd = new FormData();
  const r1 = await client.projects.attachments.create(fd, { params: { id: "p1" } });
  const r2 = await client.projects.attachments.create(
    { name: "note.txt", content: "hi" },
    { params: { id: "p1" } },
  );
  const _n: number = r1.size + r2.size + bytes.byteLength;
  void stream;
  void _n;
}
void verifyTypes;
`,
    );

    const { code, stdout, stderr } = await new Deno.Command("deno", {
      args: [
        "check",
        "--config",
        new URL("../../deno.json", import.meta.url).pathname,
        checkFile,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const out = new TextDecoder().decode(stdout) +
      new TextDecoder().decode(stderr);
    assertEquals(code, 0, `Generated stream client failed deno check:\n${out}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
