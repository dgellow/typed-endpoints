import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "@std/assert";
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

Deno.test("server protocol (BasisEngineFixed): ABA A->B->A prevents stale-fact resurrection, drift bypass, delayed clobber, and enforces default live fence + compensate", async () => {
  const { store, rows } = createMemoryLockedStore();
  let releaseSlowCheck!: () => void;
  let notifySlowCheck!: () => void;
  const slowCheckStarted = new Promise<void>((r) => {
    notifySlowCheck = r;
  });
  const slowCheckGate = new Promise<void>((r) => {
    releaseSlowCheck = r;
  });

  const { engine } = buildTestEngine(store, {
    onCheckEffect: async () => {
      notifySlowCheck();
      await slowCheckGate;
    },
  });
  const owner = ownerMint.mint({ actor: "sam" });

  // 1. ABA stale-fact resurrection test:
  //    Establish `checks`, `review`, `approval` on sha-A (epoch 1) -> move to sha-B (epoch 2)
  //    -> revert to sha-A (epoch 3). Bound facts from epoch 1 MUST NOT resurrect!
  await engine.execute("open", "aba-1", {
    revHash: "sha-A",
    patchId: "p-1",
    touchesRestricted: false,
  });
  assertEquals(rows.get("aba-1")?.basisEpoch, 1);

  // Start a slow check on sha-A (epoch 1) to test delayed epoch-1 clobber against epoch-3 sha-A.
  const slowEpoch1Check = engine.execute("runChecks", "aba-1", {});
  await slowCheckStarted;

  await engine.execute("runReview", "aba-1", {});
  await engine.execute("approve", "aba-1", {}, owner);

  // Advance A (epoch 1) -> B (epoch 2) -> A (epoch 3)
  await engine.execute("pushCommit", "aba-1", {
    revHash: "sha-B",
    patchId: "p-2",
    touchesRestricted: false,
  });
  assertEquals(rows.get("aba-1")?.basisEpoch, 2);
  await engine.execute("pushCommit", "aba-1", {
    revHash: "sha-A",
    patchId: "p-1",
    touchesRestricted: false,
  });
  const atEpoch3 = rows.get("aba-1")!;
  assertEquals(atEpoch3.basisEpoch, 3);
  assertEquals(
    Object.keys(engine.activeFactsOf(atEpoch3)),
    [],
    "Epoch-1 bound facts must never resurrect on epoch-3 revisit of sha-A",
  );

  // 2. Delayed epoch-1 `stampFactsWith: "captured"` completes when live is epoch-3 sha-A:
  //    MUST NOT stamp or activate `checks` on epoch-3 sha-A!
  releaseSlowCheck();
  await slowEpoch1Check;
  const afterDelayedStamp = rows.get("aba-1")!;
  assertEquals(afterDelayedStamp.basisEpoch, 3);
  assertEquals(
    engine.activeFactsOf(afterDelayedStamp).checks,
    undefined,
    "Delayed epoch-1 captured stamp must never clobber epoch-3 sha-A",
  );

  // 3. Default live fence (`requireLiveFence` omitted -> defaults to true) +
  //    concurrent A->B->A drift detection + `compensate` hook on post-effect abort!
  let releaseEffect!: () => void;
  let notifyEffect!: () => void;
  const effectStarted = new Promise<void>((r) => {
    notifyEffect = r;
  });
  const effectGate = new Promise<void>((r) => {
    releaseEffect = r;
  });
  const compensated: Array<{ readonly token: string; readonly epoch: number }> =
    [];
  let sinkCalled = false;

  const { store: store2 } = createMemoryLockedStore<{
    readonly checks: { readonly passed: true };
  }>();
  const proto2 = serverProtocol<DocPhase, DocBasis>()({
    name: "FencedCompFlow",
    basisId: (b) => b.revHash,
    facts: {
      checks: defineFact(z.object({ passed: z.literal(true) })),
    },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({ revHash: z.string() }),
      response: z.object({ ok: z.literal(true) }),
      create: ({ input }) => ({
        phase: "open",
        basis: {
          revHash: input.revHash,
          patchId: "p",
          touchesRestricted: false,
        },
        facts: { checks: { passed: true } },
        response: { ok: true },
      }),
    }),
    move: t.step({
      name: "move",
      allowedPhases: ["open"],
      request: z.object({ revHash: z.string() }),
      response: z.object({ ok: z.literal(true) }),
      apply: ({ input }) => ({
        nextBasis: {
          revHash: input.revHash,
          patchId: "p",
          touchesRestricted: false,
        },
        response: { ok: true },
      }),
    }),
    // Note: `requireLiveFence` intentionally OMITTED — must default to `true`!
    commitWithEffect: t.step({
      name: "commitWithEffect",
      allowedPhases: ["open"],
      abortOnExternalBasisDrift: true,
      requires: ["checks"],
      request: z.object({}),
      response: z.object({ ok: z.literal(true) }),
      effect: async () => {
        notifyEffect();
        await effectGate;
        return { reservationToken: "res-42" };
      },
      compensate: ({ captured, effectResult }) => {
        compensated.push({
          token: effectResult.reservationToken,
          epoch: captured.basisEpoch,
        });
      },
      apply: () => {
        sinkCalled = true;
        return { nextPhase: "published", response: { ok: true } };
      },
    }),
  }));

  const engine2 = createServerProtocolEngine(proto2, store2);
  await engine2.execute("open", "d1", { revHash: "sha-A" });

  const inFlight = engine2.execute("commitWithEffect", "d1", {});
  await effectStarted;

  // Concurrent ABA move A (epoch 1) -> B (epoch 2) -> A (epoch 3) while effect is suspended!
  await engine2.execute("move", "d1", { revHash: "sha-B" });
  await engine2.execute("move", "d1", { revHash: "sha-A" });

  releaseEffect();
  await assertRejects(() => inFlight, ProtocolConflictError);
  assertEquals(sinkCalled, false, "apply sink must not run after ABA drift");
  assertEquals(compensated, [{ token: "res-42", epoch: 1 }]);

  // 3b. Default live fence WITHOUT `abortOnExternalBasisDrift`:
  //     Concurrent basis drift during `effect` STILL fails at the mandatory live fence
  //     with `StepNotAvailableError` instead of minting an unsound `TransitionProof`!
  let releaseUnfencedOpt!: () => void;
  let notifyUnfencedOpt!: () => void;
  const unfencedOptStarted = new Promise<void>((r) => {
    notifyUnfencedOpt = r;
  });
  const unfencedOptGate = new Promise<void>((r) => {
    releaseUnfencedOpt = r;
  });
  let badSinkRan = false;
  const { store: store3 } = createMemoryLockedStore<{
    readonly checks: { readonly passed: true };
  }>();
  const proto3 = serverProtocol<DocPhase, DocBasis>()({
    name: "DefaultLiveFenceFlow",
    basisId: (b) => b.revHash,
    facts: {
      checks: defineFact(z.object({ passed: z.literal(true) })),
    },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({ revHash: z.string() }),
      response: z.object({ ok: z.literal(true) }),
      create: ({ input }) => ({
        phase: "open",
        basis: {
          revHash: input.revHash,
          patchId: "p",
          touchesRestricted: false,
        },
        facts: { checks: { passed: true } },
        response: { ok: true },
      }),
    }),
    move: t.step({
      name: "move",
      allowedPhases: ["open"],
      request: z.object({ revHash: z.string() }),
      response: z.object({ ok: z.literal(true) }),
      apply: ({ input }) => ({
        nextBasis: {
          revHash: input.revHash,
          patchId: "p",
          touchesRestricted: false,
        },
        response: { ok: true },
      }),
    }),
    // Neither `abortOnExternalBasisDrift` nor `requireLiveFence` is set!
    commitDefault: t.step({
      name: "commitDefault",
      allowedPhases: ["open"],
      requires: ["checks"],
      request: z.object({}),
      response: z.object({ ok: z.literal(true) }),
      effect: async () => {
        notifyUnfencedOpt();
        await unfencedOptGate;
      },
      apply: () => {
        badSinkRan = true;
        return { nextPhase: "published", response: { ok: true } };
      },
    }),
  }));
  const engine3 = createServerProtocolEngine(proto3, store3);
  await engine3.execute("open", "d3", { revHash: "sha-1" });
  const inFlight3 = engine3.execute("commitDefault", "d3", {});
  await unfencedOptStarted;
  await engine3.execute("move", "d3", { revHash: "sha-2" });
  releaseUnfencedOpt();
  await assertRejects(() => inFlight3, StepNotAvailableError);
  assertEquals(
    badSinkRan,
    false,
    "default live fence must prevent unsound proof minting",
  );

  // 4. Attempting to explicitly set `requireLiveFence: false` on a step with `requires` fails closed!
  const unsafeProto = serverProtocol<DocPhase, DocBasis>()({
    name: "UnsafeFenceProto",
    basisId: (b) => b.revHash,
    facts: {
      checks: defineFact(z.object({ passed: z.literal(true) })),
    },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({ revHash: z.string() }),
      response: z.object({ ok: z.literal(true) }),
      create: ({ input }) => ({
        phase: "open",
        basis: {
          revHash: input.revHash,
          patchId: "p",
          touchesRestricted: false,
        },
        response: { ok: true },
      }),
    }),
    badStep: t.step({
      name: "badStep",
      allowedPhases: ["open"],
      requires: ["checks"],
      requireLiveFence: false,
      request: z.object({}),
      response: z.object({ ok: z.literal(true) }),
      apply: () => ({ response: { ok: true } }),
    }),
  }));
  assertThrows(
    () => createServerProtocolEngine(unsafeProto, store2),
    Error,
    "requireLiveFence=false",
  );
});

Deno.test("BasisEngine (review hardening): rebasedBasisFromEffect drift, rollback isolation, revokeFacts epoch bump, and Stage 3 compensation", async () => {
  // 1. Concurrent store move + rebasedBasisFromEffect MUST detect drift BEFORE projecting,
  //    MUST NOT run apply, MUST run compensate, and MUST NOT persist projected basis/facts.
  {
    let releaseEffect!: () => void;
    let notifyEffect!: () => void;
    const effectStarted = new Promise<void>((r) => {
      notifyEffect = r;
    });
    const effectGate = new Promise<void>((r) => {
      releaseEffect = r;
    });
    let applyCalled = false;
    let compensated = 0;

    const { store, rows } = createMemoryLockedStore<{
      readonly checks: { readonly passed: true };
      readonly projectedFact: { readonly note: string };
    }>();
    const proto = serverProtocol<DocPhase, DocBasis>()({
      name: "RebaseDriftFlow",
      basisId: (b) => b.revHash,
      facts: {
        checks: defineFact(z.object({ passed: z.literal(true) }), {
          renewOnBasisChange: (prev) => prev.value,
        }),
        projectedFact: defineFact(z.object({ note: z.string() })),
      },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({ revHash: z.string() }),
        response: z.object({ ok: z.literal(true) }),
        create: ({ input }) => ({
          phase: "open",
          basis: {
            revHash: input.revHash,
            patchId: "p",
            touchesRestricted: false,
          },
          facts: { checks: { passed: true } },
          response: { ok: true },
        }),
      }),
      move: t.step({
        name: "move",
        allowedPhases: ["open"],
        request: z.object({ revHash: z.string() }),
        response: z.object({ ok: z.literal(true) }),
        apply: ({ input }) => ({
          nextBasis: {
            revHash: input.revHash,
            patchId: "p",
            touchesRestricted: false,
          },
          response: { ok: true },
        }),
      }),
      rebaseAndCommit: t.step({
        name: "rebaseAndCommit",
        allowedPhases: ["open"],
        requires: ["checks"],
        abortOnExternalBasisDrift: true,
        request: z.object({ failApply: z.boolean().default(false) }),
        response: z.object({ ok: z.literal(true) }),
        effect: async () => {
          notifyEffect();
          await effectGate;
          return { newRev: "sha-rebased" };
        },
        rebasedBasisFromEffect: ({ captured, effectResult }) => ({
          basis: { ...captured.basis, revHash: effectResult.newRev },
          allowFactRenewal: ["checks"],
          setFacts: { projectedFact: { note: "speculative" } },
        }),
        apply: ({ input }) => {
          applyCalled = true;
          if (input.failApply) throw new Error("apply failed deliberately");
          return { nextPhase: "published", response: { ok: true } };
        },
        compensate: () => {
          compensated++;
        },
      }),
    }));

    const engine = createServerProtocolEngine(proto, store);
    await engine.execute("open", "doc-drift", { revHash: "sha-1" });
    const inflight = engine.execute("rebaseAndCommit", "doc-drift", {});
    await effectStarted;
    await engine.execute("move", "doc-drift", { revHash: "sha-concurrent" });
    releaseEffect();
    await assertRejects(() => inflight, ProtocolConflictError);
    assertEquals(applyCalled, false);
    assertEquals(compensated, 1);
    const recAfterDrift = rows.get("doc-drift")!;
    assertEquals(recAfterDrift.basisId, "sha-concurrent");
    assertEquals(recAfterDrift.facts.projectedFact, undefined);

    // 1b. Stage 3 abort (`apply` throws) MUST NOT persist speculative `rebasedBasisFromEffect` basis/facts!
    await engine.execute("open", "doc-abort", { revHash: "sha-orig" });
    const gate2Promise = engine.execute("rebaseAndCommit", "doc-abort", {
      failApply: true,
    });
    await assertRejects(() => gate2Promise, Error, "apply failed deliberately");
    const recAfterAbort = rows.get("doc-abort")!;
    assertEquals(recAfterAbort.basisId, "sha-orig");
    assertEquals(recAfterAbort.facts.projectedFact, undefined);
    assertEquals(compensated, 2);
  }

  // 2. `revokeFacts` on unchanged basisId bumps basisEpoch so delayed epoch-1
  //    `stampFactsWith: "captured"` cannot resurrect the revoked fact, while
  //    surviving facts migrate cleanly to epoch 2!
  {
    let releaseSlow!: () => void;
    let notifySlow!: () => void;
    const slowStarted = new Promise<void>((r) => {
      notifySlow = r;
    });
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const { store, rows } = createMemoryLockedStore<{
      readonly checks: { readonly passed: true };
      readonly approved: { readonly by: string };
    }>();
    const proto = serverProtocol<DocPhase, DocBasis>()({
      name: "RevokeEpochFlow",
      basisId: (b) => b.revHash,
      facts: {
        checks: defineFact(z.object({ passed: z.literal(true) })),
        approved: defineFact(z.object({ by: z.string() })),
      },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({ revHash: z.string() }),
        response: z.object({ ok: z.literal(true) }),
        create: ({ input }) => ({
          phase: "open",
          basis: {
            revHash: input.revHash,
            patchId: "p",
            touchesRestricted: false,
          },
          facts: { checks: { passed: true }, approved: { by: "alice" } },
          response: { ok: true },
        }),
      }),
      revokeChecks: t.step({
        name: "revokeChecks",
        allowedPhases: ["open"],
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        apply: () => ({
          revokeFacts: ["checks"],
          response: { ok: true },
        }),
      }),
      slowStampChecks: t.step({
        name: "slowStampChecks",
        allowedPhases: ["open"],
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        effect: async () => {
          notifySlow();
          await slowGate;
        },
        apply: () => ({
          setFacts: { checks: { passed: true } },
          stampFactsWith: "captured",
          response: { ok: true },
        }),
      }),
    }));
    const engine = createServerProtocolEngine(proto, store);
    await engine.execute("open", "doc-rev", { revHash: "sha-1" });
    assertEquals(rows.get("doc-rev")!.basisEpoch, 1);

    const slow = engine.execute("slowStampChecks", "doc-rev", {});
    await slowStarted;
    await engine.execute("revokeChecks", "doc-rev", {});

    const afterRevoke = rows.get("doc-rev")!;
    assertEquals(afterRevoke.basisId, "sha-1");
    assertEquals(afterRevoke.basisEpoch, 2);
    assertEquals(afterRevoke.facts.checks, undefined);
    assertEquals(afterRevoke.facts.approved?.basisEpoch, 2);

    releaseSlow();
    await slow;
    const afterSlow = rows.get("doc-rev")!;
    assertEquals(
      afterSlow.facts.checks,
      undefined,
      "delayed epoch-1 captured stamp must not resurrect fact revoked at epoch 2",
    );
    const active = engine.activeFactsOf(afterSlow);
    assertEquals(active.approved, { by: "alice" });
    assertEquals(active.checks, undefined);
  }

  // 3. Stage 3 `store.transact` throw restores `inFlightPhase`, runs `compensate`,
  //    preserves `originalError` when `compensate` also throws, and works on `t.create`.
  {
    const { store: baseStore, rows } = createMemoryLockedStore<{
      readonly checks: { readonly passed: true };
    }>();
    let failNextTransact = false;
    const flakyStore: typeof baseStore = {
      transact: async (k, fn) => {
        if (failNextTransact) {
          failNextTransact = false;
          throw new Error("transient sqlite busy");
        }
        return await baseStore.transact(k, fn);
      },
    };
    const compEvents: string[] = [];
    const proto = serverProtocol<DocPhase, DocBasis>()({
      name: "Stage3CompensateFlow",
      basisId: (b) => b.revHash,
      facts: {
        checks: defineFact(z.object({ passed: z.literal(true) })),
      },
    }).transitions((t) => ({
      openWithEffect: t.create({
        name: "openWithEffect",
        request: z.object({
          revHash: z.string(),
          failCreateStage3: z.boolean().default(false),
        }),
        response: z.object({ ok: z.literal(true) }),
        effect: ({ input }) => {
          if (input.failCreateStage3) failNextTransact = true;
          return Promise.resolve({ handle: "alloc-create" });
        },
        create: ({ input }) => ({
          phase: "open",
          basis: {
            revHash: input.revHash,
            patchId: "p",
            touchesRestricted: false,
          },
          facts: { checks: { passed: true } },
          response: { ok: true },
        }),
        compensate: ({ effectResult }) => {
          compEvents.push(`create:${effectResult.handle}`);
        },
      }),
      stepWithComp: t.step({
        name: "stepWithComp",
        allowedPhases: ["open"],
        inFlightPhase: "publishing",
        requires: ["checks"],
        request: z.object({ throwInCompensate: z.boolean().default(false) }),
        response: z.object({ ok: z.literal(true) }),
        effect: () => {
          failNextTransact = true;
          return Promise.resolve({ handle: "alloc-step" });
        },
        apply: () => ({ nextPhase: "published", response: { ok: true } }),
        compensate: ({ input, effectResult }) => {
          compEvents.push(`step:${effectResult.handle}`);
          if (input.throwInCompensate) {
            throw new Error("compensation cleanup also failed");
          }
        },
      }),
    }));

    const engine = createServerProtocolEngine(proto, flakyStore);
    // 3a. `t.create` Stage 3 transact failure (after `effect` ran) triggers `compensate`.
    await assertRejects(
      () =>
        engine.execute("openWithEffect", "doc-c1", {
          revHash: "sha-1",
          failCreateStage3: true,
        }),
      Error,
      "transient sqlite busy",
    );
    assertEquals(compEvents, ["create:alloc-create"]);

    // 3b. `t.step` Stage 3 transact failure restores `inFlightPhase` AND triggers `compensate`.
    await engine.execute("openWithEffect", "doc-c2", { revHash: "sha-1" });
    await assertRejects(
      () => engine.execute("stepWithComp", "doc-c2", {}),
      Error,
      "transient sqlite busy",
    );
    assertEquals(rows.get("doc-c2")!.phase, "open");
    assertEquals(compEvents, ["create:alloc-create", "step:alloc-step"]);

    // 3c. When `compensate` throws, original error is preserved with compensationError attached!
    let caught: unknown;
    try {
      await engine.execute("stepWithComp", "doc-c2", {
        throwInCompensate: true,
      });
    } catch (err) {
      caught = err;
    }
    assertInstanceOf(caught, Error);
    const cause = (caught as {
      cause?: { originalError?: unknown; compensationError?: unknown };
    })
      .cause;
    assertInstanceOf(cause?.originalError, Error);
    assertEquals(
      (cause?.originalError as Error).message,
      "transient sqlite busy",
    );
    assertInstanceOf(cause?.compensationError, Error);
    assertEquals(
      (cause?.compensationError as Error).message,
      "compensation cleanup also failed",
    );
  }
});

Deno.test("BasisEngine (second-pass hardening): revokeFacts on absent fact, requireLiveFence=false with empty requires, atomic response validation, and inFlightRevision fence", async () => {
  // H3: `revokeFacts` on a bound fact NOT YET present in `record.facts` still bumps
  // `basisEpoch` so an in-flight pre-revocation `stampFactsWith: "captured"` worker
  // cannot stamp stale checks after revocation!
  {
    let notifySlow!: () => void;
    let releaseSlow!: () => void;
    const slowStarted = new Promise<void>((r) => {
      notifySlow = r;
    });
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const { store, rows } = createMemoryLockedStore<{
      readonly checks: { readonly passed: true };
    }>();
    const proto = serverProtocol<DocPhase, DocBasis>()({
      name: "RevokeAbsentFlow",
      basisId: (b) => b.revHash,
      facts: {
        checks: defineFact(z.object({ passed: z.literal(true) })),
      },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({ revHash: z.string() }),
        response: z.object({ ok: z.literal(true) }),
        create: ({ input }) => ({
          phase: "open",
          basis: {
            revHash: input.revHash,
            patchId: "p",
            touchesRestricted: false,
          },
          response: { ok: true },
        }),
      }),
      revokeChecks: t.step({
        name: "revokeChecks",
        allowedPhases: ["open"],
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        apply: () => ({ revokeFacts: ["checks"], response: { ok: true } }),
      }),
      runChecks: t.step({
        name: "runChecks",
        allowedPhases: ["open"],
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        effect: async () => {
          notifySlow();
          await slowGate;
        },
        apply: () => ({
          setFacts: { checks: { passed: true } },
          stampFactsWith: "captured",
          response: { ok: true },
        }),
      }),
    }));
    const engine = createServerProtocolEngine(proto, store);
    await engine.execute("open", "doc-abs", { revHash: "sha-1" });
    assertEquals(rows.get("doc-abs")!.facts.checks, undefined);
    const inFlight = engine.execute("runChecks", "doc-abs", {});
    await slowStarted;
    await engine.execute("revokeChecks", "doc-abs", {});
    assertEquals(rows.get("doc-abs")!.basisEpoch, 2);
    releaseSlow();
    await inFlight;
    assertEquals(
      rows.get("doc-abs")!.facts.checks,
      undefined,
      "revoking absent bound fact must bump basisEpoch and block stale captured stamp",
    );
  }

  // H4: `requireLiveFence: false` with empty `requires` fails closed at engine startup!
  {
    const { store } = createMemoryLockedStore<{
      readonly checks: { readonly passed: true };
    }>();
    const badProto = serverProtocol<DocPhase, DocBasis>()({
      name: "UnfencedEmptyRequires",
      basisId: (b) => b.revHash,
      facts: {
        checks: defineFact(z.object({ passed: z.literal(true) })),
      },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        create: () => ({
          phase: "open",
          basis: { revHash: "sha-1", patchId: "p", touchesRestricted: false },
          response: { ok: true },
        }),
      }),
      approve: t.step({
        name: "approve",
        allowedPhases: ["open"],
        requireLiveFence: false,
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        apply: () => ({ nextPhase: "published", response: { ok: true } }),
      }),
    }));
    assertThrows(
      () => createServerProtocolEngine(badProto, store),
      Error,
      "requireLiveFence=false",
    );
  }

  // M1: Invalid response inside `execute` (`t.create` and `t.step`) rolls back store
  // atomically AND runs `compensate`!
  {
    const { store, rows } = createMemoryLockedStore<{
      readonly checks: { readonly passed: true };
    }>();
    const compEvents: string[] = [];
    const proto = serverProtocol<DocPhase, DocBasis>()({
      name: "AtomicResponseValidation",
      basisId: (b) => b.revHash,
      facts: {
        checks: defineFact(z.object({ passed: z.literal(true) })),
      },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({ badResp: z.boolean().default(false) }),
        response: z.object({ ok: z.literal(true) }),
        effect: () => Promise.resolve({ alloc: "c-alloc" }),
        create: ({ input }) => ({
          phase: "open",
          basis: { revHash: "sha-1", patchId: "p", touchesRestricted: false },
          response:
            (input.badResp ? { ok: false } : { ok: true }) as unknown as {
              readonly ok: true;
            },
        }),
        compensate: ({ effectResult }) => {
          compEvents.push(`create:${effectResult.alloc}`);
        },
      }),
      publish: t.step({
        name: "publish",
        allowedPhases: ["open"],
        inFlightPhase: "publishing",
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        effect: () => Promise.resolve({ alloc: "s-alloc" }),
        apply: () => ({
          nextPhase: "published",
          response: { ok: false } as unknown as { readonly ok: true },
        }),
        compensate: ({ effectResult }) => {
          compEvents.push(`step:${effectResult.alloc}`);
        },
      }),
    }));
    const engine = createServerProtocolEngine(proto, store);
    await assertRejects(
      () => engine.execute("open", "doc-m1-create", { badResp: true }),
      Error,
      "Invalid response",
    );
    assertEquals(rows.get("doc-m1-create"), undefined);
    assertEquals(compEvents, ["create:c-alloc"]);

    await engine.execute("open", "doc-m1-step", {});
    await assertRejects(
      () => engine.execute("publish", "doc-m1-step", {}),
      Error,
      "Invalid response",
    );
    assertEquals(rows.get("doc-m1-step")!.phase, "open");
    assertEquals(compEvents, ["create:c-alloc", "step:s-alloc"]);
  }

  // M2: `inFlightPhase` rollback fenced by `inFlightRevision` must NOT clobber
  // a newer worker's `inFlightPhase` after an admin reset!
  {
    let notifyW1!: () => void;
    let rejectW1!: (err: Error) => void;
    const w1Started = new Promise<void>((r) => {
      notifyW1 = r;
    });
    const w1Gate = new Promise<void>((_, rej) => {
      rejectW1 = rej;
    });
    let notifyW2!: () => void;
    let releaseW2!: () => void;
    const w2Started = new Promise<void>((r) => {
      notifyW2 = r;
    });
    const w2Gate = new Promise<void>((r) => {
      releaseW2 = r;
    });
    const { store, rows } = createMemoryLockedStore<{
      readonly checks: { readonly passed: true };
    }>();
    const proto = serverProtocol<DocPhase, DocBasis>()({
      name: "InFlightRevisionFence",
      basisId: (b) => b.revHash,
      facts: {
        checks: defineFact(z.object({ passed: z.literal(true) })),
      },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        create: () => ({
          phase: "open",
          basis: { revHash: "sha-1", patchId: "p", touchesRestricted: false },
          response: { ok: true },
        }),
      }),
      adminReset: t.step({
        name: "adminReset",
        allowedPhases: ["publishing"],
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        apply: () => ({ nextPhase: "open", response: { ok: true } }),
      }),
      publish: t.step({
        name: "publish",
        allowedPhases: ["open"],
        inFlightPhase: "publishing",
        request: z.object({ worker: z.enum(["w1", "w2"]) }),
        response: z.object({ ok: z.literal(true) }),
        effect: async ({ input }) => {
          if (input.worker === "w1") {
            notifyW1();
            await w1Gate;
          } else {
            notifyW2();
            await w2Gate;
          }
        },
        apply: () => ({ nextPhase: "published", response: { ok: true } }),
      }),
    }));
    const engine = createServerProtocolEngine(proto, store);
    await engine.execute("open", "doc-m2", {});
    const p1 = engine.execute("publish", "doc-m2", { worker: "w1" });
    await w1Started;
    assertEquals(rows.get("doc-m2")!.phase, "publishing");
    assertEquals(rows.get("doc-m2")!.revision, 2);

    // Admin resets stuck publishing -> open (rev 3), then Worker 2 enters publishing (rev 4)!
    await engine.execute("adminReset", "doc-m2", {});
    const p2 = engine.execute("publish", "doc-m2", { worker: "w2" });
    await w2Started;
    assertEquals(rows.get("doc-m2")!.phase, "publishing");
    assertEquals(rows.get("doc-m2")!.revision, 4);

    // Worker 1's effect now fails -> its rollback MUST NOT clobber Worker 2's rev 4 lock!
    rejectW1(new Error("w1 network fail"));
    await assertRejects(() => p1, Error, "w1 network fail");
    assertEquals(rows.get("doc-m2")!.phase, "publishing");
    assertEquals(rows.get("doc-m2")!.revision, 4);

    releaseW2();
    await p2;
    assertEquals(rows.get("doc-m2")!.phase, "published");
  }
});
