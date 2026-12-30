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

Deno.test("BasisEngine hardening: revokeFacts on absent fact, requireLiveFence=false with empty requires, atomic response validation, and inFlightRevision fence", async () => {
  // `revokeFacts` on a bound fact NOT YET present in `record.facts` still bumps
  // `basisEpoch` so an in-flight pre-revocation `stampFactsWith: "captured"` worker
  // cannot stamp stale checks after revocation.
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

  // `requireLiveFence: false` with empty `requires` fails closed at engine startup.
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

  // Invalid response inside `execute` (`t.create` and `t.step`) rolls back store
  // atomically and runs `compensate`.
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

  // `inFlightPhase` rollback fenced by `inFlightRevision` must NOT clobber
  // a newer worker's `inFlightPhase` after an admin reset.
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

Deno.test("BasisKernel (ContractCore.Protocol): idempotency replay, cross-op conflict, concurrent loser compensation, maxLedgerEntries, obligations, and abandon", async () => {
  type Phase = "draft" | "publishing" | "published" | "abandoned";
  interface Basis {
    readonly rev: string;
  }

  const createStore = () => {
    const rows = new Map<
      string,
      ProtocolRecord<Phase, Basis, {
        readonly ready: { readonly ok: true };
      }>
    >();
    const locks = new Map<string, Promise<void>>();
    const store: ServerProtocolStore<
      string,
      Phase,
      Basis,
      { readonly ready: { readonly ok: true } }
    > = {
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
  };

  // Validate fail-closed maxLedgerEntries bounds
  {
    const { store } = createStore();
    const tiny = serverProtocol<Phase, Basis>()({
      name: "TinyCap",
      basisId: (b) => b.rev,
      facts: { ready: defineFact(z.object({ ok: z.literal(true) })) },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        create: () => ({
          phase: "draft",
          basis: { rev: "r1" },
          response: { ok: true },
        }),
      }),
    }));
    assertThrows(
      () => createServerProtocolEngine(tiny, store, { maxLedgerEntries: 0 }),
      RangeError,
    );
    assertThrows(
      () => createServerProtocolEngine(tiny, store, { maxLedgerEntries: -2 }),
      RangeError,
    );
    assertThrows(
      () => createServerProtocolEngine(tiny, store, { maxLedgerEntries: 1.5 }),
      RangeError,
    );
  }

  // 1. Create & step idempotency replay + cross-op mismatch + maxLedgerEntries cap
  {
    const { store, rows } = createStore();
    let createEffects = 0;
    let publishEffects = 0;
    let bumpApplies = 0;

    const proto = serverProtocol<Phase, Basis>()({
      name: "IdempotentFlow",
      basisId: (b) => b.rev,
      facts: { ready: defineFact(z.object({ ok: z.literal(true) })) },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({ rev: z.string() }),
        response: z.object({ createdRev: z.string(), seq: z.number() }),
        effect: () => ++createEffects,
        create: ({ input, effectResult }) => ({
          phase: "draft",
          basis: { rev: input.rev },
          initialOpenObls: ["lease-0"],
          response: { createdRev: input.rev, seq: effectResult },
        }),
      }),
      bump: t.step({
        name: "bump",
        allowedPhases: ["draft"],
        request: z.object({ rev: z.string() }),
        response: z.object({ bumpedTo: z.string(), count: z.number() }),
        apply: ({ input }) => ({
          nextBasis: { rev: input.rev },
          acquireObls: [`obl-${input.rev}`],
          response: { bumpedTo: input.rev, count: ++bumpApplies },
        }),
      }),
      publish: t.step({
        name: "publish",
        allowedPhases: ["draft"],
        capability: t.cap<{ readonly actor: string }>(),
        request: z.object({}),
        response: z.object({ publishedBy: z.string(), run: z.number() }),
        effect: () => ++publishEffects,
        apply: ({ capability, effectResult }) => ({
          nextPhase: "published",
          consumeObls: ["lease-0"],
          response: { publishedBy: capability.actor, run: effectResult },
        }),
      }),
    }));

    const engine = createServerProtocolEngine(proto, store, {
      maxLedgerEntries: 2,
    });

    // Idempotent t.create: first call runs effect; replay returns exact saved response with zero effect re-run
    const c1 = await engine.execute("open", "e1", { rev: "r1" }, {
      idempotencyKey: "k-open",
    });
    assertEquals(c1, { createdRev: "r1", seq: 1 });
    const c2 = await engine.execute("open", "e1", { rev: "r999" }, {
      idempotencyKey: "k-open",
    });
    assertEquals(c2, { createdRev: "r1", seq: 1 });
    assertEquals(createEffects, 1);

    // Cross-operation reuse of same commitKey rejects with idempotency_conflict
    const mismatchErr = await assertRejects(
      () =>
        engine.execute("bump", "e1", { rev: "r2" }, {
          idempotencyKey: "k-open",
        }),
      ProtocolConflictError,
    );
    assertEquals(mismatchErr.reason, "idempotency_conflict");

    // Step with idempotencyKey + obligation acquisition
    const b1 = await engine.execute("bump", "e1", { rev: "r2" }, {
      idempotencyKey: "k-bump-1",
    });
    assertEquals(b1, { bumpedTo: "r2", count: 1 });
    assertEquals(rows.get("e1")!.openObls, ["obl-r2", "lease-0"]);

    // Publish with capability + idempotencyKey: transitions to terminal "published" and consumes "lease-0"
    const p1 = await engine.execute(
      "publish",
      "e1",
      {},
      { actor: "sam" },
      { idempotencyKey: "k-pub" },
    );
    assertEquals(p1, { publishedBy: "sam", run: 1 });
    assertEquals(rows.get("e1")!.phase, "published");
    assertEquals(rows.get("e1")!.openObls, ["obl-r2"]);

    // Post-commit retry of publish succeeds via ledger replay EVEN THOUGH phase is now "published" (not in allowedPhases)
    const p2 = await engine.execute(
      "publish",
      "e1",
      {},
      { actor: "someone-else" },
      { idempotencyKey: "k-pub" },
    );
    assertEquals(p2, { publishedBy: "sam", run: 1 });
    assertEquals(publishEffects, 1);

    // Ledger bounded to maxLedgerEntries = 2 (k-pub, k-bump-1 retained; oldest k-open evicted)
    assertEquals(
      rows.get("e1")!.ledger?.map((e) => e.commitKey),
      ["k-pub", "k-bump-1"],
    );
  }

  // 2. Concurrent duplicate-key loser compensation on BOTH t.create and t.step
  {
    const { store } = createStore();
    let createArrived = 0;
    let releaseCreate!: () => void;
    let notifyBothCreate!: () => void;
    const bothCreateReady = new Promise<void>((r) => {
      notifyBothCreate = r;
    });
    const createGate = new Promise<void>((r) => {
      releaseCreate = r;
    });

    let stepArrived = 0;
    let releaseStep!: () => void;
    let notifyBothStep!: () => void;
    const bothStepReady = new Promise<void>((r) => {
      notifyBothStep = r;
    });
    const stepGate = new Promise<void>((r) => {
      releaseStep = r;
    });

    const compensatedCreates: string[] = [];
    const compensatedSteps: string[] = [];

    const proto = serverProtocol<Phase, Basis>()({
      name: "ConcurrentIdem",
      basisId: (b) => b.rev,
      facts: { ready: defineFact(z.object({ ok: z.literal(true) })) },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({ worker: z.string() }),
        response: z.object({ winner: z.string() }),
        effect: async ({ input }) => {
          createArrived++;
          if (createArrived === 2) notifyBothCreate();
          await createGate;
          return `res-${input.worker}`;
        },
        compensate: ({ effectResult }) => {
          compensatedCreates.push(effectResult);
        },
        create: ({ input }) => ({
          phase: "draft",
          basis: { rev: "r1" },
          response: { winner: input.worker },
        }),
      }),
      publish: t.step({
        name: "publish",
        allowedPhases: ["draft"],
        request: z.object({ worker: z.string() }),
        response: z.object({ winner: z.string() }),
        effect: async ({ input }) => {
          stepArrived++;
          if (stepArrived === 2) notifyBothStep();
          await stepGate;
          return `pub-${input.worker}`;
        },
        compensate: ({ effectResult }) => {
          compensatedSteps.push(effectResult);
        },
        apply: ({ input }) => ({
          nextPhase: "published",
          response: { winner: input.worker },
        }),
      }),
    }));

    const engine = createServerProtocolEngine(proto, store);

    // Concurrent t.create race with identical idempotencyKey
    const cA = engine.execute("open", "race-1", { worker: "A" }, {
      idempotencyKey: "idem-open",
    });
    const cB = engine.execute("open", "race-1", { worker: "B" }, {
      idempotencyKey: "idem-open",
    });
    await bothCreateReady;
    releaseCreate();
    const [resCA, resCB] = await Promise.all([cA, cB]);
    assertEquals(resCA, resCB);
    assertEquals(compensatedCreates.length, 1);

    // Concurrent t.step race with identical idempotencyKey
    const sA = engine.execute("publish", "race-1", { worker: "A" }, {
      idempotencyKey: "idem-pub",
    });
    const sB = engine.execute("publish", "race-1", { worker: "B" }, {
      idempotencyKey: "idem-pub",
    });
    await bothStepReady;
    releaseStep();
    const [resSA, resSB] = await Promise.all([sA, sB]);
    assertEquals(resSA, resSB);
    assertEquals(compensatedSteps.length, 1);
  }

  // 3. abandon() drains openObls and fences in-flight workers (including rollback)
  {
    const { store, rows } = createStore();
    let notifyInFlight!: () => void;
    const inFlightStarted = new Promise<void>((r) => {
      notifyInFlight = r;
    });
    let rejectEffect!: (err: Error) => void;
    const effectGate = new Promise<void>((_, rej) => {
      rejectEffect = rej;
    });

    const proto = serverProtocol<Phase, Basis>()({
      name: "AbandonFlow",
      basisId: (b) => b.rev,
      facts: { ready: defineFact(z.object({ ok: z.literal(true) })) },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        create: () => ({
          phase: "draft",
          basis: { rev: "r1" },
          initialOpenObls: ["gpu-slot-1", "temp-branch"],
          response: { ok: true },
        }),
      }),
      publish: t.step({
        name: "publish",
        allowedPhases: ["draft"],
        inFlightPhase: "publishing",
        request: z.object({}),
        response: z.object({ ok: z.literal(true) }),
        effect: async () => {
          notifyInFlight();
          await effectGate;
        },
        apply: () => ({ nextPhase: "published", response: { ok: true } }),
      }),
    }));

    const engine = createServerProtocolEngine(proto, store);

    // Abandoning a missing entity is a clean no-op
    assertEquals(await engine.abandon("missing", "abandoned"), {
      abandoned: false,
      dischargedObls: [],
    });

    await engine.execute("open", "e-ab", {});
    const inFlight = engine.execute("publish", "e-ab", {});
    await inFlightStarted;
    assertEquals(rows.get("e-ab")!.phase, "publishing");

    // Abandon while worker is in-flight: drains all obligations and bumps revision
    const abRes = await engine.abandon("e-ab", "abandoned");
    assertEquals(abRes, {
      abandoned: true,
      dischargedObls: ["gpu-slot-1", "temp-branch"],
    });
    assertEquals(rows.get("e-ab")!.phase, "abandoned");
    assertEquals(rows.get("e-ab")!.openObls, []);

    // When the in-flight worker fails and runs restoreInFlightPhaseOnAbort,
    // its stale revision MUST NOT revert "abandoned" back to "draft"!
    rejectEffect(new Error("worker cancelled"));
    await assertRejects(() => inFlight, Error, "worker cancelled");
    assertEquals(rows.get("e-ab")!.phase, "abandoned");
  }

  // 4. Regression tests for same-basis revoke, obligation consumption, capability overloads, and idempotent replay
  {
    const { store, rows } = createStore();
    let observerCalls = 0;
    let observerThrows = false;
    const observedStore: ServerProtocolStore<
      string,
      Phase,
      Basis,
      { readonly ready: { readonly ok: true } }
    > = {
      transact: (k, fn) => store.transact(k, fn),
      observeLiveBasis: (_k, cur) => {
        observerCalls++;
        if (observerThrows) throw new Error("external worktree deleted");
        return cur.basis;
      },
    };

    let releaseDelayedStamp!: () => void;
    let notifyStampPaused!: () => void;
    const stampPaused = new Promise<void>((r) => {
      notifyStampPaused = r;
    });
    const stampGate = new Promise<void>((r) => {
      releaseDelayedStamp = r;
    });

    let oblCompensated = 0;
    let bumpCount = 0;
    let capUndefCount = 0;
    let finishCount = 0;

    const proto = serverProtocol<Phase, Basis>()({
      name: "HardeningRegressions",
      basisId: (b) => b.rev,
      facts: { ready: defineFact(z.object({ ok: z.literal(true) })) },
    }).transitions((t) => ({
      open: t.create({
        name: "open",
        request: z.object({ rev: z.string() }),
        response: z.object({ ok: z.literal(true) }),
        create: ({ input }) => ({
          phase: "draft",
          basis: { rev: input.rev },
          initialOpenObls: ["single-use-tok"],
          response: { ok: true },
        }),
      }),
      delayedStamp: t.step({
        name: "delayedStamp",
        allowedPhases: ["draft"],
        request: z.object({}),
        response: z.object({ stamped: z.literal(true) }),
        effect: async () => {
          notifyStampPaused();
          await stampGate;
        },
        apply: () => ({
          setFacts: { ready: { ok: true } },
          stampFactsWith: "captured",
          response: { stamped: true },
        }),
      }),
      rebasedSameBasisRevoke: t.step({
        name: "rebasedSameBasisRevoke",
        allowedPhases: ["draft"],
        request: z.object({}),
        response: z.object({ revoked: z.literal(true) }),
        effect: () => "same-basis",
        rebasedBasisFromEffect: ({ captured }) => ({
          // Projects the UNCHANGED basisId — must NOT suppress revokeFacts epoch bump!
          basis: captured.basis,
        }),
        apply: () => ({
          revokeFacts: ["ready"],
          response: { revoked: true },
        }),
      }),
      spendTok: t.step({
        name: "spendTok",
        allowedPhases: ["draft", "abandoned"],
        request: z.object({ tok: z.string() }),
        response: z.object({ spent: z.string() }),
        effect: () => "side-effect",
        compensate: () => {
          oblCompensated++;
        },
        apply: ({ input }) => ({
          consumeObls: [input.tok],
          response: { spent: input.tok },
        }),
      }),
      capUndefStep: t.step({
        name: "capUndefStep",
        allowedPhases: ["draft"],
        capability: t.cap<undefined>(),
        request: z.object({}),
        response: z.object({ n: z.number() }),
        apply: () => ({ response: { n: ++capUndefCount } }),
      }),
      capNeverStep: t.step({
        name: "capNeverStep",
        allowedPhases: ["draft"],
        capability: t.cap<never>(),
        request: z.object({}),
        response: z.object({ n: z.number() }),
        apply: () => ({ response: { n: 0 } }),
      }),
      noCapStep: t.step({
        name: "noCapStep",
        allowedPhases: ["draft"],
        request: z.object({}),
        response: z.object({ n: z.number() }),
        apply: () => ({ response: { n: ++bumpCount } }),
      }),
      finish: t.step({
        name: "finish",
        allowedPhases: ["draft"],
        request: z.object({}),
        response: z.object({ done: z.number() }),
        apply: () => ({
          nextPhase: "published",
          response: { done: ++finishCount },
        }),
      }),
    }));

    const engine = createServerProtocolEngine(proto, observedStore);

    // rebasedBasisFromEffect returning unchanged basisId + revokeFacts must bump epoch
    // and block a delayed stampFactsWith: "captured" worker.
    await engine.execute("open", "c1", { rev: "sha-A" });
    assertEquals(rows.get("c1")!.basisEpoch, 1);
    const pendingStamp = engine.execute("delayedStamp", "c1", {});
    await stampPaused;
    await engine.execute("rebasedSameBasisRevoke", "c1", {});
    assertEquals(rows.get("c1")!.basisEpoch, 2);
    releaseDelayedStamp();
    await pendingStamp;
    assertEquals(engine.activeFactsOf(rows.get("c1")!).ready, undefined);

    // consumeObls fails closed on absent token, double-spend, and post-abandon.
    const missErr = await assertRejects(
      () => engine.execute("spendTok", "c1", { tok: "does-not-exist" }),
      ProtocolConflictError,
    );
    assertEquals(missErr.reason, "missing_obligation");
    assertEquals(oblCompensated, 1);
    assertEquals(rows.get("c1")!.openObls, ["single-use-tok"]);

    // First spend succeeds
    assertEquals(
      await engine.execute("spendTok", "c1", { tok: "single-use-tok" }),
      { spent: "single-use-tok" },
    );
    assertEquals(rows.get("c1")!.openObls, []);

    // Double spend fails closed and compensates
    const doubleSpendErr = await assertRejects(
      () => engine.execute("spendTok", "c1", { tok: "single-use-tok" }),
      ProtocolConflictError,
    );
    assertEquals(doubleSpendErr.reason, "missing_obligation");
    assertEquals(oblCompensated, 2);

    // Distinguish omitted capability, `t.cap<undefined>()`, and `t.cap<never>()`,
    // and reject passing two simultaneous ExecuteOptions objects to capability-free steps.
    void (() =>
      // @ts-expect-error capability: t.cap<undefined>() rejects ExecuteOptions in slot 0
      engine.execute("capUndefStep", "c1", {}, { idempotencyKey: "bad" }));
    void (() =>
      // @ts-expect-error capability: t.cap<never>() is genuinely uncallable without a `never` value
      engine.execute("capNeverStep", "c1", {}));
    void (() =>
      // @ts-expect-error capability: t.cap<never>() rejects `undefined` capability
      engine.execute("capNeverStep", "c1", {}, undefined));
    void (() =>
      engine.execute(
        "noCapStep",
        "c1",
        {},
        // @ts-expect-error capability-free step rejects two simultaneous ExecuteOptions arguments
        { idempotencyKey: "first" },
        { idempotencyKey: "second" },
      ));
    const cu1 = await engine.execute("capUndefStep", "c1", {}, undefined, {
      idempotencyKey: "k-cu",
    });
    const cu2 = await engine.execute("capUndefStep", "c1", {}, undefined, {
      idempotencyKey: "k-cu",
    });
    assertEquals(cu1, { n: 1 });
    assertEquals(cu2, { n: 1 });
    assertEquals(capUndefCount, 1);

    const nc1 = await engine.execute(
      "noCapStep",
      "c1",
      {},
      { idempotencyKey: "k-nc" },
    );
    const nc2 = await engine.execute(
      "noCapStep",
      "c1",
      {},
      undefined,
      { idempotencyKey: "k-nc" },
    );
    assertEquals(nc1, { n: 1 });
    assertEquals(nc2, { n: 1 });
    assertEquals(bumpCount, 1);

    // Idempotent replay skips observeLiveBasis even when external state is deleted.
    const f1 = await engine.execute("finish", "c1", {}, {
      idempotencyKey: "k-fin",
    });
    assertEquals(f1, { done: 1 });
    const callsBeforeReplay = observerCalls;
    observerThrows = true;
    const f2 = await engine.execute("finish", "c1", {}, {
      idempotencyKey: "k-fin",
    });
    assertEquals(f2, { done: 1 });
    assertEquals(observerCalls, callsBeforeReplay);
    assertEquals(finishCount, 1);

    // Post-abandon spend also fails closed with missing_obligation
    observerThrows = false;
    await engine.execute("open", "c1-ab", { rev: "sha-B" });
    await engine.abandon("c1-ab", "abandoned");
    const postAbErr = await assertRejects(
      () => engine.execute("spendTok", "c1-ab", { tok: "single-use-tok" }),
      ProtocolConflictError,
    );
    assertEquals(postAbErr.reason, "missing_obligation");
  }
});

Deno.test("BasisKernel stale-fact retention: drift preserves storedFacts, reports structured staleBasisId, and fences legacy epochless ABA", async () => {
  type Phase = "open" | "draining" | "landed";
  interface Basis {
    readonly headSha: string;
    readonly ff: 0 | 1;
  }
  interface Facts {
    readonly queueRebase: { readonly verifiedHead: string };
  }

  const rows = new Map<string, ProtocolRecord<Phase, Basis, Facts>>();
  let liveBasis: Basis = { headSha: "head-1", ff: 1 };

  let notifyEffect!: () => void;
  let releaseEffect!: () => void;
  const effectStarted = new Promise<void>((r) => {
    notifyEffect = r;
  });
  const effectGate = new Promise<void>((r) => {
    releaseEffect = r;
  });

  const store: ServerProtocolStore<string, Phase, Basis, Facts> = {
    async transact(key, fn) {
      const cur = rows.get(key) ?? null;
      const out = await fn(cur);
      if (out.record === null) rows.delete(key);
      else rows.set(key, out.record);
      return out.result;
    },
    observeLiveBasis: () => liveBasis,
  };

  const proto = serverProtocol<Phase, Basis>()({
    name: "MergeQueueStaleFacts",
    basisId: (b) => `${b.headSha}|ff=${b.ff}`,
    facts: {
      queueRebase: defineFact(z.object({ verifiedHead: z.string() })),
    },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({ withRebase: z.boolean().default(true) }),
      response: z.object({ ok: z.literal(true) }),
      create: ({ input }) => ({
        phase: "open",
        basis: liveBasis,
        facts: input.withRebase
          ? { queueRebase: { verifiedHead: liveBasis.headSha } }
          : undefined,
        response: { ok: true },
      }),
    }),
    beginQueueDrain: t.step({
      name: "beginQueueDrain",
      allowedPhases: ["open"],
      request: z.object({}),
      response: z.object({
        sawStaleInWhen: z.boolean(),
        sawStaleInApply: z.string().nullable(),
        activeWasEmpty: z.boolean(),
      }),
      when: ({ snapshot }) => {
        const prev = snapshot.storedFacts.queueRebase;
        if (!prev) return "head_moved";
        if (prev.basis.headSha !== snapshot.basis.headSha) return "head_moved";
        return null;
      },
      apply: ({ captured, live }) => ({
        nextPhase: "draining",
        response: {
          sawStaleInWhen: captured.storedFacts.queueRebase !== undefined,
          sawStaleInApply: live.storedFacts.queueRebase?.basisId ?? null,
          activeWasEmpty: live.activeFacts.queueRebase === undefined,
        },
      }),
    }),
    commitLand: t.step({
      name: "commitLand",
      allowedPhases: ["open", "draining"],
      requires: ["queueRebase"],
      request: z.object({ waitForDrift: z.boolean().default(false) }),
      response: z.object({ landed: z.literal(true) }),
      effect: async ({ input }) => {
        if (input.waitForDrift) {
          notifyEffect();
          await effectGate;
        }
      },
      apply: () => ({ nextPhase: "landed", response: { landed: true } }),
    }),
    revokeRebase: t.step({
      name: "revokeRebase",
      allowedPhases: ["open"],
      request: z.object({}),
      response: z.object({ ok: z.literal(true) }),
      apply: () => ({ revokeFacts: ["queueRebase"], response: { ok: true } }),
    }),
  }));

  const engine = createServerProtocolEngine(proto, store);

  // 1. Missing (never established) fact reports reason="missing", staleBasisId=undefined.
  await engine.execute("open", "missing-case", { withRebase: false });
  const neverErr = await assertRejects(
    () => engine.execute("commitLand", "missing-case", {}),
    StepNotAvailableError,
  );
  assertEquals(neverErr.reason, "missing");
  assertEquals(neverErr.staleBasisId, undefined);
  assertEquals(
    neverErr.message.includes("has not been established"),
    true,
  );

  // 2. Out-of-band drift (ff=1 -> ff=0, same headSha):
  //    - commitLand fails in Stage 1 capture with reason="stale" and staleBasisId="head-1|ff=1"
  //    - storedFacts retains queueRebase so beginQueueDrain succeeds in when() and apply()
  //    - activeFacts strictly excludes the stale fact
  await engine.execute("open", "cs-1", { withRebase: true });
  liveBasis = { headSha: "head-1", ff: 0 };

  const captureStaleErr = await assertRejects(
    () => engine.execute("commitLand", "cs-1", {}),
    StepNotAvailableError,
  );
  assertEquals(captureStaleErr.reason, "stale");
  assertEquals(captureStaleErr.staleBasisId, "head-1|ff=1");
  assertEquals(
    captureStaleErr.message,
    'Fact "queueRebase" required by "commitLand" is stale for current basis "head-1|ff=0" (was stamped on "head-1|ff=1")',
  );

  const drainRes = await engine.execute("beginQueueDrain", "cs-1", {});
  assertEquals(drainRes, {
    sawStaleInWhen: true,
    sawStaleInApply: "head-1|ff=1",
    activeWasEmpty: true,
  });

  // 3. Stage 3 live-fence drift during async effect ALSO reports reason="stale" and staleBasisId.
  liveBasis = { headSha: "head-2", ff: 1 };
  await engine.execute("open", "cs-2", { withRebase: true });
  const inFlightLand = engine.execute("commitLand", "cs-2", {
    waitForDrift: true,
  });
  await effectStarted;
  liveBasis = { headSha: "head-2", ff: 0 };
  releaseEffect();
  const fenceStaleErr = await assertRejects(
    () => inFlightLand,
    StepNotAvailableError,
  );
  assertEquals(fenceStaleErr.reason, "stale");
  assertEquals(fenceStaleErr.staleBasisId, "head-2|ff=1");
  assertEquals(
    fenceStaleErr.message,
    'Fact "queueRebase" required by "commitLand" is stale for current basis "head-2|ff=0" (was stamped on "head-2|ff=1")',
  );

  // 4. Legacy epochless record (basisEpoch: undefined) across ABA cycle A -> B -> A:
  //    advance_basis fences the legacy slot to epoch 0 so it NEVER resurrects on return to A,
  //    while still reporting reason="stale" and staleBasisId="head-legacy|ff=1".
  liveBasis = { headSha: "head-legacy", ff: 1 };
  rows.set("cs-legacy", {
    revision: 1,
    phase: "open",
    basis: liveBasis,
    basisId: "head-legacy|ff=1",
    facts: {
      queueRebase: {
        value: { verifiedHead: "head-legacy" },
        basis: liveBasis,
        basisId: "head-legacy|ff=1",
        establishedAt: "2026-01-01T00:00:00.000Z",
      },
    },
  });
  // Drift A -> B
  liveBasis = { headSha: "head-legacy", ff: 0 };
  await assertRejects(
    () => engine.execute("commitLand", "cs-legacy", {}),
    StepNotAvailableError,
  );
  assertEquals(rows.get("cs-legacy")!.basisEpoch, 1);
  assertEquals(rows.get("cs-legacy")!.facts.queueRebase?.basisEpoch, 0);
  // Drift B -> A (ABA return)
  liveBasis = { headSha: "head-legacy", ff: 1 };
  const abaErr = await assertRejects(
    () => engine.execute("commitLand", "cs-legacy", {}),
    StepNotAvailableError,
  );
  assertEquals(rows.get("cs-legacy")!.basisEpoch, 2);
  assertEquals(
    engine.activeFactsOf(rows.get("cs-legacy")!).queueRebase,
    undefined,
  );
  assertEquals(abaErr.reason, "stale");
  assertEquals(abaErr.staleBasisId, "head-legacy|ff=1");
  assertEquals(
    abaErr.message,
    'Fact "queueRebase" required by "commitLand" is stale for current basis "head-legacy|ff=1" (was stamped on an earlier epoch of "head-legacy|ff=1")',
  );

  // 5. Explicit revokeFacts removes the slot so subsequent commitLand reports reason="missing".
  liveBasis = { headSha: "head-3", ff: 1 };
  await engine.execute("open", "cs-rev", { withRebase: true });
  await engine.execute("revokeRebase", "cs-rev", {});
  assertEquals(rows.get("cs-rev")!.facts.queueRebase, undefined);
  const revErr = await assertRejects(
    () => engine.execute("commitLand", "cs-rev", {}),
    StepNotAvailableError,
  );
  assertEquals(revErr.reason, "missing");
  assertEquals(revErr.staleBasisId, undefined);
});

Deno.test("observeLiveBasis refreshes non-key TBasis fields on same basisId without bumping epoch or invalidating bound facts", async () => {
  type Phase = "open" | "landed";
  interface Basis {
    readonly headSha: string;
    readonly baseIsAncestorOfHead: boolean;
    readonly openContentions: number;
  }
  interface Facts {
    readonly checks: { readonly ok: true };
  }

  const rows = new Map<string, ProtocolRecord<Phase, Basis, Facts>>();
  let liveBasis: Basis = {
    headSha: "sha-1",
    baseIsAncestorOfHead: true,
    openContentions: 0,
  };

  let notifyEffect!: () => void;
  let releaseEffect!: () => void;
  const effectStarted = new Promise<void>((r) => {
    notifyEffect = r;
  });
  const effectGate = new Promise<void>((r) => {
    releaseEffect = r;
  });

  const store: ServerProtocolStore<string, Phase, Basis, Facts> = {
    async transact(key, fn) {
      const cur = rows.get(key) ?? null;
      const out = await fn(cur);
      if (out.record === null) rows.delete(key);
      else rows.set(key, out.record);
      return out.result;
    },
    transactSync(key, fn) {
      const cur = rows.get(key) ?? null;
      const out = fn(cur);
      if (out.record === null) rows.delete(key);
      else rows.set(key, out.record);
      return out.result;
    },
    observeLiveBasis: () => liveBasis,
    observeLiveBasisSync: () => liveBasis,
  };

  const proto = serverProtocol<Phase, Basis>()({
    name: "SameBasisIdRefresh",
    // Only headSha invalidates facts; baseIsAncestorOfHead & openContentions are live non-key fields.
    basisId: (b) => b.headSha,
    facts: {
      checks: defineFact(z.object({ ok: z.literal(true) })),
    },
  }).transitions((t) => ({
    open: t.create({
      name: "open",
      request: z.object({}),
      response: z.object({ ok: z.literal(true) }),
      create: () => ({
        phase: "open",
        basis: liveBasis,
        facts: { checks: { ok: true } },
        response: { ok: true },
      }),
    }),
    land: t.step({
      name: "land",
      allowedPhases: ["open"],
      requires: ["checks"],
      request: z.object({ pauseInEffect: z.boolean().default(false) }),
      response: z.object({
        capturedContentions: z.number(),
        liveContentions: z.number(),
        proofContentions: z.number(),
      }),
      when: ({ snapshot }) => {
        if (!snapshot.basis.baseIsAncestorOfHead) {
          return "base moved ahead of verified commit";
        }
        return null;
      },
      effect: async ({ input }) => {
        if (input.pauseInEffect) {
          notifyEffect();
          await effectGate;
        }
      },
      apply: ({ captured, live, proof }) => ({
        nextPhase: "landed",
        response: {
          capturedContentions: captured.basis.openContentions,
          liveContentions: live.basis.openContentions,
          proofContentions: proof.basis.openContentions,
        },
      }),
    }),
    syncTouch: t.step({
      name: "syncTouch",
      allowedPhases: ["open"],
      requires: ["checks"],
      request: z.object({}),
      response: z.object({ contentions: z.number() }),
      when: ({ snapshot }) =>
        snapshot.basis.baseIsAncestorOfHead ? null : "base_moved",
      apply: ({ live }) => ({
        response: { contentions: live.basis.openContentions },
      }),
    }),
  }));

  const engine = createServerProtocolEngine(proto, store);

  // 1. Stage 1 when() sees refreshed baseIsAncestorOfHead=false on same basisId,
  //    without bumping basisEpoch or invalidating `checks`.
  await engine.execute("open", "e1", {});
  assertEquals(rows.get("e1")!.basisEpoch, 1);
  liveBasis = {
    headSha: "sha-1",
    baseIsAncestorOfHead: false,
    openContentions: 2,
  };
  await assertRejects(
    () => engine.execute("land", "e1", {}),
    StepRefusedError,
    "base moved ahead of verified commit",
  );
  assertEquals(rows.get("e1")!.basisEpoch, 1);
  assertEquals(engine.activeFactsOf(rows.get("e1")!).checks, { ok: true });

  // 2. Stage 3 when() sees non-key basis change that occurred mid-effect on same basisId.
  liveBasis = {
    headSha: "sha-1",
    baseIsAncestorOfHead: true,
    openContentions: 1,
  };
  const midEffectLand = engine.execute("land", "e1", { pauseInEffect: true });
  await effectStarted;
  liveBasis = {
    headSha: "sha-1",
    baseIsAncestorOfHead: false,
    openContentions: 3,
  };
  releaseEffect();
  await assertRejects(
    () => midEffectLand,
    StepRefusedError,
    "base moved ahead of verified commit",
  );
  assertEquals(rows.get("e1")!.basisEpoch, 1);

  // 3. Successful execute() and executeSync() pass fresh non-key fields into apply,
  //    proof.basis, and committed record.basis without bumping basisEpoch.
  liveBasis = {
    headSha: "sha-1",
    baseIsAncestorOfHead: true,
    openContentions: 4,
  };
  const syncRes = engine.executeSync("syncTouch", "e1", {});
  assertEquals(syncRes, { contentions: 4 });
  assertEquals(rows.get("e1")!.basis.openContentions, 4);
  assertEquals(rows.get("e1")!.basisEpoch, 1);

  liveBasis = {
    headSha: "sha-1",
    baseIsAncestorOfHead: true,
    openContentions: 7,
  };
  const landRes = await engine.execute("land", "e1", {});
  assertEquals(landRes, {
    capturedContentions: 7,
    liveContentions: 7,
    proofContentions: 7,
  });
  assertEquals(rows.get("e1")!.basis.openContentions, 7);
  assertEquals(rows.get("e1")!.basisEpoch, 1);
});
