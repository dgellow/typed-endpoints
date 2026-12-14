import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { z } from "zod";
import { type Capability, createCapabilityMint } from "../core/policy.ts";
import {
  createServerProtocolEngine,
  defineFact,
  ProtocolConflictError,
  type ProtocolRecord,
  serverProtocol,
  type ServerProtocolStore,
  StepNotAvailableError,
  StepRefusedError,
  type TransitionProof,
} from "./index.ts";

interface DocBasis {
  readonly revHash: string;
  readonly patchId: string;
  readonly touchesRestricted: boolean;
}

interface DocFacts {
  readonly checks: { readonly passed: true };
  readonly review: { readonly clean: true; readonly patchId: string };
  readonly approval: { readonly role: "owner" | "member" };
}

type DocPhase = "open" | "publishing" | "published";

const ownerMint = createCapabilityMint<"owner", { readonly actor: string }>(
  "owner",
);
const memberMint = createCapabilityMint<"member", { readonly actor: string }>(
  "member",
);
type PrincipalCap =
  | Capability<"owner", { readonly actor: string }>
  | Capability<"member", { readonly actor: string }>;

function createMemoryLockedStore<TFacts extends object = DocFacts>(
  observeLive?: (
    key: string,
    cur: ProtocolRecord<DocPhase, DocBasis, TFacts>,
  ) => DocBasis,
) {
  const rows = new Map<string, ProtocolRecord<DocPhase, DocBasis, TFacts>>();
  const locks = new Map<string, Promise<void>>();

  const store: ServerProtocolStore<string, DocPhase, DocBasis, TFacts> = {
    ...(observeLive ? { observeLiveBasis: observeLive } : {}),
    async transact(key, fn) {
      const prev = locks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      locks.set(key, prev.then(() => gate));
      await prev;
      try {
        const cur = rows.get(key) ?? null;
        const { record, result } = await fn(cur);
        if (record === null) rows.delete(key);
        else rows.set(key, record);
        return result;
      } finally {
        release();
      }
    },
  };

  return { store, rows };
}

function buildTestEngine(
  store: ServerProtocolStore<string, DocPhase, DocBasis, DocFacts>,
  hooks?: {
    onCheckEffect?: (basis: DocBasis) => Promise<void>;
    onPublishEffect?: (
      basis: DocBasis,
    ) => Promise<DocBasis | undefined>;
    onCommitExternalSink?: (basis: DocBasis) => void;
  },
) {
  const docProtocol = serverProtocol<DocPhase, DocBasis>()({
    name: "DocFlow",
    basisId: (b) => b.revHash,
    facts: {
      checks: defineFact(z.object({ passed: z.literal(true) })),
      review: defineFact(
        z.object({ clean: z.literal(true), patchId: z.string() }),
        {
          renewOnBasisChange: (prev, nextBasis: DocBasis) =>
            prev.value.clean && prev.value.patchId === nextBasis.patchId
              ? { clean: true as const, patchId: nextBasis.patchId }
              : undefined,
        },
      ),
      approval: defineFact(z.object({ role: z.enum(["owner", "member"]) })),
    },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({
        revHash: z.string(),
        patchId: z.string(),
        touchesRestricted: z.boolean(),
      }),
      response: z.object({ revHash: z.string() }),
      create: ({ input }) => ({
        phase: "open",
        basis: input,
        response: { revHash: input.revHash },
      }),
    }),

    pushCommit: t.step({
      name: "pushCommit",
      allowedPhases: ["open"],
      request: z.object({
        revHash: z.string(),
        patchId: z.string(),
        touchesRestricted: z.boolean(),
      }),
      response: z.object({ revHash: z.string() }),
      apply: ({ input }) => ({
        nextBasis: input,
        response: { revHash: input.revHash },
      }),
    }),

    runChecks: t.step({
      name: "runChecks",
      allowedPhases: ["open"],
      request: z.object({}),
      response: z.object({ verifiedHash: z.string() }),
      effect: async ({ captured }) => {
        await hooks?.onCheckEffect?.(captured.basis);
      },
      apply: ({ captured }) => ({
        setFacts: { checks: { passed: true } },
        stampFactsWith: "captured",
        response: { verifiedHash: captured.basis.revHash },
      }),
    }),

    runReview: t.step({
      name: "runReview",
      allowedPhases: ["open"],
      request: z.object({}),
      response: z.object({ verifiedHash: z.string() }),
      apply: ({ captured }) => ({
        setFacts: {
          review: { clean: true, patchId: captured.basis.patchId },
        },
        stampFactsWith: "captured",
        response: { verifiedHash: captured.basis.revHash },
      }),
    }),

    approve: t.step({
      name: "approve",
      capability: t.cap<PrincipalCap>(),
      allowedPhases: ["open"],
      request: z.object({}),
      response: z.object({ role: z.enum(["owner", "member"]) }),
      when: ({ snapshot, capability }) =>
        snapshot.basis.touchesRestricted && capability.kind !== "owner"
          ? "restricted paths require owner approval"
          : null,
      apply: ({ capability }) => ({
        setFacts: { approval: { role: capability.kind } },
        stampFactsWith: "captured",
        response: { role: capability.kind },
      }),
    }),

    publish: t.step({
      name: "publish",
      capability: t.cap<PrincipalCap>(),
      allowedPhases: ["open"],
      inFlightPhase: "publishing",
      abortOnExternalBasisDrift: true,
      requireLiveFence: true,
      requires: ["checks", "review", "approval"],
      request: z.object({}),
      response: z.object({ landedHash: z.string() }),
      when: ({ snapshot }) =>
        snapshot.basis.touchesRestricted &&
          snapshot.activeFacts.approval.role !== "owner"
          ? "restricted paths require an owner approval on the live basis"
          : null,
      effect: async ({ captured }) => {
        return await hooks?.onPublishEffect?.(captured.basis);
      },
      rebasedBasisFromEffect: ({ effectResult }) =>
        effectResult
          ? {
            basis: effectResult,
            allowFactRenewal: ["review"],
            setFacts: { checks: { passed: true } },
          }
          : undefined,
      apply: ({ proof }) => {
        const landedHash = publishToMainSink(proof);
        return {
          nextPhase: "published",
          response: { landedHash },
        };
      },
    }),
  }));

  const engine = createServerProtocolEngine(docProtocol, store);

  /** External sink demanding unforgeable `TransitionProof<"DocFlow", "publish", DocBasis, ...>`. */
  function publishToMainSink(
    proof: TransitionProof<
      "DocFlow",
      "publish",
      DocBasis,
      "checks" | "review" | "approval"
    >,
  ): string {
    const verified = engine.verifyProof("publish", proof);
    hooks?.onCommitExternalSink?.(verified.basis);
    return verified.basis.revHash;
  }

  return { engine, publishToMainSink };
}

Deno.test("server protocol: basis invalidation, superseding protection, and restricted-path authority", async () => {
  let releaseFirstCheck!: () => void;
  let notifyFirstCheckStarted!: () => void;
  const firstCheckStarted = new Promise<void>((r) => {
    notifyFirstCheckStarted = r;
  });
  const firstCheckGate = new Promise<void>((r) => {
    releaseFirstCheck = r;
  });
  let checkCount = 0;
  const pauseFirstCheck = async () => {
    checkCount++;
    if (checkCount === 1) {
      notifyFirstCheckStarted();
      await firstCheckGate;
    }
  };

  const { store, rows } = createMemoryLockedStore();
  const { engine, publishToMainSink } = buildTestEngine(store, {
    onCheckEffect: () => pauseFirstCheck(),
  });
  const owner = ownerMint.mint({ actor: "sam" });
  const member = memberMint.mint({ actor: "alex" });

  await engine.execute("open", "doc-1", {
    revHash: "sha-A",
    patchId: "patch-1",
    touchesRestricted: false,
  });

  // Start slow runChecks #1 on sha-A
  const slowCheckA = engine.execute("runChecks", "doc-1", {});
  await firstCheckStarted;

  // Push sha-B (which touches restricted build paths!) while runChecks #1 is in flight!
  await engine.execute("pushCommit", "doc-1", {
    revHash: "sha-B",
    patchId: "patch-2",
    touchesRestricted: true,
  });

  // Fast runChecks #2 runs on sha-B and completes immediately
  await engine.execute("runChecks", "doc-1", {});
  await engine.execute("runReview", "doc-1", {});

  // Member trying to approve sha-B is refused (wrong-variant / authority)
  await assertRejects(
    () => engine.execute("approve", "doc-1", {}, member),
    StepRefusedError,
  );

  // Release slow runChecks #1 from sha-A — MUST NOT clobber sha-B's passed checks fact!
  releaseFirstCheck();
  await slowCheckA;

  const afterSlowFinish = rows.get("doc-1")!;
  assertEquals(afterSlowFinish.facts.checks?.basisId, "sha-B");

  // Publish before approval fails with StepNotAvailableError
  await assertRejects(
    () => engine.execute("publish", "doc-1", {}, owner),
    StepNotAvailableError,
  );

  // Compile-time check: omitting required `PrincipalCap` on `approve` is a compile error!
  // @ts-expect-error `approve` declares `capability: t.cap<PrincipalCap>()`
  const _missingCap = () => engine.execute("approve", "doc-1", {});
  void _missingCap;

  // Owner approves sha-B, then publishes cleanly
  await engine.execute("approve", "doc-1", {}, owner);
  const pub = await engine.execute("publish", "doc-1", {}, owner);
  assertEquals(pub.landedHash, "sha-B");

  // Compile-time & runtime proof unforgeability on `publishToMainSink`
  const _badCall = () => {
    // @ts-expect-error Plain object cannot forge TransitionProof symbol brand
    publishToMainSink({ protocol: "DocFlow", step: "publish" });
  };
  void _badCall;

  assertThrows(
    () =>
      publishToMainSink(
        { protocol: "DocFlow", step: "publish" } as unknown as Parameters<
          typeof publishToMainSink
        >[0],
      ),
    TypeError,
    "Forged or invalid",
  );
});

Deno.test("server protocol: phase locking during inFlightPhase and external drift rollback", async () => {
  let liveExternalBasis: DocBasis = {
    revHash: "sha-1",
    patchId: "p-1",
    touchesRestricted: false,
  };
  let notifyPublishInFlight!: () => void;
  const publishInFlight = new Promise<void>((r) => {
    notifyPublishInFlight = r;
  });
  let releasePublish!: () => void;
  const waitPublish = new Promise<void>((r) => {
    releasePublish = r;
  });

  const sinkCommits: string[] = [];
  const { store, rows } = createMemoryLockedStore(() => liveExternalBasis);
  const { engine } = buildTestEngine(store, {
    onPublishEffect: async () => {
      notifyPublishInFlight();
      await waitPublish;
      return undefined;
    },
    onCommitExternalSink: (b) => sinkCommits.push(b.revHash),
  });
  const owner = ownerMint.mint({ actor: "sam" });

  await engine.execute("open", "doc-2", liveExternalBasis);
  await engine.execute("runChecks", "doc-2", {});
  await engine.execute("runReview", "doc-2", {});
  await engine.execute("approve", "doc-2", {}, owner);

  const pubPromise = engine.execute("publish", "doc-2", {}, owner);
  await publishInFlight;

  // 1. While `inFlightPhase === "publishing"`, `pushCommit` is rejected with ProtocolConflictError!
  assertEquals(rows.get("doc-2")?.phase, "publishing");
  await assertRejects(
    () =>
      engine.execute("pushCommit", "doc-2", {
        revHash: "sha-blocked",
        patchId: "p-blocked",
        touchesRestricted: false,
      }),
    ProtocolConflictError,
  );

  // 2. Sneaky out-of-band external mutation changes liveExternalBasis while `publish` is suspended!
  liveExternalBasis = {
    revHash: "sha-sneaky",
    patchId: "p-sneaky",
    touchesRestricted: false,
  };
  releasePublish();

  // `publish` MUST abort before `onCommitExternalSink` runs, restore phase to `"open"`,
  // persist `sha-sneaky` as the observed basis, and leave all old facts stale!
  await assertRejects(() => pubPromise, ProtocolConflictError);
  assertEquals(sinkCommits, []);
  const afterAbort = rows.get("doc-2")!;
  assertEquals(afterAbort.phase, "open");
  assertEquals(afterAbort.basisId, "sha-sneaky");
  assertEquals(Object.keys(engine.activeFactsOf(afterAbort)), []);
});

Deno.test("server protocol: create mintProof verification and TransitionProof fact-set entailment", async () => {
  const { store } = createMemoryLockedStore<{
    readonly checks: { readonly passed: true };
    readonly review: { readonly clean: true };
  }>();
  let capturedCreateProof:
    | TransitionProof<"MintFlow", "createDoc", DocBasis, never>
    | undefined;

  const proto = serverProtocol<DocPhase, DocBasis>()({
    name: "MintFlow",
    basisId: (b) => b.revHash,
    facts: {
      checks: defineFact(z.object({ passed: z.literal(true) })),
      review: defineFact(z.object({ clean: z.literal(true) })),
    },
  }).transitions((t) => ({
    createDoc: t.create({
      name: "createDoc",
      request: z.object({
        revHash: z.string(),
        wrongProofHash: z.string().optional(),
      }),
      response: z.object({ ok: z.boolean() }),
      create: ({ input, mintProof }) => {
        const basis: DocBasis = {
          revHash: input.revHash,
          patchId: "p0",
          touchesRestricted: false,
        };
        capturedCreateProof = mintProof(
          input.wrongProofHash
            ? { ...basis, revHash: input.wrongProofHash }
            : basis,
        );
        return {
          phase: "open",
          basis,
          response: { ok: true },
        };
      },
    }),
    partialFinish: t.step({
      name: "partialFinish",
      allowedPhases: ["open"],
      requires: ["checks"],
      request: z.object({}),
      response: z.object({ ok: z.literal(true), echoSha: z.string() }),
      effect: ({ captured }) => ({ echoSha: captured.basis.revHash }),
      apply: ({ proof, effectResult }) => {
        // Compile-time entailment check: `proof` only verified `"checks"`, so
        // passing it to a sink demanding `"checks" | "review"` is a compile error!
        const requireBothFacts = (
          _p: TransitionProof<
            "MintFlow",
            "partialFinish",
            DocBasis,
            "checks" | "review"
          >,
        ) => {};
        const _insufficient = () => {
          // @ts-expect-error Missing `"review"` in `verifiedFactSet`
          requireBothFacts(proof);
        };
        void _insufficient;
        const sha: string = effectResult.echoSha;
        return { response: { ok: true, echoSha: sha } };
      },
    }),
  }));

  const engine = createServerProtocolEngine(proto, store);
  await engine.execute("createDoc", "m1", { revHash: "sha-init" });
  assertEquals(capturedCreateProof?.basisId, "sha-init");
  assertEquals(
    engine.verifyProof("createDoc", capturedCreateProof!).basis.revHash,
    "sha-init",
  );

  // Minting a proof for a different basis than `create` returns throws ProtocolConflictError
  await assertRejects(
    () =>
      engine.execute("createDoc", "m2", {
        revHash: "sha-real",
        wrongProofHash: "sha-fake",
      }),
    ProtocolConflictError,
  );
});
