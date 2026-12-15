/**
 * Fresh v2 Integration
 *
 * Runtime adapter for Deno Fresh v2. Provides endpoint definition helpers
 * and request handler creation with automatic Zod validation.
 *
 * - endpoint() / sseEndpoint() — define typed API methods
 * - ok() / fail() — answer with a success or an error the endpoint declares
 * - createApiHandlers() — wrap methods into Fresh route handlers with validation
 * - withState() — the same helpers typed with your app's state
 *
 * The work is done by `core/handlers.ts`; this module fixes the context
 * type to Fresh's `Context`.
 *
 * @module
 */

import type { Context } from "@fresh/core";
import type { z } from "zod";
import type { ResponsesDef, SseEventDef } from "../core/types.ts";
import {
  buildHandlers,
  type CheckAnswers,
  defineIntegration,
  defineProtectedIntegration,
  type HandlerMethodDef,
  type Handlers,
  type HandlerSseMethodDef,
  type HandlerStreamMethodDef,
  type Integration,
  type ProtectedIntegration,
  type RequestAccess,
} from "../core/handlers.ts";
import type { EndpointPolicy } from "../core/policy.ts";

export type {
  SseEvent,
  SseEventDef,
  SseMethodDef,
  StreamMethodDef,
} from "../core/types.ts";
export type {
  ApiDefOf,
  HandlerMethodDef,
  HandlerResult,
  Handlers,
  HandlerSseMethodDef,
  HandlerStreamMethodDef,
  Integration,
  ProtectedIntegration,
} from "../core/handlers.ts";
export {
  type AnyPolicyRefusal,
  type Capability,
  type CapabilityMint,
  createCapabilityMint,
  definePolicy,
  type EndpointPolicy,
  evaluatePolicy,
  isPolicyRefusal,
  PolicyRefusal,
  policyRefusalResponse,
  type PostZodAuthorizer,
  refusePolicy,
  type ResolvedCapability,
  scopePolicy,
} from "../core/policy.ts";
export {
  type DeclaredFailure,
  type DeclaredSuccess,
  fail,
  Failure,
  ok,
  Reply,
  Success,
  withHeaders,
} from "../core/handlers.ts";

/** Fresh-specific method definition with handler */
export type FreshApiMethodDef<
  TState,
  TBodySchema extends z.ZodType | undefined = undefined,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TResponseSchema extends z.ZodType | undefined = z.ZodType | undefined,
  TResponses extends ResponsesDef | undefined = ResponsesDef | undefined,
  TResponseHeaders extends z.ZodType | undefined = z.ZodType | undefined,
  THeadersSchema extends z.ZodType | undefined = z.ZodType | undefined,
  // deno-lint-ignore no-explicit-any
  TPolicy extends EndpointPolicy<Context<TState>, any, any> | undefined =
    // deno-lint-ignore no-explicit-any
    | EndpointPolicy<Context<TState>, any, any>
    | undefined,
  TAuthorized = undefined,
> = HandlerMethodDef<
  Context<TState>,
  TBodySchema,
  TQuerySchema,
  TParamsSchema,
  TResponseSchema,
  TResponses,
  TResponseHeaders,
  THeadersSchema,
  TPolicy,
  TAuthorized
>;

/**
 * Define an API endpoint with full type inference for the handler.
 *
 * This wrapper is needed because TypeScript can't infer types between sibling
 * properties in an object literal. Without it, params/body/query in the handler
 * would be untyped. The wrapper creates an inference context that connects your
 * Zod schemas to the handler's validated parameter types.
 *
 * Zero runtime cost - this function just returns its argument unchanged.
 */
export function endpoint<
  TState,
  TBodySchema extends z.ZodType | undefined = undefined,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TResponseSchema extends z.ZodType | undefined = undefined,
  const TResponses extends ResponsesDef | undefined = undefined,
  TResponseHeaders extends z.ZodType | undefined = undefined,
  THeadersSchema extends z.ZodType | undefined = undefined,
  // deno-lint-ignore no-explicit-any
  TPolicy extends EndpointPolicy<Context<TState>, any, any> | undefined =
    undefined,
  TAuthorized = undefined,
  THandler = unknown,
>(
  def:
    & FreshApiMethodDef<
      TState,
      TBodySchema,
      TQuerySchema,
      TParamsSchema,
      TResponseSchema,
      TResponses,
      TResponseHeaders,
      THeadersSchema,
      TPolicy,
      TAuthorized
    >
    & { readonly handler: THandler },
  ...answerTheEndpointDoesNotDeclare: CheckAnswers<
    THandler,
    TResponseSchema,
    TResponses
  >
): FreshApiMethodDef<
  TState,
  TBodySchema,
  TQuerySchema,
  TParamsSchema,
  TResponseSchema,
  TResponses,
  TResponseHeaders,
  THeadersSchema,
  TPolicy,
  TAuthorized
>;
export function endpoint(def: unknown): unknown {
  return def;
}

// =============================================================================
// SSE Support
// =============================================================================

/** Fresh-specific SSE method definition with generator handler */
export type FreshSseMethodDef<
  TState,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TEvents extends SseEventDef = SseEventDef,
  THeadersSchema extends z.ZodType | undefined = z.ZodType | undefined,
  // deno-lint-ignore no-explicit-any
  TPolicy extends EndpointPolicy<Context<TState>, any, any> | undefined =
    // deno-lint-ignore no-explicit-any
    | EndpointPolicy<Context<TState>, any, any>
    | undefined,
  TAuthorized = undefined,
> = HandlerSseMethodDef<
  Context<TState>,
  TQuerySchema,
  TParamsSchema,
  TEvents,
  THeadersSchema,
  TPolicy,
  TAuthorized
>;

/**
 * Define an SSE endpoint with full type inference.
 *
 * Zero runtime cost - returns argument unchanged, exists for type inference.
 *
 * @example
 * ```ts
 * createApiHandlers({
 *   GET: sseEndpoint({
 *     params: z.object({ id: z.string() }),
 *     events: {
 *       progress: z.object({ percent: z.number() }),
 *       complete: z.object({ result: z.string() }),
 *     },
 *     async *handler(ctx, { params }, signal) {
 *       yield { event: "progress", data: { percent: 50 } };
 *       yield { event: "complete", data: { result: "done" } };
 *     },
 *   }),
 * })
 * ```
 */
export function sseEndpoint<
  TState,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TEvents extends SseEventDef = SseEventDef,
  THeadersSchema extends z.ZodType | undefined = undefined,
  // deno-lint-ignore no-explicit-any
  TPolicy extends EndpointPolicy<Context<TState>, any, any> | undefined =
    undefined,
  TAuthorized = undefined,
>(
  def: FreshSseMethodDef<
    TState,
    TQuerySchema,
    TParamsSchema,
    TEvents,
    THeadersSchema,
    TPolicy,
    TAuthorized
  >,
): FreshSseMethodDef<
  TState,
  TQuerySchema,
  TParamsSchema,
  TEvents,
  THeadersSchema,
  TPolicy,
  TAuthorized
> {
  return def;
}

// =============================================================================
// Stream / Multipart / Raw-Response Support
// =============================================================================

/** Fresh-specific streaming method definition */
export type FreshStreamMethodDef<
  TState,
  TBodySchema extends z.ZodType | undefined = undefined,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TResponseSchema extends z.ZodType | undefined = z.ZodType | undefined,
  TResponses extends ResponsesDef | undefined = ResponsesDef | undefined,
  TResponseHeaders extends z.ZodType | undefined = z.ZodType | undefined,
  THeadersSchema extends z.ZodType | undefined = z.ZodType | undefined,
  // deno-lint-ignore no-explicit-any
  TPolicy extends EndpointPolicy<Context<TState>, any, any> | undefined =
    // deno-lint-ignore no-explicit-any
    | EndpointPolicy<Context<TState>, any, any>
    | undefined,
  TAuthorized = undefined,
> = HandlerStreamMethodDef<
  Context<TState>,
  TBodySchema,
  TQuerySchema,
  TParamsSchema,
  TResponseSchema,
  TResponses,
  TResponseHeaders,
  THeadersSchema,
  TPolicy,
  TAuthorized
>;

/**
 * Define a streaming, multipart, or raw-response Fresh endpoint whose
 * `ctx.req.body` is never consumed before the handler runs.
 */
export function streamEndpoint<
  TState,
  TBodySchema extends z.ZodType | undefined = undefined,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TResponseSchema extends z.ZodType | undefined = undefined,
  const TResponses extends ResponsesDef | undefined = undefined,
  TResponseHeaders extends z.ZodType | undefined = undefined,
  THeadersSchema extends z.ZodType | undefined = undefined,
  // deno-lint-ignore no-explicit-any
  TPolicy extends EndpointPolicy<Context<TState>, any, any> | undefined =
    undefined,
  TAuthorized = undefined,
  THandler = unknown,
>(
  def:
    & FreshStreamMethodDef<
      TState,
      TBodySchema,
      TQuerySchema,
      TParamsSchema,
      TResponseSchema,
      TResponses,
      TResponseHeaders,
      THeadersSchema,
      TPolicy,
      TAuthorized
    >
    & { readonly handler: THandler },
  ...answerTheEndpointDoesNotDeclare: CheckAnswers<
    THandler,
    TResponseSchema,
    TResponses
  >
):
  & FreshStreamMethodDef<
    TState,
    TBodySchema,
    TQuerySchema,
    TParamsSchema,
    TResponseSchema,
    TResponses,
    TResponseHeaders,
    THeadersSchema,
    TPolicy,
    TAuthorized
  >
  & { readonly stream: true };
export function streamEndpoint(def: unknown): unknown {
  return { ...(def as Record<string, unknown>), stream: true as const };
}

/** What `createApiHandlers()` returns: one handler per defined method. */
export type ApiHandlers<TState, TDef> = Handlers<Context<TState>, TDef>;

/**
 * Create Fresh route handlers with automatic validation.
 * Returns handlers compatible with Fresh's file-based routing.
 *
 * For full type inference in handlers, wrap each method with `endpoint()`:
 * ```ts
 * createApiHandlers({
 *   GET: endpoint({
 *     params: z.object({ id: z.string() }),
 *     handler: (ctx, { params }) => { ... } // params is typed!
 *   })
 * })
 * ```
 */
export function createApiHandlers<TState, TDef extends Record<string, unknown>>(
  apiDef: TDef,
): ApiHandlers<TState, TDef> {
  return buildHandlers<Context<TState>, TDef>(apiDef, access());
}

/** How a handler reads the request and the path parameters from Fresh. */
function access<TState>(): RequestAccess<Context<TState>> {
  return {
    request: (ctx) => ctx.req,
    params: (ctx) => ctx.params,
  };
}

/**
 * The helpers typed with your app's state, so that a handler sees
 * `ctx.state` as `TState` while the schemas type what was validated. Call
 * it once, as Fresh's own `createDefine<State>()`:
 *
 * ```ts
 * // utils.ts
 * export const api = withState<State>();
 *
 * // routes/api/projects.ts
 * export const handler = api.createApiHandlers({
 *   POST: api.endpoint({
 *     body: CreateProject,
 *     handler: (ctx, { body }) => create(ctx.state.user, body),
 *   }),
 * });
 * ```
 *
 * `endpoint<State>()` cannot do this: given one type argument, TypeScript
 * infers none of the others, and the schema types are lost.
 */
export function withState<TState = unknown>(): Integration<Context<TState>> {
  return defineIntegration(access<TState>());
}

/**
 * Like `withState<TState>()`, except every endpoint is required at compile
 * time (and verified when handlers are created) to declare a `policy`.
 */
export function withPolicy<TState = unknown>(): ProtectedIntegration<
  Context<TState>
> {
  return defineProtectedIntegration(access<TState>());
}
