/**
 * Protocol fuzzing: the calls the types forbid, sent to a server.
 *
 * A session stops a client from calling `exchange` before `authorize`, or
 * from spending an authorization code twice. That says nothing about the
 * server: whether it refuses those calls when a client that does not use
 * the types sends them.
 *
 * `fuzzProtocol()` walks a protocol the way a session allows, with
 * generated requests, and at every state it reaches it also sends the
 * calls the protocol forbids there, past the session, straight to the
 * executor:
 *
 * - `before-dependency`: a step whose dependency has not run
 * - `wrong-variant`: a step whose `when` condition the earlier response
 *   does not meet, or whose forwarded field has no value
 * - `revoked`: a step whose dependency was revoked; where the step ran
 *   before, the request it sent then is sent again (a replay)
 * - `forged`: an available step, with a request built for another earlier
 *   response than the one the server gave
 *
 * A forbidden call the server answers as if it were allowed is a finding.
 * Whether it is a defect is for the protocol's author to say: for a
 * credential it is, for a stateless lookup it may be the protocol that is
 * stricter than the server needs.
 *
 * The walk is driven by a seeded generator: a report names the seed and
 * each finding carries the calls that led to it.
 *
 * @module
 */

import type { z } from "zod";

import {
  arbitrary,
  ArbitraryError,
  type Random,
  seededRandom,
} from "../core/arbitrary.ts";
import { zodType } from "../core/zod_internals.ts";
import {
  type ExecutionContext,
  requestSchemaOf,
  responsesAfter,
  type StepExecutor,
} from "./client.ts";
import { StepNotAvailableError, StepRefusedError } from "./errors.ts";
import { type FieldMapping, mappedValue } from "./mapping.ts";
import type { AnyStep, Protocol } from "./types.ts";

// =============================================================================
// Types
// =============================================================================

/** Why the protocol forbids a call. */
export type ForbiddenReason =
  | "before-dependency"
  | "wrong-variant"
  | "revoked"
  | "forged";

/** Every reason, in the order they are reported. */
export const FORBIDDEN_REASONS: readonly ForbiddenReason[] = [
  "before-dependency",
  "wrong-variant",
  "revoked",
  "forged",
];

/** A call the walk made and the server accepted. */
export interface FuzzCall {
  /** Name of the step. */
  readonly step: string;
  /** The request that was sent. */
  readonly request: unknown;
  /** The response, parsed by the step's schema. */
  readonly response: unknown;
}

/** Something a fuzz run found. */
export type FuzzFinding =
  | {
    /** The server accepted a call the protocol forbids. */
    readonly kind: "forbidden-accepted";
    /** Why the call is forbidden. */
    readonly reason: ForbiddenReason;
    /** Whether the request is one the server accepted earlier, sent again. */
    readonly replay: boolean;
    /** Index of the walk. */
    readonly run: number;
    /** Name of the step. */
    readonly step: string;
    /** The request that was sent. */
    readonly request: unknown;
    /** What the server answered. */
    readonly response: unknown;
    /** The accepted calls before it, in order. */
    readonly history: readonly FuzzCall[];
  }
  | {
    /** The server refused a call the protocol allows. */
    readonly kind: "allowed-refused";
    /** Index of the walk. */
    readonly run: number;
    /** Name of the step. */
    readonly step: string;
    /** The request that was sent. */
    readonly request: unknown;
    /** What the executor threw. */
    readonly error: unknown;
    /** The accepted calls before it, in order. */
    readonly history: readonly FuzzCall[];
  }
  | {
    /** The server's answer to an allowed call does not fit the schema. */
    readonly kind: "invalid-response";
    /** Index of the walk. */
    readonly run: number;
    /** Name of the step. */
    readonly step: string;
    /** The request that was sent. */
    readonly request: unknown;
    /** What the server answered. */
    readonly response: unknown;
    /** The schema's first complaint. */
    readonly issue: string;
    /** The accepted calls before it, in order. */
    readonly history: readonly FuzzCall[];
  }
  | {
    /** A global post-step or post-fault invariant threw an error. */
    readonly kind: "invariant-violated";
    /** Index of the walk. */
    readonly run: number;
    /** Name of the step or fault after which the invariant failed. */
    readonly step: string;
    /** The request that was sent. */
    readonly request: unknown;
    /** Error message raised by `invariant`. */
    readonly issue: string;
    /** The accepted calls and faults up to the failure, in order. */
    readonly history: readonly FuzzCall[];
  };

/**
 * Deterministic single-shot suspension controller for discovering mid-`await`
 * TOCTOU races during `fuzzProtocol()`.
 *
 * When unarmed (normal production or non-interleaved runs), `pause()` is a
 * zero-cost no-op. When armed by `fuzzProtocol()`, the first `pause()` call
 * parks the in-flight async step, lets the fuzzer fire a concurrent step,
 * forbidden probe, or fault while the step is suspended, and then resumes it.
 */
export class YieldController {
  private armed = false;
  private notifyParked: ((point: string) => void) | null = null;
  private parkedWaiters: Array<() => void> = [];

  /** Yield point placed at an async I/O boundary inside an executor/service. */
  pause(point = "default"): Promise<void> {
    if (!this.armed) return Promise.resolve();
    this.armed = false;
    const notify = this.notifyParked;
    this.notifyParked = null;
    return new Promise<void>((resume) => {
      this.parkedWaiters.push(resume);
      notify?.(point);
    });
  }

  /** Arm a single pause trap; returns a promise resolving when a step parks. */
  armOnce(): Promise<string> {
    this.releaseAll();
    this.armed = true;
    return new Promise<string>((resolve) => {
      this.notifyParked = resolve;
    });
  }

  /** Disarm and release any currently parked continuations. */
  releaseAll(): void {
    this.armed = false;
    this.notifyParked = null;
    const waiters = this.parkedWaiters.splice(0, this.parkedWaiters.length);
    for (const resume of waiters) resume();
  }
}

/**
 * An environment or out-of-band fault transition (for example a server reboot,
 * an external disk/git edit, or a network disconnect) that `fuzzProtocol()`
 * may interleave between or *during* protocol steps.
 */
export interface FuzzFault<TInput = unknown> {
  /** Schema used by `arbitrary()` to generate the fault's parameters. */
  readonly schema: z.ZodType<TInput>;
  /** Execute the fault against the target system. */
  readonly execute: (
    input: TInput,
    context: ExecutionContext,
  ) => unknown | Promise<unknown>;
  /**
   * Protocol step names whose previously established responses are invalidated
   * when this fault occurs (for example, an external commit revoking earlier
   * verification steps so `fuzzProtocol` subsequently probes dependent steps
   * as `revoked`).
   */
  readonly revokes?:
    | readonly string[]
    | ((input: TInput, result: unknown) => readonly string[])
    | undefined;
}

/** Counts of the forbidden calls of one reason. */
export interface ProbeCount {
  /** Calls sent. */
  readonly sent: number;
  /** Calls the server refused. */
  readonly refused: number;
}

/** What a fuzz run did and found. */
export interface FuzzReport {
  /** The seed the run was driven by. */
  readonly seed: number;
  /** Number of walks. */
  readonly runs: number;
  /** Allowed calls: sent, and accepted with a response the schema accepts. */
  readonly allowed: { readonly sent: number; readonly accepted: number };
  /** Forbidden calls, by reason. */
  readonly forbidden: Readonly<Record<ForbiddenReason, ProbeCount>>;
  /**
   * Calls that were not sent because no request could be generated, by
   * step name. A step listed here needs an entry in `requests`.
   */
  readonly skipped: Readonly<Record<string, number>>;
  /**
   * Allowed calls the server answered with a response `isRefusal` calls a
   * refusal, by step name. These are not findings: a user may deny an
   * authorization. A step listed here that should always succeed says the
   * protocol does not follow the server, for instance a refresh token
   * that rotates while the protocol keeps sending the first one.
   */
  readonly declined: Readonly<Record<string, number>>;
  /** Steps the server accepted at least once. */
  readonly covered: readonly string[];
  /** What was found, in the order it happened. */
  readonly findings: readonly FuzzFinding[];
}

/** What a request generator is given. */
export interface RequestContext {
  /** The request schema of the step in the current state. */
  readonly schema: z.ZodType;
  /** The run's generator. */
  readonly random: Random;
  /** The latest response of each step that ran, by step name. */
  readonly responses: Readonly<Record<string, unknown>>;
}

/** Options of `fuzzProtocol()`. */
export interface FuzzOptions<TSteps> {
  /** Seed of the run. Default: 0. */
  readonly seed?: number | undefined;
  /** Number of walks, each from a fresh state. Default: 20. */
  readonly runs?: number | undefined;
  /** Allowed calls per walk. Default: three times the number of steps. */
  readonly maxSteps?: number | undefined;
  /**
   * Which forbidden calls to send: a list of reasons, or a function of the
   * step and the reason. Default: all of them.
   *
   * Leave out a step the server answers the same way in every state. Token
   * revocation is one (RFC 7009, section 2.2: the answer is 200 for a
   * token the server does not know).
   */
  readonly probes?:
    | readonly ForbiddenReason[]
    | ((step: string, reason: ForbiddenReason) => boolean)
    | undefined;
  /**
   * Whether a response refuses the call, for a server that answers a
   * refusal with a response of its own (an error variant) and not with an
   * error. Default: only an error the executor throws is a refusal.
   */
  readonly isRefusal?:
    | ((step: string, response: unknown) => boolean)
    | undefined;
  /**
   * Requests for the allowed calls of a step, where a generated value is
   * not good enough: real credentials, an id that exists. Default:
   * `arbitrary(schema)`.
   */
  readonly requests?:
    | {
      readonly [K in keyof TSteps]?: (context: RequestContext) => unknown;
    }
    | undefined;
  /**
   * Global domain invariant asserted after every allowed call, forbidden
   * probe, concurrent interleave, and fault. Throwing any error records an
   * `invariant-violated` finding with the walk's full history.
   */
  readonly invariant?:
    | ((context: ExecutionContext) => void | Promise<void>)
    | undefined;
  /**
   * Out-of-band fault transitions (`reboot`, `externalCommit`, `runnerOffline`,
   * ...) randomly interleaved by the seeded generator.
   */
  // deno-lint-ignore no-explicit-any
  readonly faults?: Readonly<Record<string, FuzzFault<any>>> | undefined;
  /** Probability `[0, 1]` of firing a fault before a step (default `0.25` when `faults` is non-empty). */
  readonly faultProbability?: number | undefined;
  /**
   * Optional async yield-point interleaver for discovering mid-`await` TOCTOU
   * races: pauses an in-flight step at `controller.pause()` and executes a
   * concurrent protocol call, probe, or fault before resuming it.
   */
  readonly interleave?:
    | {
      readonly controller: YieldController;
      /** Probability `[0, 1]` of arming a yield trap on an allowed step (default `0.4`). */
      readonly probability?: number | undefined;
    }
    | undefined;
}

// =============================================================================
// Fuzzer
// =============================================================================

/** The state of one walk. */
interface Walk {
  responses: Record<string, unknown>;
  readonly calls: FuzzCall[];
  /**
   * The last request the server accepted, by step, with the response of
   * the step's dependency it was made for.
   */
  readonly accepted: Map<string, { request: unknown; basis: unknown }>;
  /** Responses that were revoked. */
  readonly revoked: Set<unknown>;
  /**
   * For a response that renewed another (`renewing()`), the response it
   * took the place of. Revoking a response revokes what it renewed.
   */
  readonly renewedFrom: Map<unknown, unknown>;
  /** How often each probe was sent in this walk. */
  readonly probed: Map<string, number>;
  /**
   * Responses produced by a step whose dependency basis was concurrently
   * renewed or revoked while the step was suspended at an interleave yield.
   * Subsequent refusals of steps built on a tainted response are legitimate
   * server TOCTOU rejections (`declined`) rather than `allowed-refused`.
   */
  readonly taintedByInterleave: Set<unknown>;
}

/** Each probe is sent at most this often per walk. */
const PROBES_PER_WALK = 2;

type Classified =
  | { readonly allowed: true; readonly schema: z.ZodType }
  | { readonly allowed: false; readonly reason: ForbiddenReason };

/**
 * Walk a protocol with generated requests and send, at every state, the
 * calls it forbids there.
 *
 * @param protocol The protocol.
 * @param executor Performs the calls: an executor, or a function that
 * returns a fresh one for each walk (a server whose state starts over).
 * @param options Seed, size, and what counts as a refusal.
 */
export async function fuzzProtocol<TSteps extends Record<string, AnyStep>>(
  protocol: Protocol<string, TSteps>,
  executor: StepExecutor | (() => StepExecutor | Promise<StepExecutor>),
  options: FuzzOptions<TSteps> = {},
): Promise<FuzzReport> {
  const seed = options.seed ?? 0;
  const runs = options.runs ?? 20;
  const steps = Object.entries(protocol.steps) as [string, AnyStep][];
  const maxSteps = options.maxSteps ?? steps.length * 3;
  const wanted = options.probes ?? FORBIDDEN_REASONS;
  const probes = typeof wanted === "function"
    ? wanted
    : (_step: string, reason: ForbiddenReason) => wanted.includes(reason);
  const terminal = new Set((protocol.terminal ?? []) as string[]);
  const random = seededRandom(seed);
  const everAccepted = new Set<string>();
  const faultEntries = Object.entries(options.faults ?? {});
  const faultProb = options.faultProbability ??
    (faultEntries.length > 0 ? 0.25 : 0);
  const interleave = options.interleave;
  const interleaveProb = interleave?.probability ?? 0.4;

  const allowed = { sent: 0, accepted: 0 };
  const forbidden = Object.fromEntries(
    FORBIDDEN_REASONS.map((reason) => [reason, { sent: 0, refused: 0 }]),
  ) as Record<ForbiddenReason, { sent: number; refused: number }>;
  const skipped: Record<string, number> = {};
  const declined: Record<string, number> = {};
  const findings: FuzzFinding[] = [];

  const skip = (name: string) => {
    skipped[name] = (skipped[name] ?? 0) + 1;
  };

  const classify = (name: string, step: AnyStep, walk: Walk): Classified => {
    try {
      return {
        allowed: true,
        schema: requestSchemaOf(protocol.name, name, step, walk.responses),
      };
    } catch (error) {
      if (error instanceof StepNotAvailableError) {
        const ranBefore = walk.calls.some((call) =>
          call.step === error.requires
        );
        return {
          allowed: false,
          reason: ranBefore ? "revoked" : "before-dependency",
        };
      }
      if (error instanceof StepRefusedError) {
        return { allowed: false, reason: "wrong-variant" };
      }
      throw error;
    }
  };

  /**
   * A request the protocol allows in the current state. For a mapped step
   * the forwarded fields are copied from the responses they are mapped to:
   * no generator would hit those values.
   */
  const generate = (step: AnyStep, schema: z.ZodType, walk: Walk): unknown => {
    if (step.__kind !== "mapped_step") return arbitrary(schema, { random });
    const request = arbitrary(step.requestSchema, { random }) as Record<
      string,
      unknown
    >;
    const mappings = step.requestMapping as Record<string, FieldMapping>;
    for (const [field, mapping] of Object.entries(mappings)) {
      request[field] = mappedValue(mapping, walk.responses);
    }
    return request;
  };

  /**
   * A request for a step as if its dependency had answered something
   * else: a response of the dependency is made up, and the request is
   * generated for it.
   */
  const fabricate = (step: AnyStep): unknown => {
    if (step.__kind === "mapped_step") {
      return arbitrary(step.requestSchema, { random });
    }
    if (step.__kind === "step") return arbitrary(step.request, { random });

    const dependency = protocol.steps[step.dependsOn] as AnyStep | undefined;
    if (!dependency) {
      throw new ArbitraryError(`no step "${step.dependsOn}"`, step.name);
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      const prev = dependency.response.parse(
        arbitrary(dependency.response, { random }),
      );
      if (step.when && !step.when(prev)) continue;
      const schema = step.request(prev);
      if (zodType(schema) === "never") continue;
      return arbitrary(schema, { random });
    }
    throw new ArbitraryError(
      `no response of "${step.dependsOn}" that "${step.name}" can follow`,
      step.name,
    );
  };

  for (let run = 0; run < runs; run++) {
    const target = typeof executor === "function" ? await executor() : executor;
    const walk: Walk = {
      responses: {},
      calls: [],
      accepted: new Map(),
      revoked: new Set(),
      renewedFrom: new Map(),
      probed: new Map(),
      taintedByInterleave: new Set(),
    };
    const recordResponseTransition = (
      stepName: string,
      before: Record<string, unknown>,
      after: Record<string, unknown>,
    ): void => {
      for (const [other, earlier] of Object.entries(before)) {
        const now = after[other];
        if (other === stepName || now === earlier) continue;
        if (other in after) {
          walk.renewedFrom.set(now, earlier);
        } else {
          let gone: unknown = earlier;
          while (gone !== undefined && !walk.revoked.has(gone)) {
            walk.revoked.add(gone);
            gone = walk.renewedFrom.get(gone);
          }
        }
      }
    };
    const dependencyStepsOf = (step: AnyStep): readonly string[] => {
      if (step.__kind === "step") return [];
      if (step.__kind === "dependent_step") return [step.dependsOn];
      return Array.from(
        new Set(
          Object.values(step.requestMapping as Record<string, FieldMapping>)
            .map((m) => m.step),
        ),
      );
    };
    const context = (): ExecutionContext => ({
      protocol: protocol.name,
      history: walk.calls.map((call) => call.step),
      responses: { ...walk.responses },
    });

    const checkInvariant = async (
      afterStep: string,
      lastRequest: unknown,
    ): Promise<boolean> => {
      if (!options.invariant) return true;
      try {
        await options.invariant(context());
        return true;
      } catch (err) {
        findings.push({
          kind: "invariant-violated",
          run,
          step: afterStep,
          request: lastRequest,
          issue: err instanceof Error ? err.message : String(err),
          history: [...walk.calls],
        });
        return false;
      }
    };

    const revokeStepsInWalk = (names: readonly string[]): void => {
      if (names.length === 0) return;
      const next = { ...walk.responses };
      for (const revokedName of names) {
        const earlier = next[revokedName];
        if (earlier !== undefined) {
          delete next[revokedName];
          let gone: unknown = earlier;
          while (gone !== undefined && !walk.revoked.has(gone)) {
            walk.revoked.add(gone);
            gone = walk.renewedFrom.get(gone);
          }
        }
      }
      walk.responses = next;
    };

    const runRandomFault = async (): Promise<readonly string[]> => {
      if (faultEntries.length === 0) return [];
      const pickedFault = faultEntries[
        Math.floor(random() * faultEntries.length)
      ];
      if (!pickedFault) return [];
      const [faultName, fault] = pickedFault;
      let faultInput: unknown;
      try {
        faultInput = arbitrary(fault.schema, { random });
      } catch (error) {
        if (!(error instanceof ArbitraryError)) throw error;
        skip(`fault:${faultName}`);
        return [];
      }
      const faultRes = await fault.execute(faultInput, context());
      const revokedNames = typeof fault.revokes === "function"
        ? fault.revokes(faultInput, faultRes)
        : (fault.revokes ?? []);
      revokeStepsInWalk(revokedNames);
      walk.calls.push({
        step: `fault:${faultName}`,
        request: faultInput,
        response: faultRes,
      });
      await checkInvariant(`fault:${faultName}`, faultInput);
      return revokedNames;
    };

    /** Send a call the protocol forbids; record it if it is accepted. */
    const probe = async (
      name: string,
      step: AnyStep,
      reason: ForbiddenReason,
      accepts?: z.ZodType,
    ): Promise<void> => {
      if (!probes(name, reason)) return;
      const key = `${name}:${reason}`;
      const count = walk.probed.get(key) ?? 0;
      if (count >= PROBES_PER_WALK) return;

      // A request the server accepted before is the sharpest probe of a
      // step that is no longer available: a replay. Only a request made
      // for a response that has since been revoked qualifies; one made for
      // a response that was merely superseded (a second login) may still
      // be good, and the server is right to accept it.
      const earlier = walk.accepted.get(name);
      const replay = reason !== "forged" && earlier !== undefined &&
        walk.revoked.has(earlier.basis);
      let request: unknown;
      if (replay) {
        request = earlier.request;
      } else {
        try {
          request = fabricate(step);
        } catch (error) {
          if (!(error instanceof ArbitraryError)) throw error;
          skip(name);
          return;
        }
      }
      // A made-up request that happens to be the right one is not forged.
      if (accepts?.safeParse(request).success) return;

      walk.probed.set(key, count + 1);
      forbidden[reason].sent++;
      let response: unknown;
      try {
        response = await target.execute(name, request, context());
      } catch {
        forbidden[reason].refused++;
        await checkInvariant(`probe:${name}:${reason}`, request);
        return;
      }
      if (options.isRefusal?.(name, response)) {
        forbidden[reason].refused++;
        await checkInvariant(`probe:${name}:${reason}`, request);
        return;
      }
      findings.push({
        kind: "forbidden-accepted",
        reason,
        replay,
        run,
        step: name,
        request,
        response,
        history: [...walk.calls],
      });
      await checkInvariant(`probe:${name}:${reason}`, request);
    };

    for (let i = 0; i < maxSteps; i++) {
      if (
        walk.calls.length > 0 && faultEntries.length > 0 && random() < faultProb
      ) {
        await runRandomFault();
      }

      const available: [string, AnyStep, z.ZodType][] = [];
      for (const [name, step] of steps) {
        const state = classify(name, step, walk);
        if (!state.allowed) {
          await probe(name, step, state.reason);
        } else {
          if (step.__kind !== "step") {
            await probe(name, step, "forged", state.schema);
          }
          available.push([name, step, state.schema]);
        }
      }
      if (available.length === 0) break;

      // Prefer a step this walk has not made yet.
      const fresh = available.filter(([name]) =>
        !walk.calls.some((call) => call.step === name)
      );
      const pool = fresh.length > 0 && random() < 0.7 ? fresh : available;
      const pickedStep = pool[Math.floor(random() * pool.length)];
      if (!pickedStep) break;
      const [name, step, schema] = pickedStep;

      let request: unknown;
      try {
        const custom = options.requests?.[name as keyof TSteps];
        request = custom
          ? custom({ schema, random, responses: { ...walk.responses } })
          : generate(step, schema, walk);
      } catch (error) {
        if (!(error instanceof ArbitraryError)) throw error;
        skip(name);
        continue;
      }

      const depStepNames = dependencyStepsOf(step);
      const depSnapshot = depStepNames.map((d) =>
        [d, walk.responses[d]] as const
      );
      const taintedDeps = depSnapshot
        .filter(([, val]) => walk.taintedByInterleave.has(val))
        .map(([d]) => d);
      const basis = step.__kind === "step"
        ? undefined
        : walk.responses[step.dependsOn];
      allowed.sent++;
      let response: unknown;
      let disruptedWhileInFlight = false;

      try {
        if (interleave && random() < interleaveProb) {
          const parkedPromise = interleave.controller.armOnce();
          const execContext = context();
          const inFlight = Promise.resolve().then(() =>
            target.execute(name, request, execContext)
          );
          // Prevent unhandled-rejection noise if `inFlight` rejects before `await inFlight`.
          inFlight.catch(() => {});

          try {
            const raceWinner = await Promise.race([
              inFlight.then(() => "settled" as const, () => "settled" as const),
              parkedPromise.then(() => "parked" as const),
            ]);

            if (raceWinner === "parked") {
              // Step `name` is suspended mid-`await`! Fire a concurrent fault,
              // probe, or sibling step before unparking it.
              if (faultEntries.length > 0 && random() < 0.5) {
                disruptedWhileInFlight = true;
                await runRandomFault();
              } else {
                const otherSteps = steps.filter(([otherName]) =>
                  otherName !== name
                );
                if (otherSteps.length > 0) {
                  const pickedConcurrent = otherSteps[
                    Math.floor(random() * otherSteps.length)
                  ];
                  if (!pickedConcurrent) continue;
                  const [cName, cStep] = pickedConcurrent;
                  const cState = classify(cName, cStep, walk);
                  if (!cState.allowed) {
                    await probe(cName, cStep, cState.reason);
                  } else {
                    let cReq: unknown;
                    let cGenerated = false;
                    try {
                      const cCustom = options.requests?.[cName as keyof TSteps];
                      cReq = cCustom
                        ? cCustom({
                          schema: cState.schema,
                          random,
                          responses: { ...walk.responses },
                        })
                        : generate(cStep, cState.schema, walk);
                      cGenerated = true;
                    } catch (err) {
                      if (!(err instanceof ArbitraryError)) throw err;
                      skip(cName);
                    }
                    if (cGenerated) {
                      disruptedWhileInFlight = true;
                      try {
                        const cBasis = cStep.__kind === "step"
                          ? undefined
                          : walk.responses[cStep.dependsOn];
                        const cRes = await target.execute(
                          cName,
                          cReq,
                          context(),
                        );
                        const cParsed = cStep.response.safeParse(cRes);
                        if (cParsed.success) {
                          allowed.sent++;
                          allowed.accepted++;
                          everAccepted.add(cName);
                          const cWasRefused = Boolean(
                            options.isRefusal?.(cName, cParsed.data),
                          );
                          if (cWasRefused) {
                            declined[cName] = (declined[cName] ?? 0) + 1;
                            if (!(cName in walk.responses)) {
                              const cBefore = walk.responses;
                              walk.responses = responsesAfter(
                                protocol.name,
                                cName,
                                cStep,
                                cBefore,
                                cParsed.data,
                              );
                              recordResponseTransition(
                                cName,
                                cBefore,
                                walk.responses,
                              );
                            }
                          } else {
                            walk.accepted.set(cName, {
                              request: cReq,
                              basis: cBasis,
                            });
                            walk.calls.push({
                              step: cName,
                              request: cReq,
                              response: cParsed.data,
                            });
                            const cBefore = walk.responses;
                            walk.responses = responsesAfter(
                              protocol.name,
                              cName,
                              cStep,
                              cBefore,
                              cParsed.data,
                            );
                            recordResponseTransition(
                              cName,
                              cBefore,
                              walk.responses,
                            );
                          }
                        }
                      } catch {
                        // A concurrent call refused because `name` holds an
                        // in-flight lock (e.g. `landing` phase) is valid!
                      }
                      await checkInvariant(`concurrent:${cName}`, cReq);
                    }
                  }
                }
              }
            }
          } finally {
            interleave.controller.releaseAll();
          }

          response = await inFlight;
        } else {
          response = await target.execute(name, request, context());
        }
      } catch (error) {
        if (disruptedWhileInFlight || taintedDeps.length > 0) {
          // Either a concurrent mutation/fault disrupted `name` mid-flight, or
          // `name` depended on a response that was tainted by an earlier
          // interleaved basis change and the server rightly rejected it.
          declined[name] = (declined[name] ?? 0) + 1;
          if (taintedDeps.length > 0) {
            revokeStepsInWalk(taintedDeps);
          }
          await checkInvariant(name, request);
          continue;
        }
        findings.push({
          kind: "allowed-refused",
          run,
          step: name,
          request,
          error,
          history: [...walk.calls],
        });
        await checkInvariant(name, request);
        continue;
      }
      const parsed = step.response.safeParse(response);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        findings.push({
          kind: "invalid-response",
          run,
          step: name,
          request,
          response,
          issue: issue
            ? `${issue.path.join(".")}: ${issue.message}`
            : "invalid response",
          history: [...walk.calls],
        });
        continue;
      }

      allowed.accepted++;
      everAccepted.add(name);
      const wasRefused = Boolean(options.isRefusal?.(name, parsed.data));
      if (wasRefused) {
        declined[name] = (declined[name] ?? 0) + 1;
        if (taintedDeps.length > 0) {
          revokeStepsInWalk(taintedDeps);
          await checkInvariant(name, request);
          continue;
        }
      }
      walk.accepted.set(name, { request, basis });
      walk.calls.push({ step: name, request, response: parsed.data });
      const before = walk.responses;
      const basisWasDisrupted = disruptedWhileInFlight &&
        depSnapshot.some(([d, snap]) =>
          snap !== undefined &&
          (walk.revoked.has(snap) || walk.responses[d] !== snap)
        );
      if (basisWasDisrupted) {
        // Keep concurrent renewals/revocations intact, expose `name`'s
        // completion as tainted so downstream steps still test whether the
        // server wrongly accepts stale-basis proofs.
        walk.taintedByInterleave.add(parsed.data);
        walk.responses = { ...before, [name]: parsed.data };
      } else if (!wasRefused || !(name in before)) {
        // Record a refusal in `walk.responses` when `name` has no prior active
        // response (e.g. an initial `authorize` returning an error variant so
        // `wrong-variant` probes fire), without clobbering an already-established
        // valid step state on transient 409 domain refusals.
        walk.responses = responsesAfter(
          protocol.name,
          name,
          step,
          before,
          parsed.data,
        );
        recordResponseTransition(name, before, walk.responses);
      }
      await checkInvariant(name, request);
      if (terminal.has(name) && !wasRefused) break;
    }

    // What the walk leaves forbidden is probed once more: after a terminal
    // step, nothing above looks at the state again.
    for (const [name, step] of steps) {
      const state = classify(name, step, walk);
      if (!state.allowed) await probe(name, step, state.reason);
    }
  }

  return {
    seed,
    runs,
    allowed,
    forbidden,
    skipped,
    declined,
    covered: steps.map(([name]) => name).filter((name) =>
      everAccepted.has(name)
    ),
    findings,
  };
}

/**
 * A fuzz report as text: the counts, then each kind of finding once with
 * the calls that led to its first occurrence.
 */
export function formatFuzzReport(report: FuzzReport): string {
  const lines = [
    `seed ${report.seed}, ${report.runs} walks`,
    `allowed calls: ${report.allowed.accepted}/${report.allowed.sent} accepted`,
    ...FORBIDDEN_REASONS.map((reason) => {
      const { sent, refused } = report.forbidden[reason];
      return `forbidden (${reason}): ${refused}/${sent} refused`;
    }),
    `covered: ${report.covered.join(", ") || "nothing"}`,
  ];
  const declined = Object.entries(report.declined);
  if (declined.length > 0) {
    lines.push(
      `allowed calls answered with a refusal: ${
        declined.map(([s, n]) => `${s} (${n})`).join(", ")
      }`,
    );
  }
  const skipped = Object.entries(report.skipped);
  if (skipped.length > 0) {
    lines.push(
      `not generated: ${skipped.map(([s, n]) => `${s} (${n})`).join(", ")}`,
    );
  }

  const seen = new Set<string>();
  for (const finding of report.findings) {
    const key = finding.kind === "forbidden-accepted"
      ? `${finding.kind}:${finding.step}:${finding.reason}:${finding.replay}`
      : `${finding.kind}:${finding.step}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const count = report.findings.filter((other) =>
      other.kind === finding.kind && other.step === finding.step &&
      (other.kind !== "forbidden-accepted" ||
        finding.kind !== "forbidden-accepted" ||
        (other.reason === finding.reason && other.replay === finding.replay))
    ).length;

    const what = finding.kind === "forbidden-accepted"
      ? `the server accepted "${finding.step}" (${finding.reason}${
        finding.replay ? ", replayed request" : ""
      })`
      : finding.kind === "allowed-refused"
      ? `the server refused "${finding.step}", which the protocol allows`
      : finding.kind === "invariant-violated"
      ? `global invariant violated after "${finding.step}": ${finding.issue}`
      : `the response of "${finding.step}" does not fit its schema: ${finding.issue}`;
    lines.push("", `${what}, ${count} time${count === 1 ? "" : "s"}`);
    lines.push(`  walk ${finding.run}, after: ${
      finding.history.map((call) => call.step).join(" > ") || "nothing"
    }`);
    lines.push(`  request: ${JSON.stringify(finding.request)}`);
    if (finding.kind === "allowed-refused") {
      lines.push(`  error: ${String(finding.error)}`);
    } else if (finding.kind === "invariant-violated") {
      lines.push(`  violation: ${finding.issue}`);
    } else {
      lines.push(`  response: ${JSON.stringify(finding.response)}`);
    }
  }
  return lines.join("\n");
}
