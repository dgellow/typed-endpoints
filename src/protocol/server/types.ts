/**
 * Domain types, store interfaces, transition definitions, and conflict error
 * type for the server-side concurrent, basis-fenced protocol engine.
 *
 * @module
 */

import type { z } from "zod";
import type { ReadonlyDeep } from "../../core/dependent_types.ts";
import type { Capability } from "../../core/policy.ts";
import { ProtocolError } from "../errors.ts";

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

/** Compile-time phantom symbol distinguishing omitted `capability` from `t.cap<never>()` and `t.cap<undefined>()`. */
declare const NO_CAPABILITY: unique symbol;

/** Internal sentinel type for transitions that declare no capability token. */
export interface NoCapability {
  readonly [NO_CAPABILITY]: true;
}

export type IsNoCapability<T> = 0 extends (1 & T) ? false
  : [T] extends [NoCapability] ? [NoCapability] extends [T] ? true : false
  : false;

/** Capability value passed to handlers: `undefined` when no `capability` token was declared. */
export type HandlerCapability<TCapability> = IsNoCapability<TCapability> extends
  true ? undefined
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

// =============================================================================
// Type Inference Utilities & Engine Interface
// =============================================================================

export type TransitionInput<T> = T extends {
  readonly request: infer R extends z.ZodType;
} ? z.input<R>
  : never;

export type TransitionOutput<T> = T extends {
  readonly response: infer R extends z.ZodType;
} ? z.output<R>
  : never;

export type TransitionCapability<T> = T extends {
  readonly capability?: CapabilityToken<infer C> | undefined;
} ? C
  : NoCapability;

export type TransitionRequired<T> = T extends {
  readonly requires?: readonly (infer Req extends string)[] | undefined;
} ? Req
  : never;

export type ExecuteTailArgs<TCap> = IsNoCapability<TCap> extends true ?
    | [options?: ExecuteOptions | undefined]
    | [capability: undefined, options?: ExecuteOptions | undefined]
  : [TCap] extends [never]
    ? [capability: never, options?: ExecuteOptions | undefined]
  : undefined extends TCap
    ? [capability?: TCap, options?: ExecuteOptions | undefined]
  : [capability: TCap, options?: ExecuteOptions | undefined];

/** Internal erased structural representation of a transition at runtime. */
export interface RuntimeTransition<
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
