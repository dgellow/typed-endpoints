/**
 * Server-side concurrent, basis-fenced protocol engine.
 *
 * Client sessions (`ProtocolSession`, `runPlan`) assume a single sequential
 * caller in one process. Real servers face three things client sessions never
 * see:
 *
 * 1. Persistence across requests and restarts: state lives in a durable
 *    store keyed by a correlation identifier, not in a local JS variable.
 * 2. Moving basis: an async step (CI checks, review, payment verification)
 *    establishes a fact about the entity's basis at the moment it started.
 *    If the basis changes before or after the step finishes, the fact must not
 *    silently apply to the new basis unless an explicit renewal rule proves
 *    equivalence (for example, unchanged diff patch-id across a clean rebase).
 * 3. Concurrent mutations and external drift (TOCTOU): the underlying
 *    world may change while an async effect is suspended at `await`, or
 *    out-of-band outside the API.
 *
 * `serverProtocol()` and `createServerProtocolEngine()` enforce a three-stage
 * lifecycle for every transition (`capture -> async effect -> atomic fenced
 * apply`) and mint an unforgeable `TransitionProof` only inside the exclusive
 * commit fence once every phase, dependency fact, renewal rule, and `when`
 * guard holds on the live basis.
 *
 * @module
 */

import type { z } from "zod";
import type { ReadonlyDeep } from "../core/dependent_types.ts";
import { type Capability, createCapabilityMint } from "../core/policy.ts";
import {
  active_fact_names,
  type BasisState,
  evaluate_abandon,
  evaluate_capture,
  evaluate_commit_apply,
  evaluate_create,
  evaluate_fence_apply,
  evaluate_restore_in_flight,
  type FactSlot,
  type FactSpecInput,
  INITIAL_EPOCH,
  type LedgerEntry,
  lookup_ledger,
  plan_renewal_candidates,
} from "./basis_kernel_generated.ts";
import {
  InvalidRequestError,
  InvalidResponseError,
  ProtocolError,
  StepNotAvailableError,
  StepRefusedError,
  UnknownStepError,
} from "./errors.ts";

export {
  InvalidRequestError,
  InvalidResponseError,
  ProtocolError,
  StepNotAvailableError,
  StepRefusedError,
  UnknownStepError,
} from "./errors.ts";

/** Thrown when a transition is not allowed in the entity's current phase, or when a concurrent basis/CAS/idempotency conflict occurs. */
export class ProtocolConflictError extends ProtocolError {
  constructor(
    message: string,
    protocol: string,
    step: string,
    readonly reason:
      | "invalid_phase"
      | "basis_changed"
      | "entity_missing"
      | "entity_exists"
      | "cas_conflict"
      | "idempotency_conflict"
      | "missing_obligation",
  ) {
    super(message, protocol, step);
    this.name = "ProtocolConflictError";
  }
}

// =============================================================================
// Persisted Record & Stamped Facts
// =============================================================================

/** A fact value stamped with the exact basis and monotonic epoch on which it was established. */
export interface StampedFact<TValue, TBasis> {
  readonly value: TValue;
  readonly basisId: string;
  /** Monotonic basis epoch at establishment (prevents ABA stale-fact resurrection on `A -> B -> A`). */
  readonly basisEpoch?: number | undefined;
  readonly basis: TBasis;
  readonly establishedAt: string;
}

/** Stored map of stamped facts by fact key. */
export type StoredFacts<TFacts extends object, TBasis> = {
  readonly [K in keyof TFacts]?: StampedFact<TFacts[K], TBasis> | undefined;
};

/** Committed idempotency ledger entry binding a `(commitKey, stepName)` pair to its validated response. */
export interface ProtocolLedgerEntry {
  readonly commitKey: string;
  readonly stepName: string;
  readonly response?: unknown;
}

/** Optional per-execution controls (such as idempotency key deduplication). */
export interface ExecuteOptions {
  readonly idempotencyKey?: string | undefined;
}

/** Result returned by `engine.abandon` / `engine.abandonSync`. */
export interface AbandonResult {
  readonly abandoned: boolean;
  readonly dischargedObls: readonly string[];
}

/** Options accepted by `createServerProtocolEngine` and `createSyncServerProtocolEngine`. */
export interface ServerProtocolEngineOptions {
  readonly now?: (() => string) | undefined;
  /** Optional positive integer cap on retained newest-first idempotency ledger entries. */
  readonly maxLedgerEntries?: number | undefined;
}

/** Durable record persisted for one correlated protocol instance. */
export interface ProtocolRecord<
  TPhase extends string,
  TBasis,
  TFacts extends object,
> {
  readonly revision: number;
  readonly phase: TPhase;
  readonly basis: TBasis;
  readonly basisId: string;
  /** Strictly monotonic epoch incremented on every basis change (prevents ABA drift/clobber). */
  readonly basisEpoch?: number | undefined;
  readonly facts: StoredFacts<TFacts, TBasis>;
  /** Newest-first idempotent commit ledger (present when idempotency keys are used). */
  readonly ledger?: readonly ProtocolLedgerEntry[] | undefined;
  /** Open linear obligations acquired by transitions and drained on consumption or `abandon`. */
  readonly openObls?: readonly string[] | undefined;
}

/** Specification of one fact slot in a server protocol. */
export interface FactSpec<TValue, TBasis> {
  /** Schema validating the fact's payload on establishment and hydration. */
  readonly schema: z.ZodType<TValue>;
  /**
   * When `true` (the default), the fact is considered active **only** when its
   * `stamped.basisId` equals the entity's current `basisId`. When `false`, the
   * fact survives basis changes until explicitly listed in `revokeFacts`.
   */
  readonly boundToBasis?: boolean | undefined;
  /**
   * Optional renewal rule invoked **only** during transitions that explicitly
   * list this fact in `allowFactRenewal`. Returns the renewed fact value for
   * `nextBasis`, or `undefined` when the fact cannot carry over.
   */
  readonly renewOnBasisChange?:
    | ((
      previous: StampedFact<TValue, TBasis>,
      nextBasis: TBasis,
    ) => TValue | undefined)
    | undefined;
}

/** Define a typed fact slot whose `renewOnBasisChange` callback is inferred from `schema`. */
export function defineFact<TValue, TBasis = unknown>(
  schema: z.ZodType<TValue>,
  options: {
    readonly boundToBasis?: boolean | undefined;
    readonly renewOnBasisChange?:
      | ((
        previous: StampedFact<TValue, TBasis>,
        nextBasis: TBasis,
      ) => TValue | undefined)
      | undefined;
  } = {},
): FactSpec<TValue, TBasis> {
  return {
    schema,
    boundToBasis: options.boundToBasis,
    renewOnBasisChange: options.renewOnBasisChange,
  };
}

/** Infer the plain `{ [factName]: FactValue }` map from a record of `FactSpec`s. */
export type InferFacts<
  TSpecs extends Record<string, FactSpec<unknown, never>>,
> = {
  readonly [K in keyof TSpecs]: TSpecs[K] extends FactSpec<infer V, never> ? V
    : never;
};

// =============================================================================
// Store & Keyed Exclusivity
// =============================================================================

/**
 * Atomic store backing a server protocol.
 *
 * `transact(key, fn)` must serialize concurrent transitions on `key` (for
 * example via a per-key async mutex wrapping a SQLite transaction) so
 * `capture` and `apply` each see a consistent snapshot.
 */
export interface ServerProtocolStore<
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
> {
  /** Execute `fn` under an exclusive per-key lock and persist any returned `record`. */
  transact<TResult>(
    key: TKey,
    fn: (
      current: ProtocolRecord<TPhase, TBasis, TFacts> | null,
    ) =>
      | {
        readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
        readonly result: TResult;
      }
      | Promise<{
        readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
        readonly result: TResult;
      }>,
  ): Promise<TResult>;

  /**
   * Optional synchronous transaction entrypoint (for example wrapping
   * `node:sqlite` `BEGIN IMMEDIATE`) enabling `engine.executeSync(...)` for
   * pure-database zero-IO leaf transitions.
   */
  transactSync?:
    | (<TResult>(
      key: TKey,
      fn: (
        current: ProtocolRecord<TPhase, TBasis, TFacts> | null,
      ) => {
        readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
        readonly result: TResult;
      },
    ) => TResult)
    | undefined;

  /**
   * Optional live-world observer (for example reading actual Git `HEAD` / tree
   * hashes on disk) called inside `transact` to detect out-of-band mutations
   * that bypassed protocol transitions.
   */
  observeLiveBasis?:
    | ((
      key: TKey,
      current: ProtocolRecord<TPhase, TBasis, TFacts>,
    ) => TBasis | Promise<TBasis>)
    | undefined;

  /**
   * Optional synchronous live-world observer called inside `transactSync`
   * during `engine.executeSync(...)`.
   */
  observeLiveBasisSync?:
    | ((
      key: TKey,
      current: ProtocolRecord<TPhase, TBasis, TFacts>,
    ) => TBasis)
    | undefined;
}

/**
 * Synchronous atomic store backing `createSyncServerProtocolEngine` /
 * `engine.executeSync(...)` (for example `node:sqlite` `BEGIN IMMEDIATE`).
 */
export interface SyncServerProtocolStore<
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
> {
  /** Execute `fn` synchronously in one atomic transaction and persist `record`. */
  transactSync<TResult>(
    key: TKey,
    fn: (
      current: ProtocolRecord<TPhase, TBasis, TFacts> | null,
    ) => {
      readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
      readonly result: TResult;
    },
  ): TResult;

  /** Optional synchronous live-world observer called inside `transactSync`. */
  observeLiveBasisSync?:
    | ((
      key: TKey,
      current: ProtocolRecord<TPhase, TBasis, TFacts>,
    ) => TBasis)
    | undefined;
}

// =============================================================================
// Unforgeable Transition Proof
// =============================================================================

/**
 * Unforgeable proof minted exclusively inside a transition's terminal commit
 * fence after all `allowedPhases`, `requires` facts, and `when` predicates are
 * verified against the live basis.
 */
export type TransitionProof<
  TProtocolName extends string,
  TStepName extends string,
  TBasis,
  TRequired extends string = never,
> = Capability<
  `protocol:${TProtocolName}:${TStepName}`,
  {
    readonly protocol: TProtocolName;
    readonly step: TStepName;
    readonly key: string;
    readonly basis: TBasis;
    readonly basisId: string;
    readonly basisEpoch: number;
    readonly verifiedFacts: readonly TRequired[];
    /**
     * Exact entailment witness: a proof establishing `A | B | C` is assignable
     * to a sink demanding `A | B`, whereas a proof establishing only `A` fails
     * to compile when `A | B` is required.
     */
    readonly verifiedFactSet: { readonly [K in TRequired]: true };
  }
>;

// =============================================================================
// Transition Definitions
// =============================================================================

/** Active facts view with `TRequired` guaranteed present and remaining facts optional. */
export type ActiveFactsView<
  TFacts extends object,
  TRequired extends keyof TFacts,
> =
  & { readonly [K in TRequired]-?: TFacts[K] }
  & {
    readonly [K in Exclude<keyof TFacts, TRequired>]?: TFacts[K] | undefined;
  };

/** Snapshot captured in Stage 1 (`capture`) before an async `effect` runs. */
export interface CapturedSnapshot<
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TRequired extends keyof TFacts = never,
> {
  readonly key: TKey;
  readonly revision: number;
  readonly phase: TPhase;
  readonly basis: TBasis;
  readonly basisId: string;
  readonly basisEpoch: number;
  /** All currently active facts on `basis`, with `TRequired` guaranteed present. */
  readonly activeFacts: ActiveFactsView<TFacts, TRequired>;
  /** Raw stamped facts (including stale facts from earlier bases). */
  readonly storedFacts: StoredFacts<TFacts, TBasis>;
}

/** Mutation instructions returned by a transition's `apply` reducer. */
export interface TransitionMutation<
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TResponse,
> {
  readonly nextPhase?: TPhase | undefined;
  readonly nextBasis?: TBasis | undefined;
  /**
   * Facts established by this transition.
   *
   * By default (`stampFactsWith: "captured"`), produced facts are stamped with
   * the basis captured *before* the async `effect` started — preventing a
   * concurrent basis advance during `effect` from falsely inheriting this pass,
   * and refusing to overwrite an already-established fact on a newer basis.
   */
  readonly setFacts?: Partial<TFacts> | undefined;
  readonly stampFactsWith?: "captured" | "next" | undefined;
  readonly revokeFacts?: readonly (keyof TFacts)[] | undefined;
  readonly allowFactRenewal?: readonly (keyof TFacts)[] | undefined;
  /** Optional linear obligation tokens consumed by this transition (first matching occurrence each). */
  readonly consumeObls?: readonly string[] | undefined;
  /** Optional linear obligation tokens acquired by this transition. */
  readonly acquireObls?: readonly string[] | undefined;
  readonly response: TResponse;
}

/** Zero-cost phantom marker declaring the capability type a transition expects. */
export interface CapabilityToken<TCapability> {
  readonly "~capability"?: TCapability | undefined;
}

/** Create a zero-cost phantom capability descriptor for a transition. */
export function capabilityType<TCapability>(): CapabilityToken<TCapability> {
  return {};
}

/** Compile-time phantom symbol distinguishing omitted `capability` from `t.cap<never>()` and `t.cap<undefined>()`. */
declare const NO_CAPABILITY: unique symbol;

/** Internal sentinel type for transitions that declare no capability token. */
export interface NoCapability {
  readonly [NO_CAPABILITY]: true;
}

type IsNoCapability<T> = 0 extends (1 & T) ? false
  : [T] extends [NoCapability] ? [NoCapability] extends [T] ? true : false
  : false;

/** Capability value passed to handlers: `undefined` when no `capability` token was declared. */
type HandlerCapability<TCapability> = IsNoCapability<TCapability> extends true
  ? undefined
  : TCapability;

/** Input definition passed to `t.create(...)` (direct interface without `Omit` so TypeScript preserves contextual typing and `TEffect` inference). */
export interface CreateTransitionInput<
  TProtocolName extends string,
  TStepName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TRequestSchema extends z.ZodType,
  TResponseSchema extends z.ZodType,
  TCapability = NoCapability,
  TEffect = void,
  TResponse = ReadonlyDeep<z.input<NoInfer<TResponseSchema>>>,
> {
  readonly name: TStepName;
  readonly request: TRequestSchema;
  readonly response: TResponseSchema;
  readonly capability?: CapabilityToken<TCapability> | undefined;
  readonly when?:
    | ((args: {
      readonly key: TKey;
      readonly input: z.output<NoInfer<TRequestSchema>>;
      readonly capability: HandlerCapability<NoInfer<TCapability>>;
    }) => string | null)
    | undefined;
  readonly effect?:
    | ((args: {
      readonly key: TKey;
      readonly input: z.output<NoInfer<TRequestSchema>>;
      readonly capability: HandlerCapability<NoInfer<TCapability>>;
    }) => TEffect)
    | undefined;
  /**
   * Optional compensation hook invoked if the creation transaction fails after
   * `effect` already succeeded (e.g. concurrent `entity_exists` conflict or store error).
   */
  readonly compensate?:
    | ((args: {
      readonly key: TKey;
      readonly input: z.output<NoInfer<TRequestSchema>>;
      readonly capability: HandlerCapability<NoInfer<TCapability>>;
      readonly effectResult: Awaited<NoInfer<TEffect>>;
      readonly error: unknown;
    }) => void | Promise<void>)
    | undefined;
  readonly create: (args: {
    readonly key: TKey;
    readonly input: z.output<NoInfer<TRequestSchema>>;
    readonly capability: HandlerCapability<NoInfer<TCapability>>;
    readonly effectResult: Awaited<NoInfer<TEffect>>;
    /**
     * Mint a genuine `TransitionProof` for the initial `basis` computed inside
     * the exclusive creation fence. The engine verifies that `basis` has the
     * same `basisId` as the returned record's `basis`.
     */
    readonly mintProof: (
      basis: TBasis,
    ) => TransitionProof<TProtocolName, NoInfer<TStepName>, TBasis, never>;
  }) =>
    | {
      readonly phase: TPhase;
      readonly basis: TBasis;
      readonly facts?: Partial<TFacts> | undefined;
      readonly initialOpenObls?: readonly string[] | undefined;
      readonly response: TResponse;
    }
    | Promise<{
      readonly phase: TPhase;
      readonly basis: TBasis;
      readonly facts?: Partial<TFacts> | undefined;
      readonly initialOpenObls?: readonly string[] | undefined;
      readonly response: TResponse;
    }>;
}

/** An initial transition that creates a new correlated protocol record. */
export interface CreateTransitionDef<
  TProtocolName extends string,
  TStepName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TRequestSchema extends z.ZodType,
  TResponseSchema extends z.ZodType,
  TCapability = NoCapability,
  TEffect = void,
  TResponse = ReadonlyDeep<z.input<NoInfer<TResponseSchema>>>,
> extends
  CreateTransitionInput<
    TProtocolName,
    TStepName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TRequestSchema,
    TResponseSchema,
    TCapability,
    TEffect,
    TResponse
  > {
  readonly kind: "create";
}

/** Input definition passed to `t.step(...)` (direct interface without `Omit` so TypeScript preserves contextual typing and `TEffect` inference). */
export interface StepTransitionInput<
  TProtocolName extends string,
  TStepName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TRequired extends keyof TFacts & string,
  TRequestSchema extends z.ZodType,
  TResponseSchema extends z.ZodType,
  TCapability = NoCapability,
  TEffect = void,
  TResponse = ReadonlyDeep<z.input<NoInfer<TResponseSchema>>>,
> {
  readonly name: TStepName;
  readonly request: TRequestSchema;
  readonly response: TResponseSchema;
  readonly capability?: CapabilityToken<TCapability> | undefined;
  readonly allowedPhases: readonly TPhase[];
  readonly inFlightPhase?: TPhase | undefined;
  readonly abortOnExternalBasisDrift?: boolean | undefined;
  readonly requires?: readonly TRequired[] | undefined;
  readonly when?:
    | ((args: {
      readonly snapshot: CapturedSnapshot<
        TKey,
        TPhase,
        TBasis,
        TFacts,
        NoInfer<TRequired>
      >;
      readonly input: z.output<NoInfer<TRequestSchema>>;
      readonly capability: HandlerCapability<NoInfer<TCapability>>;
    }) => string | null)
    | undefined;
  readonly requireLiveFence?: boolean | undefined;
  readonly effect?:
    | ((args: {
      readonly captured: CapturedSnapshot<
        TKey,
        TPhase,
        TBasis,
        TFacts,
        NoInfer<TRequired>
      >;
      readonly input: z.output<NoInfer<TRequestSchema>>;
      readonly capability: HandlerCapability<NoInfer<TCapability>>;
    }) => TEffect)
    | undefined;
  /**
   * Optional compensation hook invoked automatically whenever Stage 3 commit
   * aborts after `effect` already succeeded (e.g., due to external basis drift,
   * live-fence failure, or `apply` throwing), discharging split-phase linear
   * side-effect obligations cleanly (Theorem 9 in `BasisEngineFixed.lean`).
   */
  readonly compensate?:
    | ((args: {
      readonly captured: CapturedSnapshot<
        TKey,
        TPhase,
        TBasis,
        TFacts,
        NoInfer<TRequired>
      >;
      readonly input: z.output<NoInfer<TRequestSchema>>;
      readonly capability: HandlerCapability<NoInfer<TCapability>>;
      readonly effectResult: Awaited<NoInfer<TEffect>>;
      readonly error: unknown;
    }) => void | Promise<void>)
    | undefined;
  readonly rebasedBasisFromEffect?:
    | ((args: {
      readonly captured: CapturedSnapshot<
        TKey,
        TPhase,
        TBasis,
        TFacts,
        NoInfer<TRequired>
      >;
      readonly effectResult: Awaited<NoInfer<TEffect>>;
    }) =>
      | {
        readonly basis: TBasis;
        readonly allowFactRenewal?: readonly (keyof TFacts)[] | undefined;
        readonly setFacts?: Partial<TFacts> | undefined;
      }
      | undefined)
    | undefined;
  readonly apply: (args: {
    readonly captured: CapturedSnapshot<
      TKey,
      TPhase,
      TBasis,
      TFacts,
      NoInfer<TRequired>
    >;
    readonly live: CapturedSnapshot<
      TKey,
      TPhase,
      TBasis,
      TFacts,
      NoInfer<TRequired>
    >;
    readonly input: z.output<NoInfer<TRequestSchema>>;
    readonly capability: HandlerCapability<NoInfer<TCapability>>;
    readonly effectResult: Awaited<NoInfer<TEffect>>;
    readonly proof: TransitionProof<
      TProtocolName,
      NoInfer<TStepName>,
      TBasis,
      NoInfer<TRequired>
    >;
  }) =>
    | TransitionMutation<TPhase, TBasis, TFacts, TResponse>
    | Promise<TransitionMutation<TPhase, TBasis, TFacts, TResponse>>;
}

/** A transition operating on an existing correlated protocol record. */
export interface StepTransitionDef<
  TProtocolName extends string,
  TStepName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TRequired extends keyof TFacts & string,
  TRequestSchema extends z.ZodType,
  TResponseSchema extends z.ZodType,
  TCapability = NoCapability,
  TEffect = void,
  TResponse = ReadonlyDeep<z.input<NoInfer<TResponseSchema>>>,
> extends
  StepTransitionInput<
    TProtocolName,
    TStepName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TRequired,
    TRequestSchema,
    TResponseSchema,
    TCapability,
    TEffect,
    TResponse
  > {
  readonly kind: "transition";
}

/** Complete server protocol specification. */
export interface ServerProtocolDef<
  TProtocolName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TTransitions extends Record<
    string,
    { readonly kind: "create" | "transition" }
  >,
> {
  readonly name: TProtocolName;
  readonly basisId: (basis: TBasis) => string;
  readonly facts: { readonly [K in keyof TFacts]: FactSpec<TFacts[K], TBasis> };
  readonly transitions: TTransitions;
}

/** Transition builder helpers bound to a protocol's `(name, key, phase, basis, facts)` types. */
export interface BoundTransitionBuilders<
  TProtocolName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
> {
  /** Declare the capability type a transition expects (`capability: t.cap<OwnerCap>()`). */
  cap<TCapability>(): CapabilityToken<TCapability>;

  /** Define an initial entity-creating transition with full type inference. */
  create<
    const TStepName extends string,
    TRequestSchema extends z.ZodType,
    TResponseSchema extends z.ZodType,
    TCapability = NoCapability,
    TEffect = void,
    const TResponse extends ReadonlyDeep<z.input<NoInfer<TResponseSchema>>> =
      ReadonlyDeep<z.input<NoInfer<TResponseSchema>>>,
  >(
    def: CreateTransitionInput<
      TProtocolName,
      TStepName,
      TKey,
      TPhase,
      TBasis,
      TFacts,
      TRequestSchema,
      TResponseSchema,
      TCapability,
      TEffect,
      TResponse
    >,
  ): CreateTransitionDef<
    TProtocolName,
    TStepName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TRequestSchema,
    TResponseSchema,
    TCapability,
    TEffect,
    TResponse
  >;

  /** Define a 3-stage (`capture -> effect -> fenced apply`) transition with full type inference. */
  step<
    const TStepName extends string,
    TRequestSchema extends z.ZodType,
    TResponseSchema extends z.ZodType,
    const TRequired extends keyof TFacts & string = never,
    TCapability = NoCapability,
    TEffect = void,
    const TResponse extends ReadonlyDeep<z.input<NoInfer<TResponseSchema>>> =
      ReadonlyDeep<z.input<NoInfer<TResponseSchema>>>,
  >(
    def: StepTransitionInput<
      TProtocolName,
      TStepName,
      TKey,
      TPhase,
      TBasis,
      TFacts,
      TRequired,
      TRequestSchema,
      TResponseSchema,
      TCapability,
      TEffect,
      TResponse
    >,
  ): StepTransitionDef<
    TProtocolName,
    TStepName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TRequired,
    TRequestSchema,
    TResponseSchema,
    TCapability,
    TEffect,
    TResponse
  >;
}

export interface ServerProtocolConfigured<
  TProtocolName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends Record<string, unknown>,
> {
  transitions<
    const TTransitions extends Record<
      string,
      { readonly kind: "create" | "transition" }
    >,
  >(
    build: (
      t: BoundTransitionBuilders<
        TProtocolName,
        TKey,
        TPhase,
        TBasis,
        TFacts
      >,
    ) => TTransitions,
  ): ServerProtocolDef<
    TProtocolName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TTransitions
  >;
}

export type ServerProtocolBuilder<
  TPhase extends string,
  TBasis,
  TKey extends string = string,
> = <
  const TProtocolName extends string,
  // deno-lint-ignore no-explicit-any
  const TFactSpecs extends Record<string, FactSpec<any, TBasis>>,
>(config: {
  readonly name: TProtocolName;
  readonly basisId: (basis: TBasis) => string;
  readonly facts: TFactSpecs;
}) => ServerProtocolConfigured<
  TProtocolName,
  TKey,
  TPhase,
  TBasis,
  {
    readonly [K in keyof TFactSpecs]: TFactSpecs[K] extends
      FactSpec<infer V, TBasis> ? V : never;
  }
>;

/**
 * Ergonomic two-stage builder for server protocols (analogous to `withState<State>()`):
 * fixes `(TPhase, TBasis, TKey)` once, infers `TFacts` from `facts` schemas, and
 * provides `t.create` / `t.step` with zero manual type arguments per transition.
 */
export function serverProtocol<
  TPhase extends string,
  TBasis,
  TKey extends string = string,
>(): ServerProtocolBuilder<TPhase, TBasis, TKey> {
  return <
    const TProtocolName extends string,
    // deno-lint-ignore no-explicit-any
    const TFactSpecs extends Record<string, FactSpec<any, TBasis>>,
  >(config: {
    readonly name: TProtocolName;
    readonly basisId: (basis: TBasis) => string;
    readonly facts: TFactSpecs;
  }) => {
    type TFacts = {
      readonly [K in keyof TFactSpecs]: TFactSpecs[K] extends
        FactSpec<infer V, TBasis> ? V : never;
    };

    const builders: BoundTransitionBuilders<
      TProtocolName,
      TKey,
      TPhase,
      TBasis,
      TFacts
    > = {
      cap: <TCapability>() => capabilityType<TCapability>(),
      create: (def) => ({ kind: "create", ...def }),
      step: (def) => ({ kind: "transition", ...def }),
    };

    return {
      transitions<
        const TTransitions extends Record<
          string,
          { readonly kind: "create" | "transition" }
        >,
      >(
        build: (
          t: BoundTransitionBuilders<
            TProtocolName,
            TKey,
            TPhase,
            TBasis,
            TFacts
          >,
        ) => TTransitions,
      ): ServerProtocolDef<
        TProtocolName,
        TKey,
        TPhase,
        TBasis,
        TFacts,
        TTransitions
      > {
        return {
          name: config.name,
          basisId: config.basisId,
          facts: config.facts as unknown as {
            readonly [K in keyof TFacts]: FactSpec<TFacts[K], TBasis>;
          },
          transitions: build(builders),
        };
      },
    };
  };
}

// =============================================================================
// Type Inference Utilities for Engine Callers
// =============================================================================

type TransitionInput<T> = T extends {
  readonly request: infer R extends z.ZodType;
} ? z.input<R>
  : never;

type TransitionOutput<T> = T extends {
  readonly response: infer R extends z.ZodType;
} ? z.output<R>
  : never;

type TransitionCapability<T> = T extends {
  readonly capability?: CapabilityToken<infer C> | undefined;
} ? C
  : NoCapability;

type TransitionRequired<T> = T extends {
  readonly requires?: readonly (infer Req extends string)[] | undefined;
} ? Req
  : never;

type ExecuteTailArgs<TCap> = IsNoCapability<TCap> extends true ?
    | [options?: ExecuteOptions | undefined]
    | [capability: undefined, options?: ExecuteOptions | undefined]
  : [TCap] extends [never]
    ? [capability: never, options?: ExecuteOptions | undefined]
  : undefined extends TCap
    ? [capability?: TCap, options?: ExecuteOptions | undefined]
  : [capability: TCap, options?: ExecuteOptions | undefined];

// =============================================================================
// Engine Implementation
// =============================================================================

/** Internal erased structural representation of a transition at runtime. */
interface RuntimeTransition<
  TPhase extends string,
  TBasis,
  TFacts extends object,
> {
  readonly kind: "create" | "transition";
  readonly name: string;
  readonly request: z.ZodType;
  readonly response: z.ZodType;
  readonly capability?: CapabilityToken<unknown> | undefined;
  readonly allowedPhases?: readonly TPhase[] | undefined;
  readonly inFlightPhase?: TPhase | undefined;
  readonly abortOnExternalBasisDrift?: boolean | undefined;
  readonly requires?: readonly string[] | undefined;
  readonly requireLiveFence?: boolean | undefined;
  readonly when?:
    | ((args: Record<string, unknown>) => string | null)
    | undefined;
  readonly effect?:
    | ((args: Record<string, unknown>) => unknown | Promise<unknown>)
    | undefined;
  readonly compensate?:
    | ((args: Record<string, unknown>) => void | Promise<void>)
    | undefined;
  readonly create?:
    | ((args: Record<string, unknown>) =>
      | {
        readonly phase: TPhase;
        readonly basis: TBasis;
        readonly facts?: Partial<TFacts> | undefined;
        readonly initialOpenObls?: readonly string[] | undefined;
        readonly response: unknown;
      }
      | Promise<{
        readonly phase: TPhase;
        readonly basis: TBasis;
        readonly facts?: Partial<TFacts> | undefined;
        readonly initialOpenObls?: readonly string[] | undefined;
        readonly response: unknown;
      }>)
    | undefined;
  readonly rebasedBasisFromEffect?:
    | ((args: Record<string, unknown>) =>
      | {
        readonly basis: TBasis;
        readonly allowFactRenewal?: readonly (keyof TFacts)[] | undefined;
        readonly setFacts?: Partial<TFacts> | undefined;
      }
      | undefined)
    | undefined;
  readonly apply?:
    | ((args: Record<string, unknown>) =>
      | TransitionMutation<TPhase, TBasis, TFacts, unknown>
      | Promise<TransitionMutation<TPhase, TBasis, TFacts, unknown>>)
    | undefined;
}

/** Running server protocol engine bound to a `ServerProtocolStore`. */
export interface ServerProtocolEngine<
  TProtocolName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TTransitions extends Record<
    string,
    { readonly kind: "create" | "transition" }
  >,
> {
  readonly protocol: ServerProtocolDef<
    TProtocolName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TTransitions
  >;

  /** Execute transition `step` on correlated entity `key`. */
  execute<K extends keyof TTransitions & string>(
    step: K,
    key: TKey,
    input: TransitionInput<TTransitions[K]>,
    ...args: ExecuteTailArgs<TransitionCapability<TTransitions[K]>>
  ): Promise<TransitionOutput<TTransitions[K]>>;

  /**
   * Execute an effect-free transition `step` synchronously inside a single
   * `store.transactSync(...)` transaction (e.g. `node:sqlite` `BEGIN IMMEDIATE`).
   *
   * Throws `TypeError` if the backing store does not implement `transactSync`
   * or if `step` declares an `effect` / returns a `Promise` from `create`/`apply`.
   */
  executeSync<K extends keyof TTransitions & string>(
    step: K,
    key: TKey,
    input: TransitionInput<TTransitions[K]>,
    ...args: ExecuteTailArgs<TransitionCapability<TTransitions[K]>>
  ): TransitionOutput<TTransitions[K]>;

  /**
   * Deterministically abandon entity `key` into `terminalPhase`, draining all
   * `openObls` and bumping `revision` to fence any stale in-flight workers.
   */
  abandon(key: TKey, terminalPhase: TPhase): Promise<AbandonResult>;

  /**
   * Synchronously abandon entity `key` inside `store.transactSync(...)`,
   * draining all `openObls` and bumping `revision`.
   */
  abandonSync(key: TKey, terminalPhase: TPhase): AbandonResult;

  /** Compute currently active facts for a record on its basis. */
  activeFactsOf(
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): Partial<TFacts>;

  /**
   * Runtime verification that a `TransitionProof` for `step` was genuinely
   * minted by this engine instance (throws `TypeError` on cast/forgery).
   */
  verifyProof<K extends keyof TTransitions & string>(
    step: K,
    proof: TransitionProof<
      TProtocolName,
      K,
      TBasis,
      TransitionRequired<TTransitions[K]>
    >,
  ): TransitionProof<
    TProtocolName,
    K,
    TBasis,
    TransitionRequired<TTransitions[K]>
  >;
}

/**
 * Create a concurrent, basis-fenced server protocol engine backed by `store`.
 */
export function createServerProtocolEngine<
  TProtocolName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TTransitions extends Record<
    string,
    { readonly kind: "create" | "transition" }
  >,
>(
  protocol: ServerProtocolDef<
    TProtocolName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TTransitions
  >,
  store: ServerProtocolStore<TKey, TPhase, TBasis, TFacts>,
  options: ServerProtocolEngineOptions = {},
): ServerProtocolEngine<
  TProtocolName,
  TKey,
  TPhase,
  TBasis,
  TFacts,
  TTransitions
> {
  const now = options.now ?? (() => new Date().toISOString());
  const maxLedgerEntries = options.maxLedgerEntries ?? null;
  if (
    maxLedgerEntries !== null &&
    (!Number.isSafeInteger(maxLedgerEntries) || maxLedgerEntries < 1)
  ) {
    throw new RangeError(
      `maxLedgerEntries must be a positive safe integer, got ${
        String(maxLedgerEntries)
      }`,
    );
  }

  const proofMints = new Map<
    string,
    ReturnType<
      typeof createCapabilityMint<
        string,
        {
          readonly protocol: TProtocolName;
          readonly step: string;
          readonly key: string;
          readonly basis: TBasis;
          readonly basisId: string;
          readonly basisEpoch: number;
          readonly verifiedFacts: readonly string[];
          readonly verifiedFactSet: Readonly<Record<string, true>>;
        }
      >
    >
  >();
  for (const [stepName, rawDef] of Object.entries(protocol.transitions)) {
    const tDef = rawDef as unknown as RuntimeTransition<TPhase, TBasis, TFacts>;
    if (tDef.kind === "transition" && tDef.requireLiveFence === false) {
      throw new Error(
        `Protocol "${protocol.name}" transition "${stepName}" cannot set requireLiveFence=false without breaking TransitionProof soundness (live phase, guard, and fact fencing are mandatory)`,
      );
    }
    proofMints.set(
      stepName,
      createCapabilityMint(`protocol:${protocol.name}:${stepName}`),
    );
  }

  const factEntries = Object.entries(protocol.facts) as [
    keyof TFacts & string,
    FactSpec<unknown, TBasis>,
  ][];

  const epochOf = (record: ProtocolRecord<TPhase, TBasis, TFacts>): number =>
    record.basisEpoch ?? 0;

  const projectFacts = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): readonly FactSlot[] => {
    const slots: FactSlot[] = [];
    for (const [factName, spec] of factEntries) {
      const stamped = record.facts[factName];
      if (!stamped) continue;
      slots.push({
        name: factName,
        bound_to_basis: spec.boundToBasis ?? true,
        basis_id: stamped.basisId,
        basis_epoch: stamped.basisEpoch ?? null,
        origin: "KeepExisting",
      });
    }
    return slots;
  };

  const projectLedger = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): readonly LedgerEntry[] =>
    (record.ledger ?? []).map((entry) => ({
      commit_key: entry.commitKey,
      step_name: entry.stepName,
    }));

  const projectRecord = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): BasisState => ({
    revision: record.revision,
    phase: record.phase,
    basis_id: record.basisId,
    basis_epoch: epochOf(record),
    facts: projectFacts(record),
    ledger: projectLedger(record),
    open_obls: [...(record.openObls ?? [])],
  });

  const ledgerResponseMap = (
    record: ProtocolRecord<TPhase, TBasis, TFacts> | null,
    extraKey?: string | null,
    extraResponse?: unknown,
  ): Map<string, unknown> => {
    const map = new Map<string, unknown>();
    if (record?.ledger) {
      for (const entry of record.ledger) {
        if (!map.has(entry.commitKey)) {
          map.set(entry.commitKey, entry.response);
        }
      }
    }
    if (extraKey !== undefined && extraKey !== null) {
      map.set(extraKey, extraResponse);
    }
    return map;
  };

  const findSavedLedgerResponse = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
    commitKey: string,
  ): unknown => {
    const found = (record.ledger ?? []).find((e) => e.commitKey === commitKey);
    return found?.response;
  };

  const hydrateRecord = (
    state: BasisState,
    ctx: {
      readonly recordBasis: TBasis;
      readonly existingFacts: StoredFacts<TFacts, TBasis>;
      readonly capturedBasis?: TBasis | undefined;
      readonly nextBasis?: TBasis | undefined;
      readonly renewedValues?: ReadonlyMap<string, unknown> | undefined;
      readonly setValues?: ReadonlyMap<string, unknown> | undefined;
      readonly ledgerResponses?: ReadonlyMap<string, unknown> | undefined;
      readonly preserveEmptyLedger?: boolean | undefined;
      readonly preserveEmptyObls?: boolean | undefined;
      readonly timestamp?: string | undefined;
    },
  ): ProtocolRecord<TPhase, TBasis, TFacts> => {
    let ts = ctx.timestamp;
    const getTs = (): string => {
      ts ??= now();
      return ts;
    };
    const nextBasis = ctx.nextBasis ?? ctx.recordBasis;
    const rawExisting = ctx.existingFacts as Record<
      string,
      StampedFact<unknown, TBasis> | undefined
    >;
    const hydratedFacts: Record<
      string,
      StampedFact<unknown, TBasis> | undefined
    > = {};

    for (const slot of state.facts) {
      const slotEpoch = slot.basis_epoch === null
        ? undefined
        : slot.basis_epoch;
      switch (slot.origin) {
        case "KeepExisting": {
          const prev = rawExisting[slot.name];
          if (!prev) continue;
          if (
            prev.basisId === slot.basis_id &&
            prev.basisEpoch === slotEpoch
          ) {
            hydratedFacts[slot.name] = prev;
          } else {
            hydratedFacts[slot.name] = {
              ...prev,
              basisId: slot.basis_id,
              basisEpoch: slotEpoch,
            };
          }
          break;
        }
        case "Renewed": {
          if (!ctx.renewedValues?.has(slot.name)) continue;
          hydratedFacts[slot.name] = {
            value: ctx.renewedValues.get(slot.name),
            basis: nextBasis,
            basisId: slot.basis_id,
            basisEpoch: slotEpoch,
            establishedAt: getTs(),
          };
          break;
        }
        case "SetCaptured": {
          if (!ctx.setValues?.has(slot.name)) continue;
          hydratedFacts[slot.name] = {
            value: ctx.setValues.get(slot.name),
            basis: ctx.capturedBasis ?? ctx.recordBasis,
            basisId: slot.basis_id,
            basisEpoch: slotEpoch,
            establishedAt: getTs(),
          };
          break;
        }
        case "SetNext": {
          if (!ctx.setValues?.has(slot.name)) continue;
          hydratedFacts[slot.name] = {
            value: ctx.setValues.get(slot.name),
            basis: nextBasis,
            basisId: slot.basis_id,
            basisEpoch: slotEpoch,
            establishedAt: getTs(),
          };
          break;
        }
      }
    }

    const hydratedLedger: readonly ProtocolLedgerEntry[] | undefined =
      state.ledger.length > 0 || ctx.preserveEmptyLedger
        ? state.ledger.map((e) => ({
          commitKey: e.commit_key,
          stepName: e.step_name,
          response: ctx.ledgerResponses?.get(e.commit_key),
        }))
        : undefined;

    const hydratedObls: readonly string[] | undefined =
      state.open_obls.length > 0 || ctx.preserveEmptyObls
        ? [...state.open_obls]
        : undefined;

    return {
      revision: state.revision,
      phase: state.phase as TPhase,
      basis: ctx.recordBasis,
      basisId: state.basis_id,
      basisEpoch: state.basis_epoch,
      facts: hydratedFacts as StoredFacts<TFacts, TBasis>,
      ...(hydratedLedger !== undefined ? { ledger: hydratedLedger } : {}),
      ...(hydratedObls !== undefined ? { openObls: hydratedObls } : {}),
    };
  };

  const activeFactsOf = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): Partial<TFacts> => {
    const activeNames = active_fact_names({
      basis_id: record.basisId,
      basis_epoch: epochOf(record),
      facts: projectFacts(record),
    });
    const out: Partial<TFacts> = {};
    for (const name of activeNames) {
      const fk = name as keyof TFacts & string;
      const stamped = record.facts[fk];
      if (stamped !== undefined) {
        out[fk] = stamped.value as TFacts[typeof fk];
      }
    }
    return out;
  };

  const buildSnapshot = (
    key: TKey,
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): CapturedSnapshot<TKey, TPhase, TBasis, TFacts, never> => ({
    key,
    revision: record.revision,
    phase: record.phase,
    basis: record.basis,
    basisId: record.basisId,
    basisEpoch: epochOf(record),
    activeFacts: activeFactsOf(record) as ActiveFactsView<TFacts, never>,
    storedFacts: record.facts,
  });

  const parseSetFacts = (
    rawFacts: Partial<TFacts> | undefined,
  ): {
    readonly specs: readonly FactSpecInput[];
    readonly values: ReadonlyMap<string, unknown>;
  } => {
    const specs: FactSpecInput[] = [];
    const values = new Map<string, unknown>();
    if (!rawFacts) {
      return { specs, values };
    }
    for (
      const [fk, fv] of Object.entries(rawFacts) as [
        keyof TFacts & string,
        unknown,
      ][]
    ) {
      if (fv === undefined) continue;
      const spec = protocol.facts[fk];
      if (!spec) continue;
      values.set(fk, spec.schema.parse(fv));
      specs.push({ name: fk, bound_to_basis: spec.boundToBasis ?? true });
    }
    return { specs, values };
  };

  const toRevokeSpecs = (
    revokeFacts: readonly (keyof TFacts)[] | undefined,
  ): readonly FactSpecInput[] => {
    if (!revokeFacts || revokeFacts.length === 0) return [];
    const specs: FactSpecInput[] = [];
    for (const fk of revokeFacts) {
      const name = fk as keyof TFacts & string;
      const spec = protocol.facts[name];
      specs.push({
        name,
        bound_to_basis: spec ? (spec.boundToBasis ?? true) : false,
      });
    }
    return specs;
  };

  const evaluateRenewals = (
    originRecord: ProtocolRecord<TPhase, TBasis, TFacts>,
    eligibleNames: readonly string[],
    nextBasis: TBasis,
    nextBasisId: string,
  ): {
    readonly renewedFacts: readonly string[];
    readonly renewedValues: ReadonlyMap<string, unknown>;
  } => {
    const renewedFacts: string[] = [];
    const renewedValues = new Map<string, unknown>();
    if (nextBasisId === originRecord.basisId || eligibleNames.length === 0) {
      return { renewedFacts, renewedValues };
    }
    for (const name of eligibleNames) {
      const fk = name as keyof TFacts & string;
      const spec = protocol.facts[fk];
      const existing = originRecord.facts[fk];
      if (!spec?.renewOnBasisChange || !existing) continue;
      const renewed = spec.renewOnBasisChange(existing, nextBasis);
      if (renewed !== undefined) {
        renewedValues.set(name, spec.schema.parse(renewed));
        renewedFacts.push(name);
      }
    }
    return { renewedFacts, renewedValues };
  };

  const missingFactError = (
    stepName: string,
    basisId: string,
    missingFact: string,
    staleBasis: string | null,
  ): StepNotAvailableError =>
    new StepNotAvailableError(
      staleBasis !== null
        ? `Fact "${missingFact}" required by "${stepName}" is stale for current basis "${basisId}" (was stamped on "${staleBasis}")`
        : `Fact "${missingFact}" required by "${stepName}" has not been established`,
      protocol.name,
      stepName,
      missingFact,
    );

  const idempotencyMismatchError = (
    stepName: string,
    key: TKey,
    commitKey: string,
    matchedStep: string | null,
  ): ProtocolConflictError =>
    new ProtocolConflictError(
      `Idempotency key "${commitKey}" on "${key}" was already committed for step "${
        matchedStep ?? "unknown"
      }", not "${stepName}"`,
      protocol.name,
      stepName,
      "idempotency_conflict",
    );

  const missingObligationError = (
    stepName: string,
    key: TKey,
    missingObl: string | null,
  ): ProtocolConflictError =>
    new ProtocolConflictError(
      `Transition "${stepName}" on "${key}" cannot consume missing obligation "${
        missingObl ?? "unknown"
      }"`,
      protocol.name,
      stepName,
      "missing_obligation",
    );

  const parseExecArgs = (
    transition: RuntimeTransition<TPhase, TBasis, TFacts>,
    tailArgs: readonly unknown[],
  ): {
    readonly capability: unknown;
    readonly commitKey: string | null;
  } => {
    if (transition.capability === undefined) {
      const maybeOpts = (tailArgs[1] ?? tailArgs[0]) as
        | ExecuteOptions
        | undefined;
      return {
        capability: undefined,
        commitKey: maybeOpts?.idempotencyKey ?? null,
      };
    }
    const capability = tailArgs[0];
    const maybeOpts = tailArgs[1] as ExecuteOptions | undefined;
    return {
      capability,
      commitKey: maybeOpts?.idempotencyKey ?? null,
    };
  };

  const runCompensation = async (
    transition: RuntimeTransition<TPhase, TBasis, TFacts>,
    stepName: string,
    args: Record<string, unknown>,
    originalError: unknown,
  ): Promise<never> => {
    if (transition.effect && transition.compensate) {
      try {
        await transition.compensate({ ...args, error: originalError });
      } catch (compensationError) {
        throw new Error(
          `Compensation for "${protocol.name}.${stepName}" failed after transition abort`,
          { cause: { originalError, compensationError } },
        );
      }
    }
    throw originalError;
  };

  const runReplayCompensation = async (
    transition: RuntimeTransition<TPhase, TBasis, TFacts>,
    stepName: string,
    key: TKey,
    args: Record<string, unknown>,
  ): Promise<void> => {
    if (transition.effect && transition.compensate) {
      const replayErr = new ProtocolConflictError(
        `Concurrent idempotent replay for "${stepName}" on "${key}"`,
        protocol.name,
        stepName,
        "idempotency_conflict",
      );
      try {
        await transition.compensate({ ...args, error: replayErr });
      } catch (compensationError) {
        throw new Error(
          `Compensation for "${protocol.name}.${stepName}" failed after concurrent idempotent replay`,
          { cause: { originalError: replayErr, compensationError } },
        );
      }
    }
  };

  const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function";

  return {
    protocol,
    activeFactsOf,

    verifyProof(step, proof) {
      const mint = proofMints.get(step);
      if (!mint) {
        throw new UnknownStepError(protocol.name, step);
      }
      return mint.verify(proof) as typeof proof;
    },

    async abandon(key, terminalPhase) {
      return await store.transact<AbandonResult>(key, (current) => {
        const out = evaluate_abandon({
          current: current ? projectRecord(current) : null,
          terminal_phase: terminalPhase,
        });
        if (!out.abandoned || out.next_state === null || current === null) {
          return {
            record: current,
            result: { abandoned: false, dischargedObls: [] },
          };
        }
        const nextRecord = hydrateRecord(out.next_state, {
          recordBasis: current.basis,
          existingFacts: current.facts,
          ledgerResponses: ledgerResponseMap(current),
          preserveEmptyLedger: current.ledger !== undefined,
          preserveEmptyObls: current.openObls !== undefined ||
            out.discharged_obls.length > 0,
        });
        return {
          record: nextRecord,
          result: {
            abandoned: true,
            dischargedObls: [...out.discharged_obls],
          },
        };
      });
    },

    abandonSync(key, terminalPhase) {
      if (!store.transactSync) {
        throw new TypeError(
          `Protocol "${protocol.name}" store does not support synchronous abandonSync (missing transactSync)`,
        );
      }
      return store.transactSync<AbandonResult>(key, (current) => {
        const out = evaluate_abandon({
          current: current ? projectRecord(current) : null,
          terminal_phase: terminalPhase,
        });
        if (!out.abandoned || out.next_state === null || current === null) {
          return {
            record: current,
            result: { abandoned: false, dischargedObls: [] },
          };
        }
        const nextRecord = hydrateRecord(out.next_state, {
          recordBasis: current.basis,
          existingFacts: current.facts,
          ledgerResponses: ledgerResponseMap(current),
          preserveEmptyLedger: current.ledger !== undefined,
          preserveEmptyObls: current.openObls !== undefined ||
            out.discharged_obls.length > 0,
        });
        return {
          record: nextRecord,
          result: {
            abandoned: true,
            dischargedObls: [...out.discharged_obls],
          },
        };
      });
    },

    async execute(stepName, key, rawInput, ...tailArgs) {
      const rawTransition = protocol.transitions[stepName];
      if (!rawTransition) {
        throw new UnknownStepError(protocol.name, stepName);
      }
      const transition = rawTransition as unknown as RuntimeTransition<
        TPhase,
        TBasis,
        TFacts
      >;
      const parsedInputRes = transition.request.safeParse(rawInput);
      if (!parsedInputRes.success) {
        throw new InvalidRequestError(
          `Invalid input for "${stepName}": ${parsedInputRes.error.message}`,
          protocol.name,
          stepName,
          parsedInputRes.error.issues,
        );
      }
      const parsedInput = parsedInputRes.data;
      const { capability, commitKey } = parseExecArgs(transition, tailArgs);
      const mint = proofMints.get(stepName)!;
      const driftPolicy = transition.abortOnExternalBasisDrift
        ? "AbortOnDrift"
        : "AllowDrift";

      // -----------------------------------------------------------------------
      // Case 1: Initial creation transition
      // -----------------------------------------------------------------------
      if (transition.kind === "create") {
        type CreatePrecheck =
          | { readonly kind: "proceed" }
          | { readonly kind: "replay"; readonly response: unknown };

        const precheck = await store.transact<CreatePrecheck>(
          key,
          (existing) => {
            if (existing !== null) {
              const lk = lookup_ledger({
                ledger: projectLedger(existing),
                commit_key: commitKey,
                step_name: stepName,
              });
              if (lk.status === "Replay" && commitKey !== null) {
                return {
                  record: existing,
                  result: {
                    kind: "replay",
                    response: findSavedLedgerResponse(existing, commitKey),
                  },
                };
              }
              if (lk.status === "OpMismatch" && commitKey !== null) {
                throw idempotencyMismatchError(
                  stepName,
                  key,
                  commitKey,
                  lk.matched_step,
                );
              }
              throw new ProtocolConflictError(
                `Entity "${key}" already exists in protocol "${protocol.name}"`,
                protocol.name,
                stepName,
                "entity_exists",
              );
            }
            if (transition.when) {
              const refusal = transition.when({
                key,
                input: parsedInput,
                capability,
              });
              if (refusal !== null) {
                throw new StepRefusedError(
                  `Transition "${stepName}" refused: ${refusal}`,
                  protocol.name,
                  stepName,
                  stepName,
                );
              }
            }
            return { record: existing, result: { kind: "proceed" } };
          },
        );

        if (precheck.kind === "replay") {
          return precheck.response as TransitionOutput<
            TTransitions[typeof stepName]
          >;
        }

        const effectResult = transition.effect
          ? await transition.effect({ key, input: parsedInput, capability })
          : undefined;

        type CreateCommitResult =
          | { readonly kind: "committed"; readonly response: unknown }
          | {
            readonly kind: "replay_and_compensate";
            readonly response: unknown;
          };

        let commitRes: CreateCommitResult;
        try {
          commitRes = await store.transact<CreateCommitResult>(
            key,
            async (existing) => {
              if (existing !== null) {
                const evalExisting = evaluate_create({
                  existing: projectRecord(existing),
                  step_name: stepName,
                  commit_key: commitKey,
                  max_ledger_entries: maxLedgerEntries,
                  when_refusal: null,
                  created_phase: "",
                  created_basis_id: "",
                  minted_basis_id: null,
                  initial_facts: [],
                  initial_open_obls: [],
                });
                if (
                  evalExisting.kind === "ReplayLedger" && commitKey !== null
                ) {
                  return {
                    record: existing,
                    result: {
                      kind: "replay_and_compensate",
                      response: findSavedLedgerResponse(existing, commitKey),
                    },
                  };
                }
                if (
                  evalExisting.kind === "ConflictIdempotencyMismatch" &&
                  commitKey !== null
                ) {
                  throw idempotencyMismatchError(
                    stepName,
                    key,
                    commitKey,
                    evalExisting.matched_step,
                  );
                }
                throw new ProtocolConflictError(
                  `Entity "${key}" was concurrently created`,
                  protocol.name,
                  stepName,
                  "entity_exists",
                );
              }

              let mintedBasisId: string | null = null;
              const created = await transition.create!({
                key,
                input: parsedInput,
                capability,
                effectResult,
                mintProof: (basis: TBasis) => {
                  const bId = protocol.basisId(basis);
                  mintedBasisId = bId;
                  return mint.mint({
                    protocol: protocol.name,
                    step: stepName,
                    key,
                    basis,
                    basisId: bId,
                    basisEpoch: INITIAL_EPOCH,
                    verifiedFacts: [],
                    verifiedFactSet: {},
                  });
                },
              });
              const createdBasisId = protocol.basisId(created.basis);
              const parsedInitial = parseSetFacts(created.facts);
              const evalOut = evaluate_create({
                existing: null,
                step_name: stepName,
                commit_key: commitKey,
                max_ledger_entries: maxLedgerEntries,
                when_refusal: null,
                created_phase: created.phase,
                created_basis_id: createdBasisId,
                minted_basis_id: mintedBasisId,
                initial_facts: parsedInitial.specs,
                initial_open_obls: created.initialOpenObls ?? [],
              });
              if (evalOut.kind === "ConflictMintedBasisMismatch") {
                throw new ProtocolConflictError(
                  `Proof minted during "${stepName}" for basis "${mintedBasisId}" does not match created basis "${createdBasisId}"`,
                  protocol.name,
                  stepName,
                  "basis_changed",
                );
              }
              const parsedRes = transition.response.safeParse(created.response);
              if (!parsedRes.success) {
                throw new InvalidResponseError(
                  `Invalid response from "${stepName}": ${parsedRes.error.message}`,
                  protocol.name,
                  stepName,
                  parsedRes.error.issues,
                );
              }
              const newRecord = hydrateRecord(evalOut.next_state!, {
                recordBasis: created.basis,
                existingFacts: {} as StoredFacts<TFacts, TBasis>,
                nextBasis: created.basis,
                setValues: parsedInitial.values,
                ledgerResponses: ledgerResponseMap(
                  null,
                  commitKey,
                  parsedRes.data,
                ),
              });
              return {
                record: newRecord,
                result: { kind: "committed", response: parsedRes.data },
              };
            },
          );
        } catch (createErr) {
          return await runCompensation(
            transition,
            stepName,
            { key, input: parsedInput, capability, effectResult },
            createErr,
          );
        }

        if (commitRes.kind === "replay_and_compensate") {
          await runReplayCompensation(
            transition,
            stepName,
            key,
            { key, input: parsedInput, capability, effectResult },
          );
        }
        return commitRes.response as TransitionOutput<
          TTransitions[typeof stepName]
        >;
      }

      // -----------------------------------------------------------------------
      // Case 2: Existing-record 3-stage transition (`capture -> effect -> apply`)
      // -----------------------------------------------------------------------
      const allowedPhases = transition.allowedPhases ?? [];
      const requiredFacts = transition.requires ?? [];
      const observer = store.observeLiveBasis ?? store.observeLiveBasisSync;

      let preInFlightPhase: TPhase | null = null;
      let inFlightRevision: number | null = null;
      type CaptureOutcome =
        | {
          readonly kind: "captured";
          readonly captured: CapturedSnapshot<
            TKey,
            TPhase,
            TBasis,
            TFacts,
            never
          >;
        }
        | { readonly kind: "replay"; readonly response: unknown }
        | { readonly kind: "error"; readonly error: unknown };

      const captureOutcome = await store.transact<CaptureOutcome>(
        key,
        async (existing) => {
          // Check idempotency ledger BEFORE calling `observer` so retries of
          // terminal commits replay cleanly even if external state is gone.
          if (existing !== null && commitKey !== null) {
            const preLk = lookup_ledger({
              ledger: projectLedger(existing),
              commit_key: commitKey,
              step_name: stepName,
            });
            if (preLk.status === "Replay") {
              return {
                record: existing,
                result: {
                  kind: "replay",
                  response: findSavedLedgerResponse(existing, commitKey),
                },
              };
            }
            if (preLk.status === "OpMismatch") {
              return {
                record: existing,
                result: {
                  kind: "error",
                  error: idempotencyMismatchError(
                    stepName,
                    key,
                    commitKey,
                    preLk.matched_step,
                  ),
                },
              };
            }
          }

          let observedBasis: TBasis | undefined;
          let observedBasisId: string | null = null;
          if (existing !== null && observer) {
            observedBasis = await observer(key, existing);
            observedBasisId = protocol.basisId(observedBasis);
          }

          const capOut = evaluate_capture({
            existing: existing ? projectRecord(existing) : null,
            step_name: stepName,
            commit_key: commitKey,
            observed_basis_id: observedBasisId,
            drift_policy: driftPolicy,
            allowed_phases: allowedPhases,
            required_facts: requiredFacts,
            in_flight_phase: transition.inFlightPhase ?? null,
          });

          switch (capOut.kind) {
            case "MissingEntity":
              return {
                record: null,
                result: {
                  kind: "error",
                  error: new StepNotAvailableError(
                    `Cannot execute "${stepName}": entity "${key}" has not been created`,
                    protocol.name,
                    stepName,
                    "create",
                  ),
                },
              };
            case "ReplayLedger":
              return {
                record: existing,
                result: {
                  kind: "replay",
                  response: findSavedLedgerResponse(existing!, commitKey!),
                },
              };
            case "ConflictIdempotencyMismatch":
              return {
                record: existing,
                result: {
                  kind: "error",
                  error: idempotencyMismatchError(
                    stepName,
                    key,
                    commitKey!,
                    capOut.matched_step,
                  ),
                },
              };
            case "ConflictBasisChanged": {
              const driftedRec = hydrateRecord(capOut.persisted_state!, {
                recordBasis: capOut.drifted ? observedBasis! : existing!.basis,
                existingFacts: existing!.facts,
                ledgerResponses: ledgerResponseMap(existing),
                preserveEmptyLedger: existing!.ledger !== undefined,
                preserveEmptyObls: existing!.openObls !== undefined,
              });
              return {
                record: driftedRec,
                result: {
                  kind: "error",
                  error: new ProtocolConflictError(
                    `Basis of "${key}" drifted out-of-band before "${stepName}" (now "${driftedRec.basisId}")`,
                    protocol.name,
                    stepName,
                    "basis_changed",
                  ),
                },
              };
            }
            case "ConflictInvalidPhase": {
              const rec = capOut.drifted
                ? hydrateRecord(capOut.persisted_state!, {
                  recordBasis: observedBasis!,
                  existingFacts: existing!.facts,
                  ledgerResponses: ledgerResponseMap(existing),
                  preserveEmptyLedger: existing!.ledger !== undefined,
                  preserveEmptyObls: existing!.openObls !== undefined,
                })
                : existing!;
              return {
                record: rec,
                result: {
                  kind: "error",
                  error: new ProtocolConflictError(
                    `Transition "${stepName}" is not allowed while in phase "${rec.phase}" (allowed: ${
                      allowedPhases.join(", ")
                    })`,
                    protocol.name,
                    stepName,
                    "invalid_phase",
                  ),
                },
              };
            }
            case "MissingFact": {
              const rec = capOut.drifted
                ? hydrateRecord(capOut.persisted_state!, {
                  recordBasis: observedBasis!,
                  existingFacts: existing!.facts,
                  ledgerResponses: ledgerResponseMap(existing),
                  preserveEmptyLedger: existing!.ledger !== undefined,
                  preserveEmptyObls: existing!.openObls !== undefined,
                })
                : existing!;
              return {
                record: rec,
                result: {
                  kind: "error",
                  error: missingFactError(
                    stepName,
                    rec.basisId,
                    capOut.missing_fact!,
                    capOut.missing_fact_stale_basis,
                  ),
                },
              };
            }
            case "Proceed": {
              const syncedRec = capOut.drifted
                ? hydrateRecord(capOut.captured_state!, {
                  recordBasis: observedBasis!,
                  existingFacts: existing!.facts,
                  ledgerResponses: ledgerResponseMap(existing),
                  preserveEmptyLedger: existing!.ledger !== undefined,
                  preserveEmptyObls: existing!.openObls !== undefined,
                })
                : existing!;
              const snap = buildSnapshot(key, syncedRec);
              if (transition.when) {
                const refusal = transition.when({
                  snapshot: snap,
                  input: parsedInput,
                  capability,
                });
                if (refusal !== null) {
                  return {
                    record: capOut.drifted ? syncedRec : existing,
                    result: {
                      kind: "error",
                      error: new StepRefusedError(
                        `Transition "${stepName}" refused: ${refusal}`,
                        protocol.name,
                        stepName,
                        stepName,
                      ),
                    },
                  };
                }
              }
              const persistedRec = capOut.entered_in_flight
                ? hydrateRecord(capOut.persisted_state!, {
                  recordBasis: syncedRec.basis,
                  existingFacts: syncedRec.facts,
                  ledgerResponses: ledgerResponseMap(existing),
                  preserveEmptyLedger: existing!.ledger !== undefined,
                  preserveEmptyObls: existing!.openObls !== undefined,
                })
                : syncedRec;
              if (capOut.entered_in_flight) {
                preInFlightPhase = capOut.pre_in_flight_phase as TPhase;
                inFlightRevision = capOut.in_flight_revision;
              }
              return {
                record: persistedRec,
                result: { kind: "captured", captured: snap },
              };
            }
          }
        },
      );

      if (captureOutcome.kind === "replay") {
        return captureOutcome.response as TransitionOutput<
          TTransitions[typeof stepName]
        >;
      }
      if (captureOutcome.kind === "error") {
        throw captureOutcome.error;
      }
      const captured = captureOutcome.captured;

      const restoreInFlightPhaseOnAbort = async () => {
        if (
          !transition.inFlightPhase ||
          preInFlightPhase === null ||
          inFlightRevision === null
        ) return;
        await store.transact(key, async (cur) => {
          let observedBasis: TBasis | undefined;
          let observedBasisId: string | null = null;
          if (
            cur !== null &&
            observer &&
            cur.phase === transition.inFlightPhase &&
            cur.revision === inFlightRevision
          ) {
            observedBasis = await observer(key, cur);
            observedBasisId = protocol.basisId(observedBasis);
          }
          const restOut = evaluate_restore_in_flight({
            current: cur ? projectRecord(cur) : null,
            in_flight_phase: transition.inFlightPhase ?? null,
            pre_in_flight_phase: preInFlightPhase,
            in_flight_revision: inFlightRevision,
            observed_basis_id: observedBasisId,
          });
          if (!restOut.restored || restOut.next_state === null || !cur) {
            return { record: cur, result: undefined };
          }
          const restoredRec = hydrateRecord(restOut.next_state, {
            recordBasis: restOut.drifted ? observedBasis! : cur.basis,
            existingFacts: cur.facts,
            ledgerResponses: ledgerResponseMap(cur),
            preserveEmptyLedger: cur.ledger !== undefined,
            preserveEmptyObls: cur.openObls !== undefined,
          });
          return { record: restoredRec, result: undefined };
        });
      };

      let effectResult: unknown;
      try {
        effectResult = transition.effect
          ? await transition.effect({
            captured,
            input: parsedInput,
            capability,
          })
          : undefined;
      } catch (effectError) {
        await restoreInFlightPhaseOnAbort();
        throw effectError;
      }

      type ApplyOutcome =
        | { readonly kind: "committed"; readonly response: unknown }
        | {
          readonly kind: "replay_and_compensate";
          readonly response: unknown;
        }
        | { readonly kind: "error"; readonly error: unknown };

      let applyOutcome: ApplyOutcome;
      try {
        applyOutcome = await store.transact<ApplyOutcome>(
          key,
          async (existing) => {
            const existingState = existing ? projectRecord(existing) : null;
            const existingLedgerResponses = ledgerResponseMap(existing);
            const preLookup = existingState !== null
              ? lookup_ledger({
                ledger: existingState.ledger,
                commit_key: commitKey,
                step_name: stepName,
              })
              : null;
            const storeDrifted = existingState !== null &&
              (existingState.basis_id !== captured.basisId ||
                existingState.basis_epoch !== captured.basisEpoch);

            let projectedBasis: TBasis | undefined;
            let projectedBasisId: string | null = null;
            let projectedRenewedFacts: readonly string[] = [];
            let projectedRenewedValues: ReadonlyMap<string, unknown> =
              new Map();
            let projectedSetSpecs: readonly FactSpecInput[] = [];
            let projectedSetValues: ReadonlyMap<string, unknown> = new Map();

            const shouldSkipCallbacks = existing === null ||
              existingState === null ||
              preLookup?.status !== "Absent" ||
              (driftPolicy === "AbortOnDrift" && storeDrifted);

            if (!shouldSkipCallbacks && transition.rebasedBasisFromEffect) {
              const projected = transition.rebasedBasisFromEffect({
                captured,
                effectResult,
              });
              if (projected) {
                projectedBasis = projected.basis;
                projectedBasisId = protocol.basisId(projected.basis);
                if (
                  projected.allowFactRenewal &&
                  projected.allowFactRenewal.length > 0
                ) {
                  const activeOnExisting = active_fact_names({
                    basis_id: existingState.basis_id,
                    basis_epoch: existingState.basis_epoch,
                    facts: existingState.facts,
                  });
                  const allowSet = new Set(
                    projected.allowFactRenewal as readonly string[],
                  );
                  const eligible = activeOnExisting.filter((fn) => {
                    const spec = protocol.facts[fn as keyof TFacts & string];
                    return (spec?.boundToBasis ?? true) && allowSet.has(fn);
                  });
                  const ren = evaluateRenewals(
                    existing,
                    eligible,
                    projected.basis,
                    projectedBasisId,
                  );
                  projectedRenewedFacts = ren.renewedFacts;
                  projectedRenewedValues = ren.renewedValues;
                }
                const parsedProjSet = parseSetFacts(projected.setFacts);
                projectedSetSpecs = parsedProjSet.specs;
                projectedSetValues = parsedProjSet.values;
              }
            }

            const baseFenceInput = {
              existing: existingState,
              step_name: stepName,
              commit_key: commitKey,
              captured_basis_id: captured.basisId,
              captured_basis_epoch: captured.basisEpoch,
              in_flight_phase: transition.inFlightPhase ?? null,
              pre_in_flight_phase: preInFlightPhase,
              in_flight_revision: inFlightRevision,
              drift_policy: driftPolicy,
              allowed_phases: allowedPhases,
              required_facts: requiredFacts,
              projected_basis_id: projectedBasisId,
              projected_renewed_facts: projectedRenewedFacts,
              projected_set_facts: projectedSetSpecs,
            } as const;

            const preFence = evaluate_fence_apply({
              ...baseFenceInput,
              observed_basis_id: null,
            });

            let fenceOut = preFence;
            let observedBasis: TBasis | undefined;
            if (
              !shouldSkipCallbacks &&
              existing !== null &&
              observer &&
              preFence.pre_sync_state
            ) {
              const preSyncForObserver = hydrateRecord(
                preFence.pre_sync_state,
                {
                  recordBasis: projectedBasis ?? existing.basis,
                  existingFacts: existing.facts,
                  nextBasis: projectedBasis ?? existing.basis,
                  renewedValues: projectedRenewedValues,
                  setValues: projectedSetValues,
                  ledgerResponses: existingLedgerResponses,
                  preserveEmptyLedger: existing.ledger !== undefined,
                  preserveEmptyObls: existing.openObls !== undefined,
                },
              );
              observedBasis = await observer(key, preSyncForObserver);
              const observedBasisId = protocol.basisId(observedBasis);
              if (observedBasisId !== preFence.pre_sync_state.basis_id) {
                fenceOut = evaluate_fence_apply({
                  ...baseFenceInput,
                  observed_basis_id: observedBasisId,
                });
              }
            }

            const abortRecord = (): ProtocolRecord<TPhase, TBasis, TFacts> =>
              hydrateRecord(fenceOut.abort_state!, {
                recordBasis: fenceOut.drifted
                  ? observedBasis!
                  : existing!.basis,
                existingFacts: existing!.facts,
                ledgerResponses: existingLedgerResponses,
                preserveEmptyLedger: existing!.ledger !== undefined,
                preserveEmptyObls: existing!.openObls !== undefined,
              });

            switch (fenceOut.kind) {
              case "MissingEntity":
                return {
                  record: null,
                  result: {
                    kind: "error",
                    error: new ProtocolConflictError(
                      `Entity "${key}" disappeared while "${stepName}" was in flight`,
                      protocol.name,
                      stepName,
                      "entity_missing",
                    ),
                  },
                };
              case "ReplayAndCompensate":
                return {
                  record: existing!,
                  result: {
                    kind: "replay_and_compensate",
                    response: findSavedLedgerResponse(existing!, commitKey!),
                  },
                };
              case "ConflictIdempotencyMismatch":
                return {
                  record: abortRecord(),
                  result: {
                    kind: "error",
                    error: idempotencyMismatchError(
                      stepName,
                      key,
                      commitKey!,
                      fenceOut.matched_step,
                    ),
                  },
                };
              case "ConflictBasisChanged": {
                const liveState = fenceOut.working_state!;
                const expBid = fenceOut.did_speculative_projection
                  ? fenceOut.pre_sync_state!.basis_id
                  : captured.basisId;
                const expEpoch = fenceOut.did_speculative_projection
                  ? fenceOut.pre_sync_state!.basis_epoch
                  : captured.basisEpoch;
                return {
                  record: abortRecord(),
                  result: {
                    kind: "error",
                    error: new ProtocolConflictError(
                      `Basis of "${key}" changed concurrently during "${stepName}" (expected "${expBid}"@e${expEpoch}, live "${liveState.basis_id}"@e${liveState.basis_epoch})`,
                      protocol.name,
                      stepName,
                      "basis_changed",
                    ),
                  },
                };
              }
              case "ConflictInvalidPhase":
                return {
                  record: abortRecord(),
                  result: {
                    kind: "error",
                    error: new ProtocolConflictError(
                      `Transition "${stepName}" is not allowed while in phase "${
                        fenceOut.working_state!.phase
                      }" (allowed: ${allowedPhases.join(", ")})`,
                      protocol.name,
                      stepName,
                      "invalid_phase",
                    ),
                  },
                };
              case "MissingFact":
                return {
                  record: abortRecord(),
                  result: {
                    kind: "error",
                    error: missingFactError(
                      stepName,
                      fenceOut.working_state!.basis_id,
                      fenceOut.missing_fact!,
                      fenceOut.missing_fact_stale_basis,
                    ),
                  },
                };
              case "ReadyToApply": {
                const liveExisting = existing!;
                const preSyncRec = hydrateRecord(fenceOut.pre_sync_state!, {
                  recordBasis: projectedBasis ?? liveExisting.basis,
                  existingFacts: liveExisting.facts,
                  nextBasis: projectedBasis ?? liveExisting.basis,
                  renewedValues: projectedRenewedValues,
                  setValues: projectedSetValues,
                  ledgerResponses: existingLedgerResponses,
                  preserveEmptyLedger: liveExisting.ledger !== undefined,
                  preserveEmptyObls: liveExisting.openObls !== undefined,
                });
                const workingRec = fenceOut.drifted
                  ? hydrateRecord(fenceOut.working_state!, {
                    recordBasis: observedBasis!,
                    existingFacts: preSyncRec.facts,
                    ledgerResponses: existingLedgerResponses,
                    preserveEmptyLedger: liveExisting.ledger !== undefined,
                    preserveEmptyObls: liveExisting.openObls !== undefined,
                  })
                  : preSyncRec;

                const liveSnapshot = buildSnapshot(key, workingRec);
                if (transition.when) {
                  const refusal = transition.when({
                    snapshot: liveSnapshot,
                    input: parsedInput,
                    capability,
                  });
                  if (refusal !== null) {
                    return {
                      record: abortRecord(),
                      result: {
                        kind: "error",
                        error: new StepRefusedError(
                          `Transition "${stepName}" refused: ${refusal}`,
                          protocol.name,
                          stepName,
                          stepName,
                        ),
                      },
                    };
                  }
                }

                const reqFacts = [...requiredFacts];
                const proof = mint.mint({
                  protocol: protocol.name,
                  step: stepName,
                  key,
                  basis: workingRec.basis,
                  basisId: workingRec.basisId,
                  basisEpoch: epochOf(workingRec),
                  verifiedFacts: reqFacts,
                  verifiedFactSet: Object.fromEntries(
                    reqFacts.map((f) => [f, true as const]),
                  ),
                });

                let mutation: TransitionMutation<
                  TPhase,
                  TBasis,
                  TFacts,
                  unknown
                >;
                try {
                  mutation = await transition.apply!({
                    captured,
                    live: liveSnapshot,
                    input: parsedInput,
                    capability,
                    effectResult,
                    proof,
                  });
                } catch (applyErr) {
                  return {
                    record: abortRecord(),
                    result: { kind: "error", error: applyErr },
                  };
                }

                const parsedRes = transition.response.safeParse(
                  mutation.response,
                );
                if (!parsedRes.success) {
                  return {
                    record: abortRecord(),
                    result: {
                      kind: "error",
                      error: new InvalidResponseError(
                        `Invalid response from "${stepName}": ${parsedRes.error.message}`,
                        protocol.name,
                        stepName,
                        parsedRes.error.issues,
                      ),
                    },
                  };
                }

                const nextBasis = mutation.nextBasis ?? workingRec.basis;
                const nextBasisId = protocol.basisId(nextBasis);
                const plan = plan_renewal_candidates({
                  pre_sync_basis_id: fenceOut.pre_sync_state!.basis_id,
                  pre_sync_basis_epoch: fenceOut.pre_sync_state!.basis_epoch,
                  pre_sync_facts: fenceOut.pre_sync_state!.facts,
                  working_basis_id: fenceOut.working_state!.basis_id,
                  working_basis_epoch: fenceOut.working_state!.basis_epoch,
                  working_facts: fenceOut.working_state!.facts,
                  captured_basis_id: captured.basisId,
                  captured_basis_epoch: captured.basisEpoch,
                  has_next_basis: mutation.nextBasis !== undefined,
                  next_basis_id: nextBasisId,
                  allow_fact_renewal:
                    (mutation.allowFactRenewal ?? []) as readonly string[],
                });
                const renewalOriginRec = plan.origin === "PreSync"
                  ? preSyncRec
                  : workingRec;
                const commitRenewals = evaluateRenewals(
                  renewalOriginRec,
                  plan.eligible_facts,
                  nextBasis,
                  nextBasisId,
                );
                const parsedCommitSet = parseSetFacts(mutation.setFacts);

                const commitOut = evaluate_commit_apply({
                  pre_sync_state: fenceOut.pre_sync_state!,
                  working_state: fenceOut.working_state!,
                  captured_basis_id: captured.basisId,
                  captured_basis_epoch: captured.basisEpoch,
                  projected_basis_changed: fenceOut.projected_basis_changed,
                  drifted: fenceOut.drifted,
                  step_name: stepName,
                  commit_key: commitKey,
                  max_ledger_entries: maxLedgerEntries,
                  next_phase: mutation.nextPhase ?? null,
                  next_basis_id: mutation.nextBasis !== undefined
                    ? nextBasisId
                    : null,
                  renewed_facts: commitRenewals.renewedFacts,
                  revoke_specs: toRevokeSpecs(mutation.revokeFacts),
                  set_facts: parsedCommitSet.specs,
                  stamp_mode: (mutation.stampFactsWith ?? "captured") === "next"
                    ? "Next"
                    : "Captured",
                  consume_obls: mutation.consumeObls ?? [],
                  acquire_obls: mutation.acquireObls ?? [],
                });

                switch (commitOut.kind) {
                  case "ReplayAndCompensate":
                    return {
                      record: liveExisting,
                      result: {
                        kind: "replay_and_compensate",
                        response: findSavedLedgerResponse(
                          liveExisting,
                          commitKey!,
                        ),
                      },
                    };
                  case "ConflictIdempotencyMismatch":
                    return {
                      record: abortRecord(),
                      result: {
                        kind: "error",
                        error: idempotencyMismatchError(
                          stepName,
                          key,
                          commitKey!,
                          commitOut.matched_step,
                        ),
                      },
                    };
                  case "MissingObligation":
                    return {
                      record: abortRecord(),
                      result: {
                        kind: "error",
                        error: missingObligationError(
                          stepName,
                          key,
                          commitOut.missing_obl,
                        ),
                      },
                    };
                  case "Committed": {
                    const originFacts = commitOut.renewal_origin === "PreSync"
                      ? preSyncRec.facts
                      : workingRec.facts;
                    const committedRecord = hydrateRecord(
                      commitOut.committed_state,
                      {
                        recordBasis: nextBasis,
                        existingFacts: originFacts,
                        capturedBasis: captured.basis,
                        nextBasis,
                        renewedValues: commitRenewals.renewedValues,
                        setValues: parsedCommitSet.values,
                        ledgerResponses: ledgerResponseMap(
                          liveExisting,
                          commitKey,
                          parsedRes.data,
                        ),
                        preserveEmptyLedger: liveExisting.ledger !== undefined,
                        preserveEmptyObls: liveExisting.openObls !==
                            undefined ||
                          (mutation.consumeObls?.length ?? 0) > 0,
                      },
                    );

                    return {
                      record: committedRecord,
                      result: { kind: "committed", response: parsedRes.data },
                    };
                  }
                }
              }
            }
          },
        );
      } catch (storeErr) {
        try {
          await restoreInFlightPhaseOnAbort();
        } catch {
          // Best-effort phase restore if store itself is unavailable.
        }
        return await runCompensation(
          transition,
          stepName,
          { captured, input: parsedInput, capability, effectResult },
          storeErr,
        );
      }

      if (applyOutcome.kind === "replay_and_compensate") {
        await runReplayCompensation(
          transition,
          stepName,
          key,
          { captured, input: parsedInput, capability, effectResult },
        );
        return applyOutcome.response as TransitionOutput<
          TTransitions[typeof stepName]
        >;
      }
      if (applyOutcome.kind === "error") {
        return await runCompensation(
          transition,
          stepName,
          { captured, input: parsedInput, capability, effectResult },
          applyOutcome.error,
        );
      }
      return applyOutcome.response as TransitionOutput<
        TTransitions[typeof stepName]
      >;
    },

    executeSync(stepName, key, rawInput, ...tailArgs) {
      if (!store.transactSync) {
        throw new TypeError(
          `Protocol "${protocol.name}" store does not support synchronous executeSync (missing transactSync)`,
        );
      }
      const rawTransition = protocol.transitions[stepName];
      if (!rawTransition) {
        throw new UnknownStepError(protocol.name, stepName);
      }
      const transition = rawTransition as unknown as RuntimeTransition<
        TPhase,
        TBasis,
        TFacts
      >;
      if (transition.effect) {
        throw new TypeError(
          `Transition "${stepName}" of protocol "${protocol.name}" declares an effect and cannot be run via executeSync(); use await engine.execute()`,
        );
      }
      const parsedInputRes = transition.request.safeParse(rawInput);
      if (!parsedInputRes.success) {
        throw new InvalidRequestError(
          `Invalid input for "${stepName}": ${parsedInputRes.error.message}`,
          protocol.name,
          stepName,
          parsedInputRes.error.issues,
        );
      }
      const parsedInput = parsedInputRes.data;
      const { capability, commitKey } = parseExecArgs(transition, tailArgs);
      const mint = proofMints.get(stepName)!;
      const driftPolicy = transition.abortOnExternalBasisDrift
        ? "AbortOnDrift"
        : "AllowDrift";

      if (transition.kind === "create") {
        return store.transactSync(key, (existing) => {
          if (existing !== null) {
            const evalExisting = evaluate_create({
              existing: projectRecord(existing),
              step_name: stepName,
              commit_key: commitKey,
              max_ledger_entries: maxLedgerEntries,
              when_refusal: null,
              created_phase: "",
              created_basis_id: "",
              minted_basis_id: null,
              initial_facts: [],
              initial_open_obls: [],
            });
            if (evalExisting.kind === "ReplayLedger" && commitKey !== null) {
              return {
                record: existing,
                result: findSavedLedgerResponse(
                  existing,
                  commitKey,
                ) as TransitionOutput<TTransitions[typeof stepName]>,
              };
            }
            if (
              evalExisting.kind === "ConflictIdempotencyMismatch" &&
              commitKey !== null
            ) {
              throw idempotencyMismatchError(
                stepName,
                key,
                commitKey,
                evalExisting.matched_step,
              );
            }
            throw new ProtocolConflictError(
              `Entity "${key}" already exists in protocol "${protocol.name}"`,
              protocol.name,
              stepName,
              "entity_exists",
            );
          }
          if (transition.when) {
            const refusal = transition.when({
              key,
              input: parsedInput,
              capability,
            });
            if (refusal !== null) {
              throw new StepRefusedError(
                `Transition "${stepName}" refused: ${refusal}`,
                protocol.name,
                stepName,
                stepName,
              );
            }
          }
          let mintedBasisId: string | null = null;
          const created = transition.create!({
            key,
            input: parsedInput,
            capability,
            effectResult: undefined,
            mintProof: (basis: TBasis) => {
              const bId = protocol.basisId(basis);
              mintedBasisId = bId;
              return mint.mint({
                protocol: protocol.name,
                step: stepName,
                key,
                basis,
                basisId: bId,
                basisEpoch: INITIAL_EPOCH,
                verifiedFacts: [],
                verifiedFactSet: {},
              });
            },
          });
          if (isPromiseLike(created)) {
            throw new TypeError(
              `Transition "${stepName}" of protocol "${protocol.name}" returned a Promise from create() during executeSync()`,
            );
          }
          const createdBasisId = protocol.basisId(created.basis);
          const parsedInitial = parseSetFacts(created.facts);
          const evalOut = evaluate_create({
            existing: null,
            step_name: stepName,
            commit_key: commitKey,
            max_ledger_entries: maxLedgerEntries,
            when_refusal: null,
            created_phase: created.phase,
            created_basis_id: createdBasisId,
            minted_basis_id: mintedBasisId,
            initial_facts: parsedInitial.specs,
            initial_open_obls: created.initialOpenObls ?? [],
          });
          if (evalOut.kind === "ConflictMintedBasisMismatch") {
            throw new ProtocolConflictError(
              `Proof minted during "${stepName}" for basis "${mintedBasisId}" does not match created basis "${createdBasisId}"`,
              protocol.name,
              stepName,
              "basis_changed",
            );
          }
          const parsedRes = transition.response.safeParse(created.response);
          if (!parsedRes.success) {
            throw new InvalidResponseError(
              `Invalid response from "${stepName}": ${parsedRes.error.message}`,
              protocol.name,
              stepName,
              parsedRes.error.issues,
            );
          }
          const newRecord = hydrateRecord(evalOut.next_state!, {
            recordBasis: created.basis,
            existingFacts: {} as StoredFacts<TFacts, TBasis>,
            nextBasis: created.basis,
            setValues: parsedInitial.values,
            ledgerResponses: ledgerResponseMap(null, commitKey, parsedRes.data),
          });
          return {
            record: newRecord,
            result: parsedRes.data as TransitionOutput<
              TTransitions[typeof stepName]
            >,
          };
        });
      }

      const allowedPhases = transition.allowedPhases ?? [];
      const requiredFacts = transition.requires ?? [];
      const syncObserver = store.observeLiveBasisSync ?? store.observeLiveBasis;

      type SyncOutcome =
        | {
          readonly ok: true;
          readonly data: TransitionOutput<TTransitions[typeof stepName]>;
        }
        | { readonly ok: false; readonly error: unknown };

      const outcome = store.transactSync<SyncOutcome>(key, (existing) => {
        if (existing === null) {
          throw new StepNotAvailableError(
            `Cannot execute "${stepName}": entity "${key}" has not been created`,
            protocol.name,
            stepName,
            "create",
          );
        }
        // Check idempotency ledger BEFORE calling `syncObserver` so retries of
        // terminal commits replay cleanly even if external state is gone.
        if (commitKey !== null) {
          const preLk = lookup_ledger({
            ledger: projectLedger(existing),
            commit_key: commitKey,
            step_name: stepName,
          });
          if (preLk.status === "Replay") {
            return {
              record: existing,
              result: {
                ok: true,
                data: findSavedLedgerResponse(
                  existing,
                  commitKey,
                ) as TransitionOutput<TTransitions[typeof stepName]>,
              },
            };
          }
          if (preLk.status === "OpMismatch") {
            return {
              record: existing,
              result: {
                ok: false,
                error: idempotencyMismatchError(
                  stepName,
                  key,
                  commitKey,
                  preLk.matched_step,
                ),
              },
            };
          }
        }
        let observedBasis: TBasis | undefined;
        let observedBasisId: string | null = null;
        if (syncObserver) {
          const observed = syncObserver(key, existing);
          if (isPromiseLike(observed)) {
            throw new TypeError(
              `Protocol "${protocol.name}" observeLiveBasis returned a Promise during synchronous executeSync("${stepName}")`,
            );
          }
          observedBasis = observed;
          observedBasisId = protocol.basisId(observed);
        }

        const capOut = evaluate_capture({
          existing: projectRecord(existing),
          step_name: stepName,
          commit_key: commitKey,
          observed_basis_id: observedBasisId,
          drift_policy: driftPolicy,
          allowed_phases: allowedPhases,
          required_facts: requiredFacts,
          in_flight_phase: null,
        });

        switch (capOut.kind) {
          case "MissingEntity":
            throw new StepNotAvailableError(
              `Cannot execute "${stepName}": entity "${key}" has not been created`,
              protocol.name,
              stepName,
              "create",
            );
          case "ReplayLedger":
            return {
              record: existing,
              result: {
                ok: true,
                data: findSavedLedgerResponse(
                  existing,
                  commitKey!,
                ) as TransitionOutput<TTransitions[typeof stepName]>,
              },
            };
          case "ConflictIdempotencyMismatch":
            return {
              record: existing,
              result: {
                ok: false,
                error: idempotencyMismatchError(
                  stepName,
                  key,
                  commitKey!,
                  capOut.matched_step,
                ),
              },
            };
          case "ConflictBasisChanged": {
            const driftedRec = hydrateRecord(capOut.persisted_state!, {
              recordBasis: capOut.drifted ? observedBasis! : existing.basis,
              existingFacts: existing.facts,
              ledgerResponses: ledgerResponseMap(existing),
              preserveEmptyLedger: existing.ledger !== undefined,
              preserveEmptyObls: existing.openObls !== undefined,
            });
            return {
              record: driftedRec,
              result: {
                ok: false,
                error: new ProtocolConflictError(
                  `Basis of "${key}" drifted out-of-band before "${stepName}" (now "${driftedRec.basisId}")`,
                  protocol.name,
                  stepName,
                  "basis_changed",
                ),
              },
            };
          }
          case "ConflictInvalidPhase": {
            const rec = capOut.drifted
              ? hydrateRecord(capOut.persisted_state!, {
                recordBasis: observedBasis!,
                existingFacts: existing.facts,
                ledgerResponses: ledgerResponseMap(existing),
                preserveEmptyLedger: existing.ledger !== undefined,
                preserveEmptyObls: existing.openObls !== undefined,
              })
              : existing;
            return {
              record: rec,
              result: {
                ok: false,
                error: new ProtocolConflictError(
                  `Transition "${stepName}" is not allowed while in phase "${rec.phase}" (allowed: ${
                    allowedPhases.join(", ")
                  })`,
                  protocol.name,
                  stepName,
                  "invalid_phase",
                ),
              },
            };
          }
          case "MissingFact": {
            const rec = capOut.drifted
              ? hydrateRecord(capOut.persisted_state!, {
                recordBasis: observedBasis!,
                existingFacts: existing.facts,
                ledgerResponses: ledgerResponseMap(existing),
                preserveEmptyLedger: existing.ledger !== undefined,
                preserveEmptyObls: existing.openObls !== undefined,
              })
              : existing;
            return {
              record: rec,
              result: {
                ok: false,
                error: missingFactError(
                  stepName,
                  rec.basisId,
                  capOut.missing_fact!,
                  capOut.missing_fact_stale_basis,
                ),
              },
            };
          }
          case "Proceed": {
            const syncedState = capOut.captured_state!;
            const syncedRec = capOut.drifted
              ? hydrateRecord(syncedState, {
                recordBasis: observedBasis!,
                existingFacts: existing.facts,
                ledgerResponses: ledgerResponseMap(existing),
                preserveEmptyLedger: existing.ledger !== undefined,
                preserveEmptyObls: existing.openObls !== undefined,
              })
              : existing;

            const snap = buildSnapshot(key, syncedRec);
            if (transition.when) {
              const refusal = transition.when({
                snapshot: snap,
                input: parsedInput,
                capability,
              });
              if (refusal !== null) {
                return {
                  record: capOut.drifted ? syncedRec : existing,
                  result: {
                    ok: false,
                    error: new StepRefusedError(
                      `Transition "${stepName}" refused: ${refusal}`,
                      protocol.name,
                      stepName,
                      stepName,
                    ),
                  },
                };
              }
            }

            const reqFacts = [...requiredFacts];
            const proof = mint.mint({
              protocol: protocol.name,
              step: stepName,
              key,
              basis: syncedRec.basis,
              basisId: syncedRec.basisId,
              basisEpoch: epochOf(syncedRec),
              verifiedFacts: reqFacts,
              verifiedFactSet: Object.fromEntries(
                reqFacts.map((f) => [f, true as const]),
              ),
            });

            // Throws propagate directly out of `transactSync` so SQLite triggers ROLLBACK.
            const mutation = transition.apply!({
              captured: snap,
              live: snap,
              input: parsedInput,
              capability,
              effectResult: undefined,
              proof,
            });
            if (isPromiseLike(mutation)) {
              throw new TypeError(
                `Transition "${stepName}" of protocol "${protocol.name}" returned a Promise from apply() during executeSync()`,
              );
            }

            const parsedRes = transition.response.safeParse(mutation.response);
            if (!parsedRes.success) {
              throw new InvalidResponseError(
                `Invalid response from "${stepName}": ${parsedRes.error.message}`,
                protocol.name,
                stepName,
                parsedRes.error.issues,
              );
            }

            const nextBasis = mutation.nextBasis ?? syncedRec.basis;
            const nextBasisId = protocol.basisId(nextBasis);
            const plan = plan_renewal_candidates({
              pre_sync_basis_id: syncedState.basis_id,
              pre_sync_basis_epoch: syncedState.basis_epoch,
              pre_sync_facts: syncedState.facts,
              working_basis_id: syncedState.basis_id,
              working_basis_epoch: syncedState.basis_epoch,
              working_facts: syncedState.facts,
              captured_basis_id: snap.basisId,
              captured_basis_epoch: snap.basisEpoch,
              has_next_basis: mutation.nextBasis !== undefined,
              next_basis_id: nextBasisId,
              allow_fact_renewal:
                (mutation.allowFactRenewal ?? []) as readonly string[],
            });
            const syncRenewals = evaluateRenewals(
              syncedRec,
              plan.eligible_facts,
              nextBasis,
              nextBasisId,
            );
            const parsedSyncSet = parseSetFacts(mutation.setFacts);

            const commitOut = evaluate_commit_apply({
              pre_sync_state: syncedState,
              working_state: syncedState,
              captured_basis_id: snap.basisId,
              captured_basis_epoch: snap.basisEpoch,
              projected_basis_changed: false,
              drifted: capOut.drifted,
              step_name: stepName,
              commit_key: commitKey,
              max_ledger_entries: maxLedgerEntries,
              next_phase: mutation.nextPhase ?? null,
              next_basis_id: mutation.nextBasis !== undefined
                ? nextBasisId
                : null,
              renewed_facts: syncRenewals.renewedFacts,
              revoke_specs: toRevokeSpecs(mutation.revokeFacts),
              set_facts: parsedSyncSet.specs,
              stamp_mode: (mutation.stampFactsWith ?? "captured") === "next"
                ? "Next"
                : "Captured",
              consume_obls: mutation.consumeObls ?? [],
              acquire_obls: mutation.acquireObls ?? [],
            });

            switch (commitOut.kind) {
              case "ReplayAndCompensate":
                return {
                  record: existing,
                  result: {
                    ok: true,
                    data: findSavedLedgerResponse(
                      existing,
                      commitKey!,
                    ) as TransitionOutput<TTransitions[typeof stepName]>,
                  },
                };
              case "ConflictIdempotencyMismatch":
                throw idempotencyMismatchError(
                  stepName,
                  key,
                  commitKey!,
                  commitOut.matched_step,
                );
              case "MissingObligation":
                // Throw inside `transactSync` so SQLite rolls back atomically.
                throw missingObligationError(
                  stepName,
                  key,
                  commitOut.missing_obl,
                );
              case "Committed": {
                const committedRecord = hydrateRecord(
                  commitOut.committed_state,
                  {
                    recordBasis: nextBasis,
                    existingFacts: syncedRec.facts,
                    capturedBasis: snap.basis,
                    nextBasis,
                    renewedValues: syncRenewals.renewedValues,
                    setValues: parsedSyncSet.values,
                    ledgerResponses: ledgerResponseMap(
                      existing,
                      commitKey,
                      parsedRes.data,
                    ),
                    preserveEmptyLedger: existing.ledger !== undefined,
                    preserveEmptyObls: existing.openObls !== undefined ||
                      (mutation.consumeObls?.length ?? 0) > 0,
                  },
                );

                return {
                  record: committedRecord,
                  result: {
                    ok: true,
                    data: parsedRes.data as TransitionOutput<
                      TTransitions[typeof stepName]
                    >,
                  },
                };
              }
            }
          }
        }
      });

      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.data;
    },
  };
}

/**
 * Create a server protocol engine backed by a synchronous `SyncServerProtocolStore`
 * (for example `node:sqlite` `BEGIN IMMEDIATE`), supporting both `executeSync`
 * and `execute`.
 */
export function createSyncServerProtocolEngine<
  TProtocolName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TTransitions extends Record<
    string,
    { readonly kind: "create" | "transition" }
  >,
>(
  protocol: ServerProtocolDef<
    TProtocolName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TTransitions
  >,
  syncStore: SyncServerProtocolStore<TKey, TPhase, TBasis, TFacts>,
  options: ServerProtocolEngineOptions = {},
): ServerProtocolEngine<
  TProtocolName,
  TKey,
  TPhase,
  TBasis,
  TFacts,
  TTransitions
> {
  const adapted: ServerProtocolStore<TKey, TPhase, TBasis, TFacts> = {
    transactSync: (key, fn) => syncStore.transactSync(key, fn),
    observeLiveBasisSync: syncStore.observeLiveBasisSync,
    observeLiveBasis: syncStore.observeLiveBasisSync,
    transact(key, fn) {
      return Promise.resolve(
        syncStore.transactSync(key, (current) => {
          const out = fn(current);
          if (
            (typeof out === "object" || typeof out === "function") &&
            out !== null &&
            typeof (out as { then?: unknown }).then === "function"
          ) {
            throw new TypeError(
              `SyncServerProtocolStore cannot await an asynchronous transact() callback in protocol "${protocol.name}"`,
            );
          }
          return out as {
            readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
            readonly result: never;
          };
        }),
      );
    },
  };
  return createServerProtocolEngine(protocol, adapted, options);
}
