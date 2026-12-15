/**
 * SvelteKit Integration (`+server.ts` endpoints)
 *
 * - endpoint() / sseEndpoint() — define typed API methods
 * - ok() / fail() — answer with a success or an error the endpoint declares
 * - createApiHandlers() — request handlers `(event) => Response`, to export
 *   by method name
 * - withEvent() — the same helpers typed with your `RequestEvent`
 *
 * @example
 * ```ts
 * // src/routes/api/users/[id]/+server.ts
 * import { z } from "zod";
 * import { createApiHandlers, endpoint } from "@dgellow/typed-endpoints/sveltekit";
 *
 * export const { GET } = createApiHandlers({
 *   GET: endpoint({
 *     params: z.object({ id: z.string() }),
 *     handler: (_event, { params }) => Response.json({ id: params.id }),
 *   }),
 * });
 * ```
 *
 * A `+server.ts` exports one function per HTTP method. The definitions for
 * the generators travel on those functions. Generate with the `sveltekit`
 * convention:
 * `generateTypes({ routesDirs: ["src/routes/api"], convention: "sveltekit" })`.
 *
 * @module
 */

import {
  defineIntegration,
  type Integration,
  type ProtectedIntegration,
} from "../core/handlers.ts";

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

/** What this module reads from SvelteKit's `RequestEvent`. */
export interface SvelteKitEvent {
  /** The standard request. */
  readonly request: Request;
  /** The parameters of the matched route. */
  readonly params: Readonly<Record<string, string | undefined>>;
}

/**
 * The helpers typed with your event type, so that a handler sees `locals`
 * and `cookies`: `withEvent<RequestEvent>()`.
 */
export function withEvent<
  TEvent extends SvelteKitEvent = SvelteKitEvent,
>(): Integration<TEvent> {
  return defineIntegration<TEvent>({
    request: (event) => event.request,
    params: (event) => event.params,
  });
}

/** The helpers of the SvelteKit integration, for the minimal event. */
export type SvelteKitIntegration = Integration<SvelteKitEvent>;

const integration: SvelteKitIntegration = withEvent();

/** Define an API endpoint; the handler receives the request event. */
export const endpoint: SvelteKitIntegration["endpoint"] = integration.endpoint;

/** Define an SSE endpoint; the generator receives the request event. */
export const sseEndpoint: SvelteKitIntegration["sseEndpoint"] =
  integration.sseEndpoint;

/** Define a streaming / multipart endpoint without consuming `event.request.body`. */
export const streamEndpoint: SvelteKitIntegration["streamEndpoint"] =
  integration.streamEndpoint;

/**
 * Create request handlers with automatic validation. Destructure the
 * result into the exports of `+server.ts`: `export const { GET } = ...`.
 */
export const createApiHandlers: SvelteKitIntegration["createApiHandlers"] =
  integration.createApiHandlers;

/**
 * Like `withEvent<TEvent>()`, except every endpoint must declare a `policy`.
 */
export function withPolicy<
  TEvent extends SvelteKitEvent = SvelteKitEvent,
>(): ProtectedIntegration<TEvent> {
  return withEvent<TEvent>().withPolicy();
}
