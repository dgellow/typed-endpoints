/**
 * Declarative DSL builders for server-side basis-fenced protocols (zero store I/O).
 *
 * @module
 */

import type { z } from "zod";
import type {
  BoundTransitionBuilders,
  CapabilityToken,
  FactSpec,
  ServerProtocolBuilder,
  ServerProtocolDef,
  StampedFact,
} from "./types.ts";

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

/** Create a zero-cost phantom capability descriptor for a transition. */
export function capabilityType<TCapability>(): CapabilityToken<TCapability> {
  return {};
}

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
