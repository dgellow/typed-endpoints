/**
 * Pure domain types for language-neutral API contracts.
 *
 * @module
 */

import type { RouteOptions } from "../core/route_paths.ts";
import type { AnyPaginationMeta } from "../pagination/types.ts";

export type { RouteOptions };

/** A JSON Schema document (draft 2020-12). */
export type JsonSchema = Readonly<Record<string, unknown>>;

/**
 * The schemas of a method as JSON Schema. Request parts describe what a
 * client sends (the input side of the Zod schema); responses, error bodies
 * and events describe what JSON carries (the output side). A part JSON
 * Schema cannot state (the result of a `transform()`, a `Date`) is `{}`,
 * which accepts anything.
 */
export interface MethodSchemas {
  readonly body?: JsonSchema | undefined;
  readonly query?: JsonSchema | undefined;
  readonly params?: JsonSchema | undefined;
  /** Request headers. */
  readonly requestHeaders?: JsonSchema | undefined;
  readonly response?: JsonSchema | undefined;
  /** Declared success bodies besides `response`, by status. */
  readonly successes?: Readonly<Record<string, JsonSchema>> | undefined;
  /** Declared response headers, by status. */
  readonly headers?: Readonly<Record<string, JsonSchema>> | undefined;
  /** Declared error bodies, by status. */
  readonly errors?: Readonly<Record<string, JsonSchema>> | undefined;
  /** SSE events, by name. */
  readonly events?: Readonly<Record<string, JsonSchema>> | undefined;
}

/** A parameter of a path template. */
export interface ContractPathParam {
  /** Name of the parameter, as in the template. */
  readonly name: string;
  /** Whether it takes the rest of the path, slashes included (`{+name}`). */
  readonly catchAll: boolean;
}

/** One HTTP method of one path. */
export interface ContractOperation {
  /**
   * Identifier of the operation: the one the endpoint sets, else the one
   * derived from path and method. The OpenAPI spec and the generated route
   * table use the same.
   */
  readonly operationId: string;
  /** HTTP method, upper case. */
  readonly method: string;
  /**
   * Path as a URI template: `/api/users/{id}`; a catch-all is
   * `/api/files/{+path}` (RFC 6570 reserved expansion).
   */
  readonly path: string;
  /** The parameters of the path, in order. */
  readonly pathParams: readonly ContractPathParam[];
  /** Schema of the path parameters, if the endpoint declares one. */
  readonly params?: JsonSchema | undefined;
  /** Schema of the query parameters. */
  readonly query?: JsonSchema | undefined;
  /**
   * Schema of the request headers: an object of lower-case names, each a
   * header's text.
   */
  readonly requestHeaders?: JsonSchema | undefined;
  /** Schema of the JSON request body. */
  readonly body?: JsonSchema | undefined;
  /** Schema of the JSON response body of a success. */
  readonly response?: JsonSchema | undefined;
  /**
   * The status of a success, when the endpoint sets one. Absent: 200 with
   * a `response`, 204 without.
   */
  readonly status?: number | undefined;
  /**
   * Schemas of the successes declared besides `response`, by status (200
   * to 203): a handler answers with one of them by `ok()`.
   */
  readonly successes?: Readonly<Record<string, JsonSchema>> | undefined;
  /**
   * Schemas of the headers each answer declares, by status: the success of
   * `response` under its status, the others under theirs. An object whose
   * keys are lower-case header names; each value is written as text.
   */
  readonly headers?: Readonly<Record<string, JsonSchema>> | undefined;
  /** Schemas of the declared error bodies, by status (400 and above). */
  readonly errors?: Readonly<Record<string, JsonSchema>> | undefined;
  /** For a server-sent event stream: the schema of each event's data. */
  readonly events?: Readonly<Record<string, JsonSchema>> | undefined;
  /**
   * For an event stream: after this many milliseconds without an event,
   * the server writes a comment so that intermediaries keep the
   * connection open.
   */
  readonly keepAlive?: number | undefined;
  /** How the list this operation returns is paginated. */
  readonly pagination?: AnyPaginationMeta | undefined;
  /** One-line summary. */
  readonly summary?: string | undefined;
  /** Description. */
  readonly description?: string | undefined;
  /** Tags. */
  readonly tags?: readonly string[] | undefined;
  /** Name of the `EndpointPolicy` declared on the operation, if any. */
  readonly policy?: string | undefined;
  /** True when defined with `streamEndpoint()`. */
  readonly stream?: true | undefined;
  /** Request media types accepted by a `streamEndpoint()`. */
  readonly accept?: readonly string[] | undefined;
  /** Non-JSON response media type produced by a `streamEndpoint()`. */
  readonly contentType?: string | undefined;
}

/** Every operation of a set of routes. */
export interface Contract {
  /** Version of this format. */
  readonly version: 1;
  /** The operations, ordered by path, then by method. */
  readonly operations: readonly ContractOperation[];
}

/** Options of `generateContract()`. */
export interface ContractOptions extends RouteOptions {
  /** File to write the contract to, as JSON. */
  readonly output?: string | undefined;
}
