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

/** Standard resource client method names in generated `Api` interfaces. */
export type ClientResourceMethod =
  | "list"
  | "retrieve"
  | "create"
  | "update"
  | "replace"
  | "delete"
  | "head";

/** The parsed parts of a request, as a handler receives them. */
export interface ValidatedRequest<
  TBody = unknown,
  TQuery = unknown,
  TParams = unknown,
  THeaders = unknown,
> {
  /** Request body, parsed by the `body` schema. */
  readonly body: TBody;
  /** Query string, parsed by the `query` schema. */
  readonly query: TQuery;
  /** Path parameters, parsed by the `params` schema. */
  readonly params: TParams;
  /** Request headers, parsed by the `headers` schema. */
  readonly headers: THeaders;
}

/**
 * Response schemas by status code. `{ schema, name }` registers the schema
 * as a named component of the OpenAPI spec.
 */
export type ResponsesDef = Readonly<
  Record<
    number,
    z.ZodType | {
      readonly schema: z.ZodType;
      readonly name?: string | undefined;
      /**
       * Schema of the headers the response is answered with: an object
       * whose keys are lower-case header names. `ok()` and `fail()` take
       * them as their third argument.
       */
      readonly headers?: z.ZodType | undefined;
    }
  >
>;

/** The header schema a `responses` declaration has for status `S`. */
export type DeclaredHeaders<TResponses, S> = S extends keyof TResponses
  ? TResponses[S] extends { readonly headers?: infer H } ? Exclude<H, undefined>
  : never
  : never;

/**
 * The headers an answer gives for the header schema `THeaders`: none
 * without a schema, else the schema's input type, which may be left out
 * when no header in it is required.
 */
export type HeadersOf<THeaders> = [THeaders] extends [never] ? undefined
  : THeaders extends z.ZodType
    ? Record<never, never> extends z.input<THeaders>
      ? z.input<THeaders> | undefined
    : z.input<THeaders>
  : undefined;

/**
 * The status codes from 400 upwards among the keys of a `responses`
 * declaration: the error responses an endpoint declares.
 */
export type ErrorStatus<TResponses> = {
  [S in keyof TResponses & number]: `${S}` extends `4${string}` | `5${string}`
    ? S
    : never;
}[keyof TResponses & number];

/**
 * The statuses of a success with a body among the keys of a `responses`
 * declaration (200 to 203): the successes a handler answers with `ok()`,
 * besides the one a returned value is answered with.
 */
export type DeclaredSuccessStatus<TResponses> = {
  [S in keyof TResponses & number]: S extends Exclude<SuccessStatus, 204> ? S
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
  TResponseHeaders extends z.ZodType | undefined = z.ZodType | undefined,
  THeadersSchema extends z.ZodType | undefined = z.ZodType | undefined,
> {
  /**
   * Schema of the JSON request body. Read for every method except GET and
   * HEAD, whose requests carry none.
   */
  readonly body?: TBodySchema | undefined;
  /**
   * Schema of the query string. A field declared as an array or set
   * receives a list for zero, one or several occurrences of its key.
   */
  readonly query?: TQuerySchema | undefined;
  /** Schema of the path parameters. */
  readonly params?: TParamsSchema | undefined;
  /**
   * Schema of the request headers: an object whose keys are lower-case
   * header names (`authorization`, `idempotency-key`). Each value is the
   * header's text (several of one name joined with `, `, as `Headers`
   * does); a header the request does not send is absent. Headers the
   * schema does not name are not read. A request the schema rejects is
   * answered with 400, as for the other parts.
   */
  readonly headers?: THeadersSchema | undefined;
  /**
   * Schema of the body of a success (`status`, 200 by default). A value
   * the handler returns is typed by its input type and parsed with it
   * before it is sent; a value it rejects is answered with 500 and logged.
   * A `Response` the handler returns is sent as it is. Also the response of
   * the generated types and the OpenAPI spec.
   */
  readonly response?: TResponseSchema | undefined;
  /**
   * The status of the answer when the handler returns a value. Default:
   * 200 with a `response` schema, 204 without one. 201 for a resource the
   * request created, 202 for work that was accepted and is not done yet.
   * 204 has no body and is refused with a `response` schema.
   */
  readonly status?:
    | (TResponseSchema extends z.ZodType ? Exclude<SuccessStatus, 204>
      : SuccessStatus)
    | undefined;
  /** Component name of the response schema in the OpenAPI spec. */
  readonly responseName?: string | undefined;
  /** Component name of the body schema in the OpenAPI spec. */
  readonly bodyName?: string | undefined;
  /**
   * Response schemas by status code. `{ schema, name }` registers the
   * schema as a named component of the OpenAPI spec.
   *
   * Entries with a status of 400 or above are the error responses the
   * endpoint declares: the generated client returns them as typed values
   * from `method.result()`, and a protocol step made from the endpoint
   * with `outcome: true` has them as variants of its response.
   */
  readonly responses?: TResponses | undefined;
  /**
   * Schema of the headers of the success of `response`: an object whose
   * keys are lower-case header names (`location`, `etag`). A handler gives
   * them with `withHeaders(value, headers)`; a required one is a compile
   * error when it is missing, and they are parsed before they are sent.
   */
  readonly responseHeaders?: TResponseHeaders | undefined;
  /** Include this method in the OpenAPI spec. Default: false. */
  readonly public?: boolean | undefined;
  /** Summary of the OpenAPI operation. */
  readonly summary?: string | undefined;
  /** Description of the OpenAPI operation. */
  readonly description?: string | undefined;
  /** Tags of the OpenAPI operation. */
  readonly tags?: readonly string[] | undefined;
  /** Operation ID for protocol step mapping and route generation */
  readonly operationId?: string | undefined;
  /**
   * Explicit resource path segments in the generated `Api` client tree,
   * overriding `pathToResourceSegments(path)` when two routes would collide.
   */
  readonly resourcePath?: readonly string[] | undefined;
  /**
   * Explicit method name on the resource node in the generated `Api` client,
   * overriding `httpMethodToResourceMethod(method, path)`.
   */
  readonly clientMethod?: ClientResourceMethod | undefined;
  /** Pagination metadata (set by pagination helpers) */
  readonly __pagination?: AnyPaginationMeta | undefined;
}

/**
 * Schemas and metadata of a streaming, multipart, or raw-response HTTP method.
 *
 * Unlike `ApiMethodDef`, the framework never reads or parses `request.body`
 * before calling `authorize` and `handler`: `request.body` arrives unconsumed
 * (`ReadableStream<Uint8Array> | null`) for `request.formData()`, streaming
 * uploads, or zero-copy passthrough.
 *
 * When the endpoint accepts *either* multipart/binary *or* JSON (for example
 * `accept: ["multipart/form-data", "application/json"]`), `body` may still
 * declare the JSON branch's Zod schema so generated TypeScript clients type
 * `body` as the union of both representations.
 */
export interface StreamMethodDef<
  TBodySchema extends z.ZodType | undefined = undefined,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TResponseSchema extends z.ZodType | undefined = z.ZodType | undefined,
  TResponses extends ResponsesDef | undefined = ResponsesDef | undefined,
  TResponseHeaders extends z.ZodType | undefined = z.ZodType | undefined,
  THeadersSchema extends z.ZodType | undefined = z.ZodType | undefined,
> {
  /** Marker set by `streamEndpoint()` to skip pre-handler body consumption. */
  readonly stream?: true | undefined;
  /**
   * Request body media types accepted by the handler (e.g.
   * `["multipart/form-data"]`, `["application/octet-stream"]`, or
   * `["multipart/form-data", "application/json"]`). Used by client type
   * generation and OpenAPI / contract descriptors.
   */
  readonly accept?: readonly string[] | undefined;
  /**
   * Primary non-JSON response media type (e.g. `"application/octet-stream"`,
   * `"application/vnd.sqlite3"`, `"application/gzip"`, `"image/png"`). Used by
   * client type generation (`Uint8Array` / `string`) and OpenAPI descriptors.
   */
  readonly contentType?: string | undefined;
  /**
   * Optional JSON request body schema when the endpoint also accepts
   * `application/json` (parsed by the handler itself when `Content-Type` is JSON).
   */
  readonly body?: TBodySchema | undefined;
  /** Schema of the query string. */
  readonly query?: TQuerySchema | undefined;
  /** Schema of the path parameters. */
  readonly params?: TParamsSchema | undefined;
  /** Schema of the request headers. */
  readonly headers?: THeadersSchema | undefined;
  /** Optional JSON response schema (validated if the handler returns a plain value). */
  readonly response?: TResponseSchema | undefined;
  /** Default success HTTP status (200 with `response` or `contentType`, 204 otherwise). */
  readonly status?:
    | (TResponseSchema extends z.ZodType ? Exclude<SuccessStatus, 204>
      : SuccessStatus)
    | undefined;
  /** Component name of the response schema in the OpenAPI spec. */
  readonly responseName?: string | undefined;
  /** Component name of the body schema in the OpenAPI spec. */
  readonly bodyName?: string | undefined;
  /** Additional declared response schemas by status code. */
  readonly responses?: TResponses | undefined;
  /** Schema of the headers of the primary success response. */
  readonly responseHeaders?: TResponseHeaders | undefined;
  /** Include this method in the OpenAPI spec. Default: false. */
  readonly public?: boolean | undefined;
  /** Summary of the OpenAPI operation. */
  readonly summary?: string | undefined;
  /** Description of the OpenAPI operation. */
  readonly description?: string | undefined;
  /** Tags of the OpenAPI operation. */
  readonly tags?: readonly string[] | undefined;
  /** Operation ID for protocol step mapping and route generation. */
  readonly operationId?: string | undefined;
  /** Explicit resource path segments in the generated `Api` client tree. */
  readonly resourcePath?: readonly string[] | undefined;
  /** Explicit method name on the resource node in the generated `Api` client. */
  readonly clientMethod?: ClientResourceMethod | undefined;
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
  THeadersSchema extends z.ZodType | undefined = z.ZodType | undefined,
> {
  /** Schema of the query string. */
  readonly query?: TQuerySchema | undefined;
  /** Schema of the path parameters. */
  readonly params?: TParamsSchema | undefined;
  /** Schema of the request headers, as for `ApiMethodDef.headers`. */
  readonly headers?: THeadersSchema | undefined;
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
  readonly keepAlive?: number | undefined;
  /** Include this method in the OpenAPI spec. Default: false. */
  readonly public?: boolean | undefined;
  /** Summary of the OpenAPI operation. */
  readonly summary?: string | undefined;
  /** Description of the OpenAPI operation. */
  readonly description?: string | undefined;
  /** Tags of the OpenAPI operation. */
  readonly tags?: readonly string[] | undefined;
  /** Operation ID for protocol step mapping and route generation */
  readonly operationId?: string | undefined;
  /** Explicit resource path segments in the generated `Api` client tree. */
  readonly resourcePath?: readonly string[] | undefined;
  /** Explicit method name on the resource node in the generated `Api` client. */
  readonly clientMethod?: "subscribe" | undefined;
}

/** Typed SSE event for handlers - discriminated union of all event types */
export type SseEvent<TEvents extends SseEventDef> = {
  [K in keyof TEvents]: {
    event: K;
    // The input side: the data is parsed by the event's schema.
    data: z.input<TEvents[K]>;
    id?: string | undefined;
    retry?: number | undefined;
  };
}[keyof TEvents];

/** Infer SSE events union from method def */
export type InferSseEvents<T extends SseMethodDef> = SseEvent<T["events"]>;

/**
 * Comment line written to an SSE stream when a server handler throws after the
 * stream has started. Both server emission (`core/handlers.ts`) and client
 * parsing (`client/sse.ts`) share this wire sentinel.
 */
export const SSE_FAILURE_COMMENT = ": error";

/** Structural equality over JSON values (object key order insensitive, own properties only). */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    typeof a !== "object" || typeof b !== "object" || a === null || b === null
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!sameJson(a[i], b[i])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(right, key) || !sameJson(left[key], right[key])) {
      return false;
    }
  }
  return true;
}
