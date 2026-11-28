import type { z } from "zod";
import type { AnyPaginationMeta } from "../pagination/types.ts";

// Re-export pagination types for convenience
export type {
  AnyPaginationMeta,
  CursorIdPaginationMeta,
  CursorPaginationMeta,
  OffsetPaginationMeta,
  PagePaginationMeta,
  PaginationStyle,
  UrlPaginationMeta,
} from "../pagination/types.ts";

/** HTTP methods a route file can define. */
export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "DELETE"
  | "PATCH"
  | "HEAD"
  | "OPTIONS";

/** The parsed parts of a request, as a handler receives them. */
export interface ValidatedRequest<
  TBody = unknown,
  TQuery = unknown,
  TParams = unknown,
> {
  /** Request body, parsed by the `body` schema. */
  readonly body: TBody;
  /** Query string, parsed by the `query` schema. */
  readonly query: TQuery;
  /** Path parameters, parsed by the `params` schema. */
  readonly params: TParams;
}

/**
 * Response schemas by status code. `{ schema, name }` registers the schema
 * as a named component of the OpenAPI spec.
 */
export type ResponsesDef = Readonly<
  Record<
    number,
    z.ZodType | { readonly schema: z.ZodType; readonly name?: string }
  >
>;

/**
 * The status codes from 400 upwards among the keys of a `responses`
 * declaration: the error responses an endpoint declares.
 */
export type ErrorStatus<TResponses> = {
  [S in keyof TResponses & number]: `${S}` extends `4${string}` | `5${string}`
    ? S
    : never;
}[keyof TResponses & number];

/** The schema a `responses` declaration has for status `S`. */
export type DeclaredResponse<TResponses, S> = S extends keyof TResponses
  ? TResponses[S] extends z.ZodType ? TResponses[S]
  : TResponses[S] extends { readonly schema: infer T extends z.ZodType } ? T
  : never
  : never;

/**
 * The status of a success a handler answers with a value: 200 to 204. A 204
 * has no body, so it is the status of an endpoint without `response`.
 */
export type SuccessStatus = 200 | 201 | 202 | 203 | 204;

/** Schemas and metadata of one HTTP method of a route. */
export interface ApiMethodDef<
  TBodySchema extends z.ZodType | undefined = undefined,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TResponseSchema extends z.ZodType | undefined = z.ZodType | undefined,
  TResponses extends ResponsesDef | undefined = ResponsesDef | undefined,
> {
  /**
   * Schema of the JSON request body. Read for every method except GET and
   * HEAD, whose requests carry none.
   */
  readonly body?: TBodySchema;
  /**
   * Schema of the query string. A field declared as an array or set
   * receives a list for zero, one or several occurrences of its key.
   */
  readonly query?: TQuerySchema;
  /** Schema of the path parameters. */
  readonly params?: TParamsSchema;
  /**
   * Schema of the body of a success (`status`, 200 by default). A value
   * the handler returns is typed by its input type and parsed with it
   * before it is sent; a value it rejects is answered with 500 and logged.
   * A `Response` the handler returns is sent as it is. Also the response of
   * the generated types and the OpenAPI spec.
   */
  readonly response?: TResponseSchema;
  /**
   * The status of the answer when the handler returns a value. Default:
   * 200 with a `response` schema, 204 without one. 201 for a resource the
   * request created, 202 for work that was accepted and is not done yet.
   * 204 has no body and is refused with a `response` schema.
   */
  readonly status?: TResponseSchema extends z.ZodType
    ? Exclude<SuccessStatus, 204>
    : SuccessStatus;
  /** Component name of the response schema in the OpenAPI spec. */
  readonly responseName?: string;
  /** Component name of the body schema in the OpenAPI spec. */
  readonly bodyName?: string;
  /**
   * Response schemas by status code. `{ schema, name }` registers the
   * schema as a named component of the OpenAPI spec.
   *
   * Entries with a status of 400 or above are the error responses the
   * endpoint declares: the generated client returns them as typed values
   * from `method.result()`, and a protocol step made from the endpoint
   * with `outcome: true` has them as variants of its response.
   */
  readonly responses?: TResponses;
  /** Include this method in the OpenAPI spec. Default: false. */
  readonly public?: boolean;
  /** Summary of the OpenAPI operation. */
  readonly summary?: string;
  /** Description of the OpenAPI operation. */
  readonly description?: string;
  /** Tags of the OpenAPI operation. */
  readonly tags?: readonly string[];
  /** Operation ID for protocol step mapping and route generation */
  readonly operationId?: string;
  /** Pagination metadata (set by pagination helpers) */
  readonly __pagination?: AnyPaginationMeta;
}

/** The method definitions of one route, by HTTP method. */
export type ApiDef = {
  [M in HttpMethod]?: ApiMethodDef<
    z.ZodType | undefined,
    z.ZodType | undefined,
    z.ZodType | undefined
  >;
};

/** Infer body type from schema */
export type InferBody<T extends ApiMethodDef> = T["body"] extends z.ZodType
  ? z.infer<T["body"]>
  : unknown;

/** Infer query type from schema */
export type InferQuery<T extends ApiMethodDef> = T["query"] extends z.ZodType
  ? z.infer<T["query"]>
  : unknown;

/** Infer params type from schema */
export type InferParams<T extends ApiMethodDef> = T["params"] extends z.ZodType
  ? z.infer<T["params"]>
  : unknown;

// =============================================================================
// SSE Types
// =============================================================================

/** SSE event definitions - maps event names to Zod schemas */
export type SseEventDef = Record<string, z.ZodType>;

/** SSE method definition */
export interface SseMethodDef<
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TEvents extends SseEventDef = SseEventDef,
> {
  /** Schema of the query string. */
  readonly query?: TQuerySchema;
  /** Schema of the path parameters. */
  readonly params?: TParamsSchema;
  /**
   * Data schema of each event, by event name. What the handler yields is
   * parsed with it before it is sent.
   */
  readonly events: TEvents;
  /**
   * Send a comment line after this many milliseconds without an event, so
   * that an intermediary with an idle timeout keeps the connection open.
   * Clients ignore comments. Default: none.
   */
  readonly keepAlive?: number;
  /** Include this method in the OpenAPI spec. Default: false. */
  readonly public?: boolean;
  /** Summary of the OpenAPI operation. */
  readonly summary?: string;
  /** Description of the OpenAPI operation. */
  readonly description?: string;
  /** Tags of the OpenAPI operation. */
  readonly tags?: readonly string[];
  /** Operation ID for protocol step mapping and route generation */
  readonly operationId?: string;
}

/** Typed SSE event for handlers - discriminated union of all event types */
export type SseEvent<TEvents extends SseEventDef> = {
  [K in keyof TEvents]: {
    event: K;
    // The input side: the data is parsed by the event's schema.
    data: z.input<TEvents[K]>;
    id?: string;
    retry?: number;
  };
}[keyof TEvents];

/** Infer SSE events union from method def */
export type InferSseEvents<T extends SseMethodDef> = SseEvent<T["events"]>;
