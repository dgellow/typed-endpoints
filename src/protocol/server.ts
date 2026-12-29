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

/** Thrown when a transition is not allowed in the entity's current phase, or when a concurrent basis/CAS conflict occurs. */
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
      | "cas_conflict",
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
  TCapability = undefined,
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
      readonly capability: NoInfer<TCapability>;
    }) => string | null)
    | undefined;
  readonly effect?:
    | ((args: {
      readonly key: TKey;
      readonly input: z.output<NoInfer<TRequestSchema>>;
      readonly capability: NoInfer<TCapability>;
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
      readonly capability: NoInfer<TCapability>;
      readonly effectResult: Awaited<NoInfer<TEffect>>;
      readonly error: unknown;
    }) => void | Promise<void>)
    | undefined;
  readonly create: (args: {
    readonly key: TKey;
    readonly input: z.output<NoInfer<TRequestSchema>>;
    readonly capability: NoInfer<TCapability>;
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
      readonly response: TResponse;
    }
    | Promise<{
      readonly phase: TPhase;
      readonly basis: TBasis;
      readonly facts?: Partial<TFacts> | undefined;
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
  TCapability = undefined,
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
  TCapability = undefined,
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
      readonly capability: NoInfer<TCapability>;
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
      readonly capability: NoInfer<TCapability>;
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
      readonly capability: NoInfer<TCapability>;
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
    readonly capability: NoInfer<TCapability>;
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
  TCapability = undefined,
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
    TCapability = undefined,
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
    TCapability = undefined,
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
  : undefined;

type TransitionRequired<T> = T extends {
  readonly requires?: readonly (infer Req extends string)[] | undefined;
} ? Req
  : never;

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
        readonly response: unknown;
      }
      | Promise<{
        readonly phase: TPhase;
        readonly basis: TBasis;
        readonly facts?: Partial<TFacts> | undefined;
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
    ...capability: [TransitionCapability<TTransitions[K]>] extends [undefined]
      ? [capability?: undefined]
      : undefined extends TransitionCapability<TTransitions[K]>
        ? [capability?: TransitionCapability<TTransitions[K]>]
      : [capability: TransitionCapability<TTransitions[K]>]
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
    ...capability: [TransitionCapability<TTransitions[K]>] extends [undefined]
      ? [capability?: undefined]
      : undefined extends TransitionCapability<TTransitions[K]>
        ? [capability?: TransitionCapability<TTransitions[K]>]
      : [capability: TransitionCapability<TTransitions[K]>]
  ): TransitionOutput<TTransitions[K]>;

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
  options: { readonly now?: (() => string) | undefined } = {},
): ServerProtocolEngine<
  TProtocolName,
  TKey,
  TPhase,
  TBasis,
  TFacts,
  TTransitions
> {
  const now = options.now ?? (() => new Date().toISOString());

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

  const activeFactsOf = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): Partial<TFacts> => {
    const out: Partial<TFacts> = {};
    const recordEpoch = epochOf(record);
    for (const [factName, spec] of factEntries) {
      const stamped = record.facts[factName];
      if (!stamped) continue;
      const bound = spec.boundToBasis ?? true;
      const matchesBasis = stamped.basisId === record.basisId &&
        (stamped.basisEpoch === undefined ||
          stamped.basisEpoch === recordEpoch);
      if (!bound || matchesBasis) {
        out[factName] = stamped.value as TFacts[typeof factName];
      }
    }
    return out;
  };

  const applyBasisAdvanceToFacts = (
    prevRecord: ProtocolRecord<TPhase, TBasis, TFacts>,
    nextBasis: TBasis,
    allowRenewal: ReadonlySet<keyof TFacts>,
  ): {
    readonly basisId: string;
    readonly basisEpoch: number;
    readonly facts: StoredFacts<TFacts, TBasis>;
  } => {
    const prevEpoch = epochOf(prevRecord);
    const nextBasisId = protocol.basisId(nextBasis);
    if (nextBasisId === prevRecord.basisId) {
      return {
        basisId: prevRecord.basisId,
        basisEpoch: prevEpoch,
        facts: prevRecord.facts,
      };
    }

    const nextBasisEpoch = prevEpoch + 1;
    const updated: Record<string, StampedFact<unknown, TBasis> | undefined> =
      {};
    const ts = now();
    for (const [factName, spec] of factEntries) {
      const existing = prevRecord.facts[factName];
      if (!existing) continue;
      const bound = spec.boundToBasis ?? true;
      if (!bound) {
        updated[factName] = existing;
        continue;
      }
      const existingActive = existing.basisId === prevRecord.basisId &&
        (existing.basisEpoch === undefined ||
          existing.basisEpoch === prevEpoch);
      if (
        allowRenewal.has(factName) &&
        spec.renewOnBasisChange &&
        existingActive
      ) {
        const renewed = spec.renewOnBasisChange(existing, nextBasis);
        if (renewed !== undefined) {
          const parsed = spec.schema.parse(renewed);
          updated[factName] = {
            value: parsed,
            basis: nextBasis,
            basisId: nextBasisId,
            basisEpoch: nextBasisEpoch,
            establishedAt: ts,
          };
        }
      }
      // Non-renewed bound facts are pruned rather than retained, preventing
      // ABA stale-fact resurrection when basisId later returns to an earlier value.
    }
    return {
      basisId: nextBasisId,
      basisEpoch: nextBasisEpoch,
      facts: updated as StoredFacts<TFacts, TBasis>,
    };
  };

  /**
   * Apply `revokeFacts`: if any bound fact is revoked while staying on the same
   * `basisId` (even when not yet present in `record.facts`), strictly advance
   * `basisEpoch` and migrate surviving active bound facts to the new epoch so
   * in-flight `stampFactsWith: "captured"` workers from before revocation cannot
   * stamp or resurrect the revoked fact (1-to-1 match with `BasisEngineFixed.revokeFact`).
   */
  const applyFactRevocations = (
    facts: StoredFacts<TFacts, TBasis>,
    basisId: string,
    basisEpoch: number,
    basisAlreadyAdvanced: boolean,
    revokeFacts: readonly (keyof TFacts)[] | undefined,
  ): {
    readonly basisEpoch: number;
    readonly facts: StoredFacts<TFacts, TBasis>;
  } => {
    if (!revokeFacts || revokeFacts.length === 0) {
      return { basisEpoch, facts };
    }
    const copy: Record<string, StampedFact<unknown, TBasis> | undefined> = {
      ...(facts as Record<string, StampedFact<unknown, TBasis> | undefined>),
    };
    let revokedBound = false;
    for (const fk of revokeFacts) {
      const keyName = fk as string;
      const spec = protocol.facts[keyName as keyof TFacts & string];
      if (spec && (spec.boundToBasis ?? true)) {
        revokedBound = true;
      }
      if (copy[keyName] !== undefined) {
        delete copy[keyName];
      }
    }
    if (!revokedBound || basisAlreadyAdvanced) {
      return { basisEpoch, facts: copy as StoredFacts<TFacts, TBasis> };
    }
    const nextEpoch = basisEpoch + 1;
    for (const [factName, spec] of factEntries) {
      const existing = copy[factName];
      if (!existing) continue;
      if (!(spec.boundToBasis ?? true)) continue;
      const wasActive = existing.basisId === basisId &&
        (existing.basisEpoch === undefined ||
          existing.basisEpoch === basisEpoch);
      if (wasActive) {
        copy[factName] = {
          ...existing,
          basisEpoch: nextEpoch,
        };
      }
    }
    return {
      basisEpoch: nextEpoch,
      facts: copy as StoredFacts<TFacts, TBasis>,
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

  const synchronizeLiveBasis = async (
    key: TKey,
    current: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): Promise<{
    record: ProtocolRecord<TPhase, TBasis, TFacts>;
    drifted: boolean;
  }> => {
    const observer = store.observeLiveBasis ?? store.observeLiveBasisSync;
    if (!observer) {
      return { record: current, drifted: false };
    }
    const observed = await observer(key, current);
    const observedId = protocol.basisId(observed);
    if (observedId === current.basisId) {
      return { record: current, drifted: false };
    }
    const advanced = applyBasisAdvanceToFacts(current, observed, new Set());
    return {
      drifted: true,
      record: {
        ...current,
        revision: current.revision + 1,
        basis: observed,
        basisId: advanced.basisId,
        basisEpoch: advanced.basisEpoch,
        facts: advanced.facts,
      },
    };
  };

  const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function";

  const synchronizeLiveBasisSync = (
    key: TKey,
    current: ProtocolRecord<TPhase, TBasis, TFacts>,
    stepName: string,
  ): {
    record: ProtocolRecord<TPhase, TBasis, TFacts>;
    drifted: boolean;
  } => {
    const observer = store.observeLiveBasisSync ?? store.observeLiveBasis;
    if (!observer) {
      return { record: current, drifted: false };
    }
    const observed = observer(key, current);
    if (isPromiseLike(observed)) {
      throw new TypeError(
        `Protocol "${protocol.name}" observeLiveBasis returned a Promise during synchronous executeSync("${stepName}")`,
      );
    }
    const observedId = protocol.basisId(observed);
    if (observedId === current.basisId) {
      return { record: current, drifted: false };
    }
    const advanced = applyBasisAdvanceToFacts(current, observed, new Set());
    return {
      drifted: true,
      record: {
        ...current,
        revision: current.revision + 1,
        basis: observed,
        basisId: advanced.basisId,
        basisEpoch: advanced.basisEpoch,
        facts: advanced.facts,
      },
    };
  };

  const checkStepPreconditions = (
    stepName: string,
    key: TKey,
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
    transition: RuntimeTransition<TPhase, TBasis, TFacts>,
    parsedInput: unknown,
    capability: unknown,
  ): CapturedSnapshot<TKey, TPhase, TBasis, TFacts, never> => {
    const allowedPhases = transition.allowedPhases ?? [];
    if (!allowedPhases.includes(record.phase)) {
      throw new ProtocolConflictError(
        `Transition "${stepName}" is not allowed while in phase "${record.phase}" (allowed: ${
          allowedPhases.join(", ")
        })`,
        protocol.name,
        stepName,
        "invalid_phase",
      );
    }
    const active = activeFactsOf(record) as Record<string, unknown>;
    const rawFacts = record.facts as Record<
      string,
      StampedFact<unknown, TBasis> | undefined
    >;
    for (const reqFact of transition.requires ?? []) {
      if (!(reqFact in active) || active[reqFact] === undefined) {
        const hadEarlierStamp = rawFacts[reqFact] !== undefined;
        throw new StepNotAvailableError(
          hadEarlierStamp
            ? `Fact "${reqFact}" required by "${stepName}" is stale for current basis "${record.basisId}" (was stamped on "${
              rawFacts[reqFact]!.basisId
            }")`
            : `Fact "${reqFact}" required by "${stepName}" has not been established`,
          protocol.name,
          stepName,
          reqFact,
        );
      }
    }
    const snapshot: CapturedSnapshot<TKey, TPhase, TBasis, TFacts, never> = {
      key,
      revision: record.revision,
      phase: record.phase,
      basis: record.basis,
      basisId: record.basisId,
      basisEpoch: epochOf(record),
      activeFacts: active as ActiveFactsView<TFacts, never>,
      storedFacts: record.facts,
    };
    if (transition.when) {
      const refusal = transition.when({
        snapshot,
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
    return snapshot;
  };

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

    async execute(stepName, key, rawInput, ...capArgs) {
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
      const capability = capArgs[0];
      const mint = proofMints.get(stepName)!;

      // -----------------------------------------------------------------------
      // Case 1: Initial creation transition
      // -----------------------------------------------------------------------
      if (transition.kind === "create") {
        await store.transact(key, (existing) => {
          if (existing !== null) {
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
          return { record: existing, result: undefined };
        });

        const effectResult = transition.effect
          ? await transition.effect({ key, input: parsedInput, capability })
          : undefined;

        let rawResponse: unknown;
        try {
          rawResponse = await store.transact(key, async (existing) => {
            if (existing !== null) {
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
                  basisEpoch: 1,
                  verifiedFacts: [],
                  verifiedFactSet: {},
                });
              },
            });
            const createdBasisId = protocol.basisId(created.basis);
            if (mintedBasisId !== null && mintedBasisId !== createdBasisId) {
              throw new ProtocolConflictError(
                `Proof minted during "${stepName}" for basis "${mintedBasisId}" does not match created basis "${createdBasisId}"`,
                protocol.name,
                stepName,
                "basis_changed",
              );
            }
            const ts = now();
            const initialFacts: Record<
              string,
              StampedFact<unknown, TBasis> | undefined
            > = {};
            for (
              const [fk, fv] of Object.entries(created.facts ?? {}) as [
                keyof TFacts & string,
                unknown,
              ][]
            ) {
              if (fv === undefined) continue;
              const spec = protocol.facts[fk];
              if (!spec) continue;
              initialFacts[fk] = {
                value: spec.schema.parse(fv),
                basis: created.basis,
                basisId: createdBasisId,
                basisEpoch: 1,
                establishedAt: ts,
              };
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
            const newRecord: ProtocolRecord<TPhase, TBasis, TFacts> = {
              revision: 1,
              phase: created.phase,
              basis: created.basis,
              basisId: createdBasisId,
              basisEpoch: 1,
              facts: initialFacts as StoredFacts<TFacts, TBasis>,
            };
            return { record: newRecord, result: parsedRes.data };
          });
        } catch (createErr) {
          return await runCompensation(
            transition,
            stepName,
            { key, input: parsedInput, capability, effectResult },
            createErr,
          );
        }

        return rawResponse as TransitionOutput<TTransitions[typeof stepName]>;
      }

      // -----------------------------------------------------------------------
      // Case 2: Existing-record 3-stage transition (`capture -> effect -> apply`)
      // -----------------------------------------------------------------------
      let preInFlightPhase: TPhase | null = null;
      let inFlightRevision: number | null = null;
      type CaptureOutcome =
        | {
          readonly ok: true;
          readonly captured: CapturedSnapshot<
            TKey,
            TPhase,
            TBasis,
            TFacts,
            never
          >;
        }
        | { readonly ok: false; readonly error: unknown };

      const captureOutcome = await store.transact<CaptureOutcome>(
        key,
        async (existing) => {
          if (existing === null) {
            return {
              record: null,
              result: {
                ok: false,
                error: new StepNotAvailableError(
                  `Cannot execute "${stepName}": entity "${key}" has not been created`,
                  protocol.name,
                  stepName,
                  "create",
                ),
              },
            };
          }
          const { record: synced, drifted } = await synchronizeLiveBasis(
            key,
            existing,
          );
          if (drifted && transition.abortOnExternalBasisDrift) {
            return {
              record: synced,
              result: {
                ok: false,
                error: new ProtocolConflictError(
                  `Basis of "${key}" drifted out-of-band before "${stepName}" (now "${synced.basisId}")`,
                  protocol.name,
                  stepName,
                  "basis_changed",
                ),
              },
            };
          }
          try {
            const snap = checkStepPreconditions(
              stepName,
              key,
              synced,
              transition,
              parsedInput,
              capability,
            );
            const enteredInFlight = transition.inFlightPhase !== undefined &&
              transition.inFlightPhase !== synced.phase;
            const nextRecord = enteredInFlight
              ? {
                ...synced,
                revision: synced.revision + 1,
                phase: transition.inFlightPhase!,
              }
              : synced;
            if (enteredInFlight) {
              preInFlightPhase = synced.phase;
              inFlightRevision = nextRecord.revision;
            }
            return {
              record: nextRecord,
              result: { ok: true, captured: snap },
            };
          } catch (precondErr) {
            return {
              record: drifted ? synced : existing,
              result: { ok: false, error: precondErr },
            };
          }
        },
      );

      if (!captureOutcome.ok) {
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
          if (
            !cur ||
            cur.phase !== transition.inFlightPhase ||
            cur.revision !== inFlightRevision
          ) {
            return { record: cur, result: undefined };
          }
          const { record: synced } = await synchronizeLiveBasis(key, cur);
          return {
            record: {
              ...synced,
              revision: synced.revision + 1,
              phase: preInFlightPhase!,
            },
            result: undefined,
          };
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
        | { readonly ok: true; readonly response: unknown }
        | { readonly ok: false; readonly error: unknown };

      let applyOutcome: ApplyOutcome;
      try {
        applyOutcome = await store.transact<ApplyOutcome>(
          key,
          async (existing) => {
            if (existing === null) {
              return {
                record: null,
                result: {
                  ok: false,
                  error: new ProtocolConflictError(
                    `Entity "${key}" disappeared while "${stepName}" was in flight`,
                    protocol.name,
                    stepName,
                    "entity_missing",
                  ),
                },
              };
            }

            // Rollback record preserves pre-projection store state (restoring `inFlightPhase`
            // ONLY when this worker still owns the exact `inFlightRevision` lock) so a
            // Stage 3 abort NEVER persists speculative `rebasedBasisFromEffect` mutations
            // or clobbers a newer worker's `inFlightPhase`.
            const rollbackBase: ProtocolRecord<TPhase, TBasis, TFacts> =
              transition.inFlightPhase &&
                preInFlightPhase !== null &&
                inFlightRevision !== null &&
                existing.phase === transition.inFlightPhase &&
                existing.revision === inFlightRevision
                ? {
                  ...existing,
                  revision: existing.revision + 1,
                  phase: preInFlightPhase,
                }
                : existing;

            const storeEpoch = epochOf(rollbackBase);
            const storeBasisDrifted =
              rollbackBase.basisId !== captured.basisId ||
              storeEpoch !== captured.basisEpoch;

            // Check store-level concurrent drift BEFORE running `rebasedBasisFromEffect`
            // so a concurrent store mutation cannot be masked by speculative rebasing.
            if (transition.abortOnExternalBasisDrift && storeBasisDrifted) {
              return {
                record: rollbackBase,
                result: {
                  ok: false,
                  error: new ProtocolConflictError(
                    `Basis of "${key}" changed concurrently during "${stepName}" (expected "${captured.basisId}"@e${captured.basisEpoch}, live "${rollbackBase.basisId}"@e${storeEpoch})`,
                    protocol.name,
                    stepName,
                    "basis_changed",
                  ),
                },
              };
            }

            let working: ProtocolRecord<TPhase, TBasis, TFacts> = rollbackBase;
            let didSpeculativeProjection = false;
            let expectedPostEffectBasisId = captured.basisId;
            let expectedPostEffectBasisEpoch = captured.basisEpoch;
            if (transition.rebasedBasisFromEffect) {
              const projected = transition.rebasedBasisFromEffect({
                captured,
                effectResult,
              });
              if (projected) {
                didSpeculativeProjection = true;
                const advancedProjected = applyBasisAdvanceToFacts(
                  working,
                  projected.basis,
                  new Set(projected.allowFactRenewal ?? []),
                );
                expectedPostEffectBasisId = advancedProjected.basisId;
                expectedPostEffectBasisEpoch = advancedProjected.basisEpoch;
                let projectedFacts = advancedProjected.facts;
                if (projected.setFacts) {
                  const ts = now();
                  const copy: Record<
                    string,
                    StampedFact<unknown, TBasis> | undefined
                  > = {
                    ...(projectedFacts as Record<
                      string,
                      StampedFact<unknown, TBasis> | undefined
                    >),
                  };
                  for (
                    const [fk, fv] of Object.entries(projected.setFacts) as [
                      keyof TFacts & string,
                      unknown,
                    ][]
                  ) {
                    if (fv === undefined) continue;
                    const spec = protocol.facts[fk];
                    if (!spec) continue;
                    copy[fk] = {
                      value: spec.schema.parse(fv),
                      basis: projected.basis,
                      basisId: advancedProjected.basisId,
                      basisEpoch: advancedProjected.basisEpoch,
                      establishedAt: ts,
                    };
                  }
                  projectedFacts = copy as StoredFacts<TFacts, TBasis>;
                }
                working = {
                  ...working,
                  revision: working.revision + 1,
                  basis: projected.basis,
                  basisId: advancedProjected.basisId,
                  basisEpoch: advancedProjected.basisEpoch,
                  facts: projectedFacts,
                };
              }
            }

            const preSyncWorking = working;
            const { record: synced, drifted } = await synchronizeLiveBasis(
              key,
              working,
            );
            working = synced;
            const liveEpoch = epochOf(working);

            // On abort, persist any real out-of-band drift observed on the live world
            // without leaking speculative `rebasedBasisFromEffect` facts/basis.
            const abortRecord = (): ProtocolRecord<TPhase, TBasis, TFacts> => {
              if (!didSpeculativeProjection) return working;
              if (!drifted) return rollbackBase;
              const liveAdv = applyBasisAdvanceToFacts(
                rollbackBase,
                working.basis,
                new Set(),
              );
              return {
                ...rollbackBase,
                revision: rollbackBase.revision + 1,
                basis: working.basis,
                basisId: liveAdv.basisId,
                basisEpoch: liveAdv.basisEpoch,
                facts: liveAdv.facts,
              };
            };

            if (
              transition.abortOnExternalBasisDrift &&
              (drifted ||
                working.basisId !== expectedPostEffectBasisId ||
                liveEpoch !== expectedPostEffectBasisEpoch)
            ) {
              return {
                record: abortRecord(),
                result: {
                  ok: false,
                  error: new ProtocolConflictError(
                    `Basis of "${key}" changed concurrently during "${stepName}" (expected "${expectedPostEffectBasisId}"@e${expectedPostEffectBasisEpoch}, live "${working.basisId}"@e${liveEpoch})`,
                    protocol.name,
                    stepName,
                    "basis_changed",
                  ),
                },
              };
            }

            let liveSnapshot: CapturedSnapshot<
              TKey,
              TPhase,
              TBasis,
              TFacts,
              never
            >;
            try {
              liveSnapshot = checkStepPreconditions(
                stepName,
                key,
                working,
                transition,
                parsedInput,
                capability,
              );
            } catch (fenceErr) {
              return {
                record: abortRecord(),
                result: { ok: false, error: fenceErr },
              };
            }

            const reqFacts = [...(transition.requires ?? [])];
            const proof = mint.mint({
              protocol: protocol.name,
              step: stepName,
              key,
              basis: working.basis,
              basisId: working.basisId,
              basisEpoch: liveEpoch,
              verifiedFacts: reqFacts,
              verifiedFactSet: Object.fromEntries(
                reqFacts.map((f) => [f, true as const]),
              ),
            });

            let mutation: TransitionMutation<TPhase, TBasis, TFacts, unknown>;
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
                result: { ok: false, error: applyErr },
              };
            }

            const nextPhase = mutation.nextPhase ?? working.phase;
            const nextBasis = mutation.nextBasis ?? working.basis;
            const nextBasisId = protocol.basisId(nextBasis);

            // When `effect` itself mutated the external world to `mutation.nextBasis`,
            // `synchronizeLiveBasis` above already observed `nextBasisId` on disk;
            // renew allowed facts from `preSyncWorking` (`captured.basisId` & `captured.basisEpoch`)
            // as long as no other transition advanced the record's basis/epoch.
            const renewalOrigin = mutation.nextBasis !== undefined &&
                preSyncWorking.basisId === captured.basisId &&
                epochOf(preSyncWorking) === captured.basisEpoch &&
                (working.basisId === nextBasisId ||
                  working.basisId === preSyncWorking.basisId)
              ? preSyncWorking
              : working;

            const advancedNext = applyBasisAdvanceToFacts(
              renewalOrigin,
              nextBasis,
              new Set(mutation.allowFactRenewal ?? []),
            );
            const basisAdvanced =
              advancedNext.basisId !== renewalOrigin.basisId ||
              didSpeculativeProjection || drifted;
            let nextBasisEpoch = Math.max(
              advancedNext.basisEpoch,
              epochOf(working),
            );
            let nextFacts = advancedNext.facts;

            const revoked = applyFactRevocations(
              nextFacts,
              nextBasisId,
              nextBasisEpoch,
              basisAdvanced,
              mutation.revokeFacts,
            );
            nextBasisEpoch = revoked.basisEpoch;
            nextFacts = revoked.facts;

            if (mutation.setFacts) {
              const stampMode = mutation.stampFactsWith ?? "captured";
              const targetBasis = stampMode === "next"
                ? nextBasis
                : captured.basis;
              const targetBasisId = stampMode === "next"
                ? nextBasisId
                : captured.basisId;
              const targetBasisEpoch = stampMode === "next"
                ? nextBasisEpoch
                : captured.basisEpoch;
              const ts = now();
              const copy: Record<
                string,
                StampedFact<unknown, TBasis> | undefined
              > = {
                ...(nextFacts as Record<
                  string,
                  StampedFact<unknown, TBasis> | undefined
                >),
              };

              for (
                const [fk, fv] of Object.entries(mutation.setFacts) as [
                  keyof TFacts & string,
                  unknown,
                ][]
              ) {
                if (fv === undefined) continue;
                const spec = protocol.facts[fk];
                if (!spec) continue;
                const bound = spec.boundToBasis ?? true;

                if (
                  bound &&
                  stampMode === "captured" &&
                  (targetBasisId !== nextBasisId ||
                    targetBasisEpoch !== nextBasisEpoch)
                ) {
                  continue;
                }

                copy[fk] = {
                  value: spec.schema.parse(fv),
                  basis: targetBasis,
                  basisId: targetBasisId,
                  basisEpoch: targetBasisEpoch,
                  establishedAt: ts,
                };
              }
              nextFacts = copy as StoredFacts<TFacts, TBasis>;
            }

            const parsedRes = transition.response.safeParse(mutation.response);
            if (!parsedRes.success) {
              return {
                record: abortRecord(),
                result: {
                  ok: false,
                  error: new InvalidResponseError(
                    `Invalid response from "${stepName}": ${parsedRes.error.message}`,
                    protocol.name,
                    stepName,
                    parsedRes.error.issues,
                  ),
                },
              };
            }

            const committedRecord: ProtocolRecord<TPhase, TBasis, TFacts> = {
              revision: working.revision + 1,
              phase: nextPhase,
              basis: nextBasis,
              basisId: nextBasisId,
              basisEpoch: nextBasisEpoch,
              facts: nextFacts,
            };

            return {
              record: committedRecord,
              result: { ok: true, response: parsedRes.data },
            };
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

      if (!applyOutcome.ok) {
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

    executeSync(stepName, key, rawInput, ...capArgs) {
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
      const capability = capArgs[0];
      const mint = proofMints.get(stepName)!;

      if (transition.kind === "create") {
        return store.transactSync(key, (existing) => {
          if (existing !== null) {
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
                basisEpoch: 1,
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
          if (mintedBasisId !== null && mintedBasisId !== createdBasisId) {
            throw new ProtocolConflictError(
              `Proof minted during "${stepName}" for basis "${mintedBasisId}" does not match created basis "${createdBasisId}"`,
              protocol.name,
              stepName,
              "basis_changed",
            );
          }
          const ts = now();
          const initialFacts: Record<
            string,
            StampedFact<unknown, TBasis> | undefined
          > = {};
          for (
            const [fk, fv] of Object.entries(created.facts ?? {}) as [
              keyof TFacts & string,
              unknown,
            ][]
          ) {
            if (fv === undefined) continue;
            const spec = protocol.facts[fk];
            if (!spec) continue;
            initialFacts[fk] = {
              value: spec.schema.parse(fv),
              basis: created.basis,
              basisId: createdBasisId,
              basisEpoch: 1,
              establishedAt: ts,
            };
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
          const newRecord: ProtocolRecord<TPhase, TBasis, TFacts> = {
            revision: 1,
            phase: created.phase,
            basis: created.basis,
            basisId: createdBasisId,
            basisEpoch: 1,
            facts: initialFacts as StoredFacts<TFacts, TBasis>,
          };
          return {
            record: newRecord,
            result: parsedRes.data as TransitionOutput<
              TTransitions[typeof stepName]
            >,
          };
        });
      }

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
        const { record: synced, drifted } = synchronizeLiveBasisSync(
          key,
          existing,
          stepName,
        );
        if (drifted && transition.abortOnExternalBasisDrift) {
          return {
            record: synced,
            result: {
              ok: false,
              error: new ProtocolConflictError(
                `Basis of "${key}" drifted out-of-band before "${stepName}" (now "${synced.basisId}")`,
                protocol.name,
                stepName,
                "basis_changed",
              ),
            },
          };
        }
        let snap: CapturedSnapshot<TKey, TPhase, TBasis, TFacts, never>;
        try {
          snap = checkStepPreconditions(
            stepName,
            key,
            synced,
            transition,
            parsedInput,
            capability,
          );
        } catch (precondErr) {
          return {
            record: drifted ? synced : existing,
            result: { ok: false, error: precondErr },
          };
        }

        const reqFacts = [...(transition.requires ?? [])];
        const proof = mint.mint({
          protocol: protocol.name,
          step: stepName,
          key,
          basis: synced.basis,
          basisId: synced.basisId,
          basisEpoch: epochOf(synced),
          verifiedFacts: reqFacts,
          verifiedFactSet: Object.fromEntries(
            reqFacts.map((f) => [f, true as const]),
          ),
        });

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

        const nextPhase = mutation.nextPhase ?? synced.phase;
        const nextBasis = mutation.nextBasis ?? synced.basis;
        const advancedSync = applyBasisAdvanceToFacts(
          synced,
          nextBasis,
          new Set(mutation.allowFactRenewal ?? []),
        );
        const nextBasisId = advancedSync.basisId;
        const syncRevoked = applyFactRevocations(
          advancedSync.facts,
          nextBasisId,
          advancedSync.basisEpoch,
          nextBasisId !== synced.basisId || drifted,
          mutation.revokeFacts,
        );
        const nextBasisEpoch = syncRevoked.basisEpoch;
        let nextFacts = syncRevoked.facts;

        if (mutation.setFacts) {
          const stampMode = mutation.stampFactsWith ?? "captured";
          const targetBasis = stampMode === "next" ? nextBasis : snap.basis;
          const targetBasisId = stampMode === "next"
            ? nextBasisId
            : snap.basisId;
          const targetBasisEpoch = stampMode === "next"
            ? nextBasisEpoch
            : snap.basisEpoch;
          const ts = now();
          const copy: Record<
            string,
            StampedFact<unknown, TBasis> | undefined
          > = {
            ...(nextFacts as Record<
              string,
              StampedFact<unknown, TBasis> | undefined
            >),
          };
          for (
            const [fk, fv] of Object.entries(mutation.setFacts) as [
              keyof TFacts & string,
              unknown,
            ][]
          ) {
            if (fv === undefined) continue;
            const spec = protocol.facts[fk];
            if (!spec) continue;
            const bound = spec.boundToBasis ?? true;
            if (
              bound &&
              stampMode === "captured" &&
              (targetBasisId !== nextBasisId ||
                targetBasisEpoch !== nextBasisEpoch)
            ) {
              continue;
            }
            copy[fk] = {
              value: spec.schema.parse(fv),
              basis: targetBasis,
              basisId: targetBasisId,
              basisEpoch: targetBasisEpoch,
              establishedAt: ts,
            };
          }
          nextFacts = copy as StoredFacts<TFacts, TBasis>;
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

        const committedRecord: ProtocolRecord<TPhase, TBasis, TFacts> = {
          revision: synced.revision + 1,
          phase: nextPhase,
          basis: nextBasis,
          basisId: nextBasisId,
          basisEpoch: nextBasisEpoch,
          facts: nextFacts,
        };

        return {
          record: committedRecord,
          result: {
            ok: true,
            data: parsedRes.data as TransitionOutput<
              TTransitions[typeof stepName]
            >,
          },
        };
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
  options: { readonly now?: (() => string) | undefined } = {},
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
