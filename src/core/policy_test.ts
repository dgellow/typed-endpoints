import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Context } from "@fresh/core";
import { join } from "node:path";
import { z } from "zod";
import {
  type Capability,
  createCapabilityMint,
  definePolicy,
  evaluatePolicy,
  generateContract,
  generateOpenApiSpec,
  isPolicyRefusal,
  refusePolicy,
  scopePolicy,
  withPolicy,
  withState,
} from "../mod.ts";
import * as bun from "../integrations/bun.ts";
import * as fetchIntegration from "../integrations/fetch.ts";
import * as nitro from "../integrations/nitro.ts";
import { fromEndpoint } from "../protocol/compose.ts";

type Caller =
  | { readonly kind: "owner"; readonly userId: string }
  | { readonly kind: "member"; readonly userId: string }
  | {
    readonly kind: "agent";
    readonly projectId: string;
    readonly sessionId: string;
    readonly grants: ReadonlySet<string>;
  };

interface AppState {
  readonly caller: Caller | null;
}

const ownerMint = createCapabilityMint<"owner", { readonly userId: string }>(
  "owner",
);
const memberMint = createCapabilityMint<"member", { readonly userId: string }>(
  "member",
);
const projectAgentMint = createCapabilityMint<
  "project_agent",
  {
    readonly projectId: string;
    readonly sessionId: string;
    readonly grant: string;
  }
>("project_agent");

type OwnerCap = Capability<"owner", { readonly userId: string }>;
type MemberCap = Capability<"member", { readonly userId: string }>;
type ProjectAgentCap = Capability<
  "project_agent",
  {
    readonly projectId: string;
    readonly sessionId: string;
    readonly grant: string;
  }
>;

/** Sink demanding genuine `OwnerCap`. */
function performOwnerOnlyMutation(cap: OwnerCap, target: string): string {
  const verified = ownerMint.verify(cap);
  return `${verified.userId}:${target}`;
}

const ownerOnly = definePolicy<Context<AppState>, OwnerCap>({
  name: "owner",
  authenticate: (ctx) => {
    const caller = ctx.state.caller;
    if (!caller) return refusePolicy(401, { error: "Unauthenticated" });
    if (caller.kind !== "owner") {
      return refusePolicy(403, { error: "Owner role required" });
    }
    return ownerMint.mint({ userId: caller.userId });
  },
});

function agentOrOwnerWithGrant(grant: string) {
  return definePolicy<
    Context<AppState>,
    | OwnerCap
    | {
      readonly kind: "raw_agent";
      readonly projectId: string;
      readonly sessionId: string;
      readonly grant: string;
    }
  >({
    name: `grant:${grant}`,
    authenticate: (ctx) => {
      const caller = ctx.state.caller;
      if (!caller) return refusePolicy(401, { error: "Unauthenticated" });
      if (caller.kind === "owner") {
        return ownerMint.mint({ userId: caller.userId });
      }
      if (caller.kind === "agent" && caller.grants.has(grant)) {
        return {
          kind: "raw_agent",
          projectId: caller.projectId,
          sessionId: caller.sessionId,
          grant,
        };
      }
      return refusePolicy(403, { error: `Missing grant ${grant}` });
    },
  });
}

function fakeFreshContext(
  req: Request,
  params: Record<string, string>,
  caller: Caller | null,
): Context<AppState> {
  return {
    req,
    params,
    state: { caller },
  } as unknown as Context<AppState>;
}

Deno.test("policy: pre-body authenticate refuses 401/403 before reading body", async () => {
  const api = withPolicy<AppState>();
  const handlers = api.createApiHandlers({
    POST: api.endpoint({
      policy: ownerOnly,
      body: z.object({ action: z.string().min(3) }),
      response: z.object({ applied: z.string() }),
      handler: (_ctx, { body }, owner) => ({
        applied: performOwnerOnlyMutation(owner, body.action),
      }),
    }),
  });

  // Poisoned request whose body read throws if touched before `authenticate`
  let bodyRead = false;
  const poisonedReq = new Request("http://localhost/api/protected", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{ invalid json that must not be parsed",
  });
  Object.defineProperty(poisonedReq, "text", {
    value: () => {
      bodyRead = true;
      return Promise.reject(new Error("body should not be read before auth!"));
    },
  });

  const unauthRes = await handlers.POST(
    fakeFreshContext(poisonedReq, {}, null),
  );
  assertEquals(unauthRes.status, 401);
  assertEquals(bodyRead, false);

  const memberRes = await handlers.POST(
    fakeFreshContext(poisonedReq, {}, { kind: "member", userId: "u_mem" }),
  );
  assertEquals(memberRes.status, 403);
  assertEquals(bodyRead, false);

  // Authenticated owner reaches Zod validation (400 on short string) and handler (200)
  const invalidOwnerReq = new Request("http://localhost/api/protected", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "x" }),
  });
  const invalidRes = await handlers.POST(
    fakeFreshContext(invalidOwnerReq, {}, { kind: "owner", userId: "u_sam" }),
  );
  assertEquals(invalidRes.status, 400);

  const validOwnerReq = new Request("http://localhost/api/protected", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "rotate" }),
  });
  const okRes = await handlers.POST(
    fakeFreshContext(validOwnerReq, {}, { kind: "owner", userId: "u_sam" }),
  );
  assertEquals(okRes.status, 200);
  assertEquals(await okRes.json(), { applied: "u_sam:rotate" });
});

Deno.test("policy: post-Zod authorize sees defaulted/parsed inputs and narrows capability", async () => {
  const api = withPolicy<AppState>();
  const handlers = api.createApiHandlers({
    POST: api.endpoint({
      params: z.object({ projectId: z.string().min(1) }),
      body: z.object({
        sessionId: z.string().min(1),
        requireHumanSignOff: z.boolean().default(true),
      }),
      policy: agentOrOwnerWithGrant("changeset:write"),
      authorize: (base, { params, body }) => {
        if (base.kind === "owner") return base;
        if (base.projectId !== params.projectId) {
          return refusePolicy(403, { error: "Cross-project access refused" });
        }
        if (base.sessionId !== body.sessionId) {
          return refusePolicy(403, { error: "Cross-session access refused" });
        }
        if (body.requireHumanSignOff === false) {
          return refusePolicy(403, {
            error: "Agents cannot disable human sign-off",
          });
        }
        return projectAgentMint.mint({
          projectId: base.projectId,
          sessionId: base.sessionId,
          grant: base.grant,
        });
      },
      response: z.object({
        actorKind: z.enum(["owner", "project_agent"]),
        signOff: z.boolean(),
      }),
      handler: (_ctx, { body }, cap) => ({
        actorKind: cap.kind,
        signOff: body.requireHumanSignOff,
      }),
    }),
  });

  // 1. Agent omitting `requireHumanSignOff` sees Zod's `.default(true)` in `authorize` and succeeds!
  const goodAgentReq = new Request("http://localhost/api/projects/prj_1/cs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "ses_1" }),
  });
  const goodAgentRes = await handlers.POST(
    fakeFreshContext(
      goodAgentReq,
      { projectId: "prj_1" },
      {
        kind: "agent",
        projectId: "prj_1",
        sessionId: "ses_1",
        grants: new Set(["changeset:write"]),
      },
    ),
  );
  assertEquals(goodAgentRes.status, 200);
  assertEquals(await goodAgentRes.json(), {
    actorKind: "project_agent",
    signOff: true,
  });

  // 2. Cross-project agent refused 403
  const crossProjReq = new Request("http://localhost/api/projects/prj_1/cs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "ses_other" }),
  });
  const crossProjRes = await handlers.POST(
    fakeFreshContext(
      crossProjReq,
      { projectId: "prj_1" },
      {
        kind: "agent",
        projectId: "prj_2",
        sessionId: "ses_other",
        grants: new Set(["changeset:write"]),
      },
    ),
  );
  assertEquals(crossProjRes.status, 403);

  // 3. Agent trying `requireHumanSignOff: false` refused 403
  const bypassSignOffReq = new Request(
    "http://localhost/api/projects/prj_1/cs",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "ses_1",
        requireHumanSignOff: false,
      }),
    },
  );
  const bypassRes = await handlers.POST(
    fakeFreshContext(
      bypassSignOffReq,
      { projectId: "prj_1" },
      {
        kind: "agent",
        projectId: "prj_1",
        sessionId: "ses_1",
        grants: new Set(["changeset:write"]),
      },
    ),
  );
  assertEquals(bypassRes.status, 403);
});

Deno.test("policy: compile-time and runtime capability unforgeability", async () => {
  const member = memberMint.mint({ userId: "u_mem" });

  // Compile-time negative checks (unused `@ts-expect-error` fails `deno check`):
  const _wrongRole = () => {
    // @ts-expect-error MemberCap is not assignable to OwnerCap
    performOwnerOnlyMutation(member, "x");
  };
  const _forgedLiteral = () => {
    // @ts-expect-error Plain object literal cannot forge Capability symbol brand
    performOwnerOnlyMutation({ kind: "owner", userId: "u_sam" }, "x");
  };
  void _wrongRole;
  void _forgedLiteral;

  const protectedApi = withPolicy<AppState>();
  const _missingPolicyEndpoint = () => {
    // @ts-expect-error Omitting `policy` on `withPolicy` endpoint is a compile error
    protectedApi.endpoint({
      handler: () => new Response("nope"),
    });
  };
  void _missingPolicyEndpoint;

  // Runtime `WeakSet` check catches `as unknown as OwnerCap` casts:
  const castForgery = { kind: "owner", userId: "u_sam" } as unknown as OwnerCap;
  assertThrows(
    () => performOwnerOnlyMutation(castForgery, "rotate"),
    TypeError,
    'Forged or invalid "owner" capability witness',
  );

  // Regular `withState` remains 100% backwards-compatible without `policy`
  const openApi = withState<AppState>();
  const openHandlers = openApi.createApiHandlers({
    GET: openApi.endpoint({
      response: z.object({ ok: z.boolean() }),
      handler: () => ({ ok: true }),
    }),
  });
  const res = await openHandlers.GET(
    fakeFreshContext(new Request("http://localhost/ping"), {}, null),
  );
  assertEquals(await res.json(), { ok: true });
  await assertRejects(async () => {
    // Runtime defense-in-depth on `withPolicy().createApiHandlers` if bypassed via cast
    const bad = {
      GET: { handler: () => new Response("x") },
    } as unknown as Parameters<
      typeof protectedApi.createApiHandlers
    >[0];
    await Promise.resolve(protectedApi.createApiHandlers(bad));
  });
});

Deno.test("policy: scopePolicy, evaluatePolicy, SSE endpoints, other integrations, OpenAPI, contract, and fromEndpoint", async () => {
  // 1. Composed `scopePolicy` + transport-neutral `evaluatePolicy`
  const scopedProjectPolicy = scopePolicy(
    agentOrOwnerWithGrant("project:read"),
    (
      base,
      validated: { readonly params: { readonly projectId: string } },
    ): OwnerCap | ProjectAgentCap | ReturnType<typeof refusePolicy> => {
      if (base.kind === "owner") return base;
      if (base.projectId !== validated.params.projectId) {
        return refusePolicy(403, { error: "Wrong project" });
      }
      return projectAgentMint.mint({
        projectId: base.projectId,
        sessionId: base.sessionId,
        grant: base.grant,
      });
    },
    "project:read:scoped",
  );

  const okEval = await evaluatePolicy(
    scopedProjectPolicy,
    fakeFreshContext(
      new Request("http://localhost/mcp"),
      {},
      {
        kind: "agent",
        projectId: "p1",
        sessionId: "s1",
        grants: new Set(["project:read"]),
      },
    ),
    { params: { projectId: "p1" } },
  );
  assertEquals(isPolicyRefusal(okEval), false);
  if (!isPolicyRefusal(okEval)) {
    assertEquals(okEval.kind, "project_agent");
  }

  const deniedEval = await evaluatePolicy(
    scopedProjectPolicy,
    fakeFreshContext(
      new Request("http://localhost/mcp"),
      {},
      {
        kind: "agent",
        projectId: "p2",
        sessionId: "s1",
        grants: new Set(["project:read"]),
      },
    ),
    { params: { projectId: "p1" } },
  );
  assertEquals(isPolicyRefusal(deniedEval), true);

  // 2. SSE endpoint with `withState<AppState>().withPolicy()`
  const protectedViaState = withState<AppState>().withPolicy();
  const sseHandlers = protectedViaState.createApiHandlers({
    GET: protectedViaState.sseEndpoint({
      policy: scopedProjectPolicy,
      params: z.object({ projectId: z.string() }),
      events: {
        ready: z.object({ actorKind: z.enum(["owner", "project_agent"]) }),
      },
      async *handler(_ctx, _validated, _signal, cap) {
        await Promise.resolve();
        yield { event: "ready", data: { actorKind: cap.kind } };
      },
    }),
  });
  const sseDenied = await sseHandlers.GET(
    fakeFreshContext(
      new Request("http://localhost/api/projects/p1/events"),
      { projectId: "p1" },
      null,
    ),
  );
  assertEquals(sseDenied.status, 401);

  const sseAllowed = await sseHandlers.GET(
    fakeFreshContext(
      new Request("http://localhost/api/projects/p1/events"),
      { projectId: "p1" },
      { kind: "owner", userId: "u_sam" },
    ),
  );
  assertEquals(sseAllowed.status, 200);
  const sseBody = await sseAllowed.text();
  assertEquals(
    sseBody.includes('data: {"actorKind":"owner"}'),
    true,
  );

  // 3. Bun, Fetch, and Nitro `withPolicy()` + `fromEndpoint()` composition
  const bunProtected = bun.withPolicy();
  const bunBearer = bun.definePolicy({
    name: "bearer-token",
    authenticate: (req: bun.BunRequest) => {
      const auth = req.headers.get("authorization");
      if (auth !== "Bearer ok") {
        return bun.refusePolicy(401, { error: "Missing token" });
      }
      return ownerMint.mint({ userId: "u_bun" });
    },
  });
  const bunHandlers = bunProtected.createApiHandlers({
    POST: bunProtected.endpoint({
      policy: bunBearer,
      body: z.object({ title: z.string() }),
      response: z.object({ id: z.string(), owner: z.string() }),
      handler: (_req, { body }, cap) => ({
        id: body.title,
        owner: cap.userId,
      }),
    }),
  });
  const bunStep = fromEndpoint(bunHandlers, "POST", {
    name: "createItem",
    path: "/api/items",
  });
  assertEquals(bunStep.operationId, "itemsCreate");

  const bunRes = await bunHandlers.POST(
    new Request("http://localhost/api/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer ok",
      },
      body: JSON.stringify({ title: "hello" }),
    }),
  );
  assertEquals(bunRes.status, 200);
  assertEquals(await bunRes.json(), { id: "hello", owner: "u_bun" });

  const fetchProtected = fetchIntegration.withPolicy();
  assertThrows(() => {
    const bad = {
      GET: { handler: () => new Response() },
    } as unknown as Parameters<
      typeof fetchProtected.createApiHandlers
    >[0];
    fetchProtected.createApiHandlers(bad);
  });

  const nitroProtected = nitro.withPolicy();
  assertThrows(() => {
    const bad = { handler: () => new Response() } as unknown as Parameters<
      typeof nitroProtected.createHandler
    >[0];
    nitroProtected.createHandler(bad);
  });

  // 4. OpenAPI (`x-policy`) and Contract (`operation.policy`) extraction
  const dir = await Deno.makeTempDir({ prefix: "typed-endpoints-policy-" });
  try {
    const fetchModuleUrl = new URL(
      "../integrations/fetch.ts",
      import.meta.url,
    ).href;
    const zodUrl = import.meta.resolve("zod");
    const routesDir = join(dir, "routes", "api");
    await Deno.mkdir(routesDir, { recursive: true });
    await Deno.writeTextFile(
      join(routesDir, "secrets.ts"),
      [
        `import { z } from ${JSON.stringify(zodUrl)};`,
        `import { definePolicy, refusePolicy, withPolicy } from ${
          JSON.stringify(fetchModuleUrl)
        };`,
        `const api = withPolicy();`,
        `const adminOnly = definePolicy({`,
        `  name: "admin-token",`,
        `  authenticate: (req: Request) => req.headers.get("x-admin") === "1" ? { ok: true } : refusePolicy(403, { error: "forbidden" }),`,
        `});`,
        `export const handler = api.createApiHandlers({`,
        `  GET: api.endpoint({`,
        `    public: true,`,
        `    policy: adminOnly,`,
        `    response: z.object({ secret: z.string() }),`,
        `    handler: () => ({ secret: "42" }),`,
        `  }),`,
        `});`,
      ].join("\n"),
    );

    const spec = await generateOpenApiSpec({ routesDir, strict: true });
    const getOp = (
      spec.paths as Record<string, Record<string, Record<string, unknown>>>
    )["/api/secrets"]?.["get"];
    assertEquals(getOp?.["x-policy"], "admin-token");

    const contract = await generateContract({ routesDirs: [routesDir] });
    assertEquals(contract.operations[0]?.policy, "admin-token");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
