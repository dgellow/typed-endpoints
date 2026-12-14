import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import {
  dependentStep,
  fuzzProtocol,
  protocol,
  renewing,
  revoking,
  step,
  type StepExecutor,
  YieldController,
} from "./index.ts";

const stageStep = step({
  name: "stage",
  request: z.object({ content: z.enum(["good", "bad"]) }),
  response: z.object({
    id: z.string(),
    rev: z.number().int(),
    content: z.enum(["good", "bad"]),
  }),
});

const pushStep = renewing(
  revoking(
    dependentStep({
      name: "push",
      dependsOn: stageStep,
      request: (s) =>
        z.object({
          id: z.literal(s.id),
          content: z.enum(["good", "bad"]),
        }),
      response: z.object({
        id: z.string(),
        rev: z.number().int(),
        content: z.enum(["good", "bad"]),
      }),
    }),
    ["verify"],
  ),
  stageStep,
);

const verifyStep = dependentStep({
  name: "verify",
  dependsOn: stageStep,
  request: (staged) =>
    z.object({
      id: z.literal(staged.id),
      rev: z.literal(staged.rev),
    }),
  response: z.object({
    id: z.string(),
    rev: z.number().int(),
    passed: z.boolean(),
  }),
});

const landStep = dependentStep({
  name: "land",
  dependsOn: verifyStep,
  when: (v): v is { id: string; rev: number; passed: true } =>
    v.passed === true,
  request: (v) =>
    z.object({
      id: z.literal(v.id),
      rev: z.literal(v.rev),
    }),
  response: z.object({ landedRev: z.number().int() }),
});

const ciProtocol = protocol({
  name: "ToyCiToctou",
  initial: "stage",
  terminal: ["land"],
  steps: {
    stage: stageStep,
    push: pushStep,
    verify: verifyStep,
    land: landStep,
  },
});

function makeToyServer(
  yieldCtrl: YieldController,
  buggyStampLiveHeadInsteadOfCaptured: boolean,
) {
  let nextId = 1;
  const items = new Map<
    string,
    { rev: number; content: "good" | "bad"; verifiedRev: number | null }
  >();
  const landedContents: Array<"good" | "bad"> = [];

  const executor: StepExecutor = {
    async execute(stepName, rawReq) {
      const req = rawReq as Record<string, unknown>;
      switch (stepName) {
        case "stage": {
          const id = `cs_${nextId++}`;
          const content = req.content as "good" | "bad";
          items.set(id, { rev: 1, content, verifiedRev: null });
          return { id, rev: 1, content };
        }
        case "push": {
          const id = String(req.id);
          const cur = items.get(id);
          if (!cur) throw new Error("not found");
          const next = {
            rev: cur.rev + 1,
            content: req.content as "good" | "bad",
            verifiedRev: cur.verifiedRev,
          };
          items.set(id, next);
          return { id, rev: next.rev, content: next.content };
        }
        case "verify": {
          const id = String(req.id);
          const cur = items.get(id);
          if (!cur || req.rev !== cur.rev) {
            throw new Error("stale or missing rev");
          }
          const captured = { ...cur };
          await yieldCtrl.pause("verify");
          const live = items.get(id)!;
          const passed = captured.content === "good";
          const stampedRev = buggyStampLiveHeadInsteadOfCaptured
            ? live.rev
            : captured.rev;
          if (passed) {
            items.set(id, { ...live, verifiedRev: stampedRev });
          }
          return { id, rev: stampedRev, passed };
        }
        case "land": {
          const id = String(req.id);
          const cur = items.get(id);
          if (!cur || cur.verifiedRev === null) {
            throw new Error("not verified");
          }
          if (req.rev !== cur.rev || cur.verifiedRev !== cur.rev) {
            throw new Error("unverified live head");
          }
          landedContents.push(cur.content);
          return { landedRev: cur.rev };
        }
        default:
          throw new Error(`unknown step ${stepName}`);
      }
    },
  };

  return {
    executor,
    assertInvariant: () => {
      if (landedContents.includes("bad")) {
        throw new Error('Unverified "bad" commit landed on main!');
      }
    },
  };
}

Deno.test("fuzzProtocol + YieldController + invariant: catches mid-await TOCTOU bug and passes on fenced server", async () => {
  const yieldCtrl = new YieldController();

  // 1. Fenced server: 0 findings across 40 interleaved walks
  let currentFenced = makeToyServer(yieldCtrl, false);
  const cleanReport = await fuzzProtocol(
    ciProtocol,
    () => {
      currentFenced = makeToyServer(yieldCtrl, false);
      return currentFenced.executor;
    },
    {
      seed: 42,
      runs: 40,
      interleave: { controller: yieldCtrl, probability: 0.7 },
      invariant: () => currentFenced.assertInvariant(),
    },
  );
  assertEquals(cleanReport.findings, []);
  assert(cleanReport.covered.includes("land"));

  // 2. Buggy server (stamps current live head instead of captured basis after `await`):
  //    SAME seed and generic fuzzer catches `"bad"` landing via `invariant-violated`!
  let currentBuggy = makeToyServer(yieldCtrl, true);
  const buggyReport = await fuzzProtocol(
    ciProtocol,
    () => {
      currentBuggy = makeToyServer(yieldCtrl, true);
      return currentBuggy.executor;
    },
    {
      seed: 42,
      runs: 40,
      interleave: { controller: yieldCtrl, probability: 0.7 },
      invariant: () => currentBuggy.assertInvariant(),
    },
  );
  assert(
    buggyReport.findings.some((f) => f.kind === "invariant-violated"),
    "Expected interleaved fuzzProtocol to catch TOCTOU landing of 'bad' commit",
  );
});
