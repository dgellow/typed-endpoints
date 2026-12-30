/**
 * Route handlers with request validation, independent of the framework.
 *
 * A framework hands a route handler some context value: Fresh a `Context`,
 * plain fetch the `Request` itself. Everything else is the same: read the
 * standard `Request`, validate body, query and path parameters against the
 * schemas, answer 400 or call the handler. `buildHandlers()` does that for
 * any context type, given how to get the request and the path parameters
 * out of it. The integrations (`fresh`, `fetch`) are thin wrappers around it.
 *
 * @module
 */

import type { z } from "zod";
import {
  type ApiMethodDef,
  type DeclaredHeaders,
  type DeclaredResponse,
  type DeclaredSuccessStatus,
  type ErrorStatus,
  type HeadersOf,
  type HttpMethod,
  type ResponsesDef,
  SSE_FAILURE_COMMENT,
  type SseEvent,
  type SseEventDef,
  type SseMethodDef,
  type StreamMethodDef,
  type SuccessStatus,
  type ValidatedRequest,
} from "./types.ts";
import { applyDependentResponse, hasDependentRules } from "./dependent.ts";
import type { ReadonlyDeep } from "./dependent_types.ts";
import { compileSchema, type FastSafeParse } from "./compile.ts";
import {
  type PreparedRequestValidation,
  prepareRequestValidation,
  validatePreparedRequest,
  type ValidationError,
} from "./validation.ts";
import { isJsonMediaType } from "./media_type.ts";
import {
  type EndpointPolicy,
  isPolicyRefusal,
  POLICY_AUTHORIZE,
  policyRefusalResponse,
  type ResolvedCapability,
} from "./policy.ts";
import {
  isOptionalField,
  objectFields,
  objectKeys,
  unwrapSchema,
  zodType,
} from "./zod_internals.ts";

/** Property that marks a `Failure`, shared by every copy of this module. */
const FAILURE: unique symbol = Symbol.for("typed-endpoints.failure") as never;

/** Property that marks a `Success`, shared by every copy of this module. */
const SUCCESS: unique symbol = Symbol.for("typed-endpoints.success") as never;

/** Property that marks a `Reply`, shared by every copy of this module. */
const REPLY: unique symbol = Symbol.for("typed-endpoints.reply") as never;

/** Path parameters as a router hands them over. */
export type RawParams = Readonly<
  Record<string, string | readonly string[] | undefined>
>;

/**
 * How to read a request out of what a framework passes to a handler.
 *
 * `TContext` is the first argument, which the endpoint's own handler
 * receives too. `TRest` are further arguments of the framework's handler
 * signature (plain fetch handlers pass the path parameters in a second
 * argument).
 */
export interface RequestAccess<TContext, TRest extends unknown[] = []> {
  /** The standard request. */
  readonly request: (context: TContext, ...rest: TRest) => Request;
  /** The path parameters the router extracted. May be a promise. */
  readonly params: (
    context: TContext,
    ...rest: TRest
  ) => RawParams | undefined | Promise<RawParams | undefined>;
}

/** A method definition with its handler, for context type `TContext`. */
export interface HandlerMethodDef<
  TContext,
  TBodySchema extends z.ZodType | undefined = undefined,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TResponseSchema extends z.ZodType | undefined = z.ZodType | undefined,
  TResponses extends ResponsesDef | undefined = ResponsesDef | undefined,
  TResponseHeaders extends z.ZodType | undefined = z.ZodType | undefined,
  THeadersSchema extends z.ZodType | undefined = z.ZodType | undefined,
  // deno-lint-ignore no-explicit-any
  TPolicy extends EndpointPolicy<TContext, any, any> | undefined =
    // deno-lint-ignore no-explicit-any
    | EndpointPolicy<TContext, any, any>
    | undefined,
  TAuthorized = undefined,
> extends
  ApiMethodDef<
    TBodySchema,
    TQuerySchema,
    TParamsSchema,
    TResponseSchema,
    TResponses,
    TResponseHeaders,
    THeadersSchema
  > {
  /**
   * Optional pre-body authentication and post-Zod capability policy.
   */
  readonly policy?: TPolicy | undefined;
  /**
   * Optional endpoint-local post-Zod authorization step receiving the base
   * capability from `policy` and the validated `{ body, query, params, headers }`.
   * May narrow/mint a capability witness or return `refusePolicy(...)`.
   */
  readonly authorize?:
    | ((
      capability: ResolvedCapability<TPolicy, undefined>,
      validated: ValidatedRequest<
        TBodySchema extends z.ZodType ? z.infer<TBodySchema> : unknown,
        TQuerySchema extends z.ZodType ? z.infer<TQuerySchema> : unknown,
        TParamsSchema extends z.ZodType ? z.infer<TParamsSchema> : unknown,
        THeadersSchema extends z.ZodType ? z.infer<THeadersSchema> : unknown
      >,
      context: TContext,
    ) => TAuthorized)
    | undefined;
  /**
   * Handles the request. Receives the framework's context, the validated
   * body, query, path parameters and headers, and any capability witness
   * established by `policy` / `authorize`.
   *
   * Returns either:
   *
   * - a value of the `response` schema's input type. It is parsed with the
   *   schema, cut down to what the request asked for where the schema has
   *   `projection()` or `expansion()` places, and sent as JSON with the
   *   method's `status`, 200 by default. A value the schema rejects is a
   *   server error: the client gets 500 and the issues are logged.
   * - nothing, when the method has no `response` schema: the answer is
   *   the method's `status` without a body, 204 by default. Such a handler
   *   may fall off its end after an `ok()` or `fail()` on another path,
   *   also under `noImplicitReturns` (see `Answer`).
   * - `ok(status, body)` for a success the method declares in `responses`
   *   besides its own: a 201 next to the 200 of `response`, for an
   *   upsert. Typed, parsed and sent as `fail()` below.
   * - `fail(status, body)` for an error response the method declares in
   *   `responses`. The body is typed by the schema declared for that
   *   status, parsed with it, and sent as JSON with that status. A body
   *   the schema rejects is a server error, as above.
   * - a `Response`, which is sent as it is and not checked. For other
   *   status codes, headers, or bodies that are not JSON.
   */
  readonly handler: (
    context: TContext,
    validated:
      & ValidatedRequest<
        TBodySchema extends z.ZodType ? z.infer<TBodySchema> : unknown,
        TQuerySchema extends z.ZodType ? z.infer<TQuerySchema> : unknown,
        TParamsSchema extends z.ZodType ? z.infer<TParamsSchema> : unknown,
        THeadersSchema extends z.ZodType ? z.infer<THeadersSchema> : unknown
      >
      & DeclaredAnswers<TResponses>,
    capability: ResolvedCapability<TPolicy, TAuthorized>,
  ) =>
    | HandlerResult<TResponseSchema, TResponses, TResponseHeaders>
    | Promise<HandlerResult<TResponseSchema, TResponses, TResponseHeaders>>;
}

/**
 * What a handler may return: a `Response`; when the method declares a
 * `response` schema, a value of that schema's input type, else nothing;
 * for each success it declares in `responses`, an `ok()` with a body of
 * that status's schema; and, for each error status it declares there, a
 * `fail()` with a body of that status's schema.
 */
export type HandlerResult<
  TResponseSchema,
  TResponses = undefined,
  TResponseHeaders = undefined,
> =
  | Response
  | OwnSuccess<TResponseSchema, TResponseHeaders>
  | DeclaredSuccess<TResponses>
  | DeclaredFailure<TResponses>;

/**
 * The success of `response` as a handler returns it: a value of the
 * response schema's input type, or nothing without a response schema;
 * with declared `responseHeaders`, the same in `withHeaders()`, which a
 * required header makes the only way.
 */
export type OwnSuccess<TResponseSchema, TResponseHeaders> =
  | ([TResponseHeaders] extends [z.ZodType] ? Reply<
      ReadonlyDeep<
        TResponseSchema extends z.ZodType ? z.input<TResponseSchema>
          : undefined
      >,
      ReadonlyDeep<HeadersOf<TResponseHeaders>>
    >
    : never)
  | (HeadersOf<TResponseHeaders> extends infer H
    ? undefined extends H ? Plain<TResponseSchema> : never
    : never);

/** A returned value of the response schema, or nothing without one. */
type Plain<TResponseSchema> = TResponseSchema extends z.ZodType
  ? z.input<TResponseSchema>
  : void;

/**
 * The success of `response` with its headers, as a handler returns it.
 * Made by `withHeaders()`.
 */
export class Reply<TBody = unknown, THeaders = unknown> {
  /** Marks the value across copies of this module. */
  readonly [REPLY] = true;

  /**
   * Create the reply. Use `withHeaders()`.
   *
   * @param body The response body.
   * @param headers The headers, by lower-case name.
   */
  constructor(
    /** The response body. */
    readonly body: TBody,
    /** The headers, by lower-case name. */
    readonly headers: THeaders,
  ) {}
}

/**
 * Answer with the success of `response` and the headers the endpoint
 * declares for it in `responseHeaders`.
 *
 * ```ts
 * POST: endpoint({
 *   body: NoteBody,
 *   response: Note,
 *   status: 201,
 *   responseHeaders: z.object({ location: z.string() }),
 *   handler: (_ctx, { body }) => {
 *     const note = create(body);
 *     return withHeaders(note, { location: `/api/notes/${note.id}` });
 *   },
 * })
 * ```
 *
 * The headers have to fit the schema, and a required one has to be there:
 * compile errors otherwise. Body and headers are parsed before they are
 * sent; each header is written as text.
 *
 * @param body The value, of the response schema.
 * @param headers The headers, by lower-case name.
 */
export function withHeaders<const TBody, const THeaders>(
  body: TBody,
  headers: THeaders,
): Reply<TBody, THeaders> {
  return new Reply(body, headers);
}

/**
 * A declared success other than the method's own, as a handler returns
 * it. Made by `ok()`.
 */
export class Success<
  TStatus extends number = number,
  TBody = unknown,
  THeaders = unknown,
> {
  /** Marks the value across copies of this module. */
  readonly [SUCCESS] = true;

  /**
   * Create the success. Use `ok()`.
   *
   * @param status The HTTP status.
   * @param body The response body.
   * @param headers The headers, by lower-case name.
   */
  constructor(
    /** The HTTP status. */
    readonly status: TStatus,
    /** The response body. */
    readonly body: TBody,
    /** The headers, by lower-case name. */
    readonly headers: THeaders,
  ) {}
}

/**
 * Answer with a success the endpoint declares in `responses`, besides the
 * one a returned value is answered with.
 *
 * ```ts
 * PUT: endpoint({
 *   params: z.object({ id: z.string() }),
 *   body: NoteBody,
 *   response: Note,               // 200: the note was replaced
 *   responses: { 201: Note },     // 201: the note was created
 *   handler: (_ctx, { params, body }) => {
 *     const created = !notes.has(params.id);
 *     const note = save(params.id, body);
 *     return created ? ok(201, note) : note;
 *   },
 * })
 * ```
 *
 * The status has to be a success (200 to 203) the endpoint declares in
 * `responses`, and the body has to fit the schema declared for it: both
 * are compile errors otherwise. The body is parsed with that schema before
 * it is sent. Headers declared for the status (`{ schema, headers }`) are
 * the third argument, checked and parsed the same way.
 *
 * @param status A success status the endpoint declares in `responses`.
 * @param body The body, of the schema declared for the status.
 * @param headers The headers declared for the status, by lower-case name.
 */
export function ok<
  const TStatus extends number,
  const TBody,
  const THeaders = undefined,
>(
  status: TStatus,
  body: TBody,
  headers?: THeaders,
): Answer<Success<TStatus, TBody, THeaders>> {
  return new Success(status, body, headers) as Answer<
    Success<TStatus, TBody, THeaders>
  >;
}

/** The `ok()` values a handler may return, given its `responses`. */
export type DeclaredSuccess<TResponses> = TResponses extends ResponsesDef ? {
    [S in DeclaredSuccessStatus<TResponses>]: Success<
      S,
      ReadonlyDeep<z.input<DeclaredResponse<TResponses, S>>>,
      ReadonlyDeep<HeadersOf<DeclaredHeaders<TResponses, S>>>
    >;
  }[DeclaredSuccessStatus<TResponses>]
  : never;

/**
 * What a handler is given to answer with a response its endpoint declares
 * in `responses`: `fail()` and `ok()`, which take only a status the
 * endpoint declares, with a body and headers of the schemas declared for
 * it. They are the exported `fail()` and `ok()`, typed for the endpoint:
 * the compiler checks the call, where it checks the exported ones only by
 * what the handler returns, and reports a mistake on the handler.
 *
 * @example
 * ```ts ignore
 * handler: (_ctx, { params, fail }) => {
 *   const note = notes.get(params.id);
 *   // An error here names the status or the member that is wrong.
 *   if (!note) return fail(404, { missing: params.id });
 *   return note;
 * }
 * ```
 */
export interface DeclaredAnswers<TResponses> {
  /** `fail()` with a status from 400 the endpoint declares. */
  readonly fail: DeclaredFail<TResponses>;
  /** `ok()` with a success from 200 to 203 the endpoint declares. */
  readonly ok: DeclaredOk<TResponses>;
}

/**
 * The headers argument of an answer, for the header schema it declares:
 * optional when no header in it is required, and left out without one.
 */
type HeadersArgument<THeaders> = undefined extends HeadersOf<THeaders>
  ? [headers?: ReadonlyDeep<HeadersOf<THeaders>>]
  : [headers: ReadonlyDeep<HeadersOf<THeaders>>];

/** The body of the answer of status `S`, as a handler gives it. */
type BodyOf<TResponses, S> = ReadonlyDeep<
  z.input<DeclaredResponse<TResponses, S>>
>;

/** The headers of the answer of status `S`, as a handler gives them. */
type HeadersOfStatus<TResponses, S> = ReadonlyDeep<
  HeadersOf<DeclaredHeaders<TResponses, S>>
>;

/**
 * `fail()` for the error statuses of `TResponses`. The answer is one
 * `Failure` per status, so that a call the compiler refuses (and reports)
 * still gives an answer the handler may return: the mistake is reported
 * once, at the call.
 */
export type DeclaredFail<TResponses> = <
  // As `Extract`: the compiler then names the statuses in its message
  // ("not assignable to parameter of type '404 | 409'"), not the alias.
  const TStatus extends Extract<keyof TResponses, ErrorStatus<TResponses>>,
>(
  status: TStatus,
  body: BodyOf<TResponses, TStatus>,
  ...headers: HeadersArgument<DeclaredHeaders<TResponses, TStatus>>
) => Answer<
  TStatus extends unknown ? Failure<
      TStatus,
      BodyOf<TResponses, TStatus>,
      HeadersOfStatus<TResponses, TStatus>
    >
    : never
>;

/** `ok()` for the declared successes of `TResponses`. */
export type DeclaredOk<TResponses> = <
  const TStatus extends Extract<
    keyof TResponses,
    DeclaredSuccessStatus<TResponses>
  >,
>(
  status: TStatus,
  body: BodyOf<TResponses, TStatus>,
  ...headers: HeadersArgument<DeclaredHeaders<TResponses, TStatus>>
) => Answer<
  TStatus extends unknown ? Success<
      TStatus,
      BodyOf<TResponses, TStatus>,
      HeadersOfStatus<TResponses, TStatus>
    >
    : never
>;

/** A declared error response, as a handler returns it. Made by `fail()`. */
export class Failure<
  TStatus extends number = number,
  TBody = unknown,
  THeaders = unknown,
> {
  /** Marks the value across copies of this module. */
  readonly [FAILURE] = true;

  /**
   * Create the failure. Use `fail()`.
   *
   * @param status The HTTP status.
   * @param body The response body.
   * @param headers The headers, by lower-case name.
   */
  constructor(
    /** The HTTP status. */
    readonly status: TStatus,
    /** The response body. */
    readonly body: TBody,
    /** The headers, by lower-case name. */
    readonly headers: THeaders,
  ) {}
}

/**
 * Answer with an error response the endpoint declares.
 *
 * ```ts
 * GET: endpoint({
 *   params: z.object({ id: z.string() }),
 *   response: Item,
 *   responses: { 404: NotFound },
 *   handler: (_ctx, { params }) =>
 *     items.get(params.id) ??
 *       fail(404, { error: "not_found", id: params.id }),
 * })
 * ```
 *
 * The status has to be one the endpoint declares, and the body has to fit
 * the schema declared for it: both are compile errors otherwise. The body
 * is parsed with that schema before it is sent.
 *
 * Headers declared for the status (`{ schema, headers }`) are the third
 * argument, checked and parsed the same way.
 *
 * @param status A status the endpoint declares in `responses`.
 * @param body The body, of the schema declared for the status.
 * @param headers The headers declared for the status, by lower-case name.
 */
export function fail<
  const TStatus extends number,
  const TBody,
  const THeaders = undefined,
>(
  status: TStatus,
  body: TBody,
  headers?: THeaders,
): Answer<Failure<TStatus, TBody, THeaders>> {
  return new Failure(status, body, headers) as Answer<
    Failure<TStatus, TBody, THeaders>
  >;
}

/**
 * What `ok()` and `fail()` return: the answer, typed as also `void`.
 *
 * `void` is there for `noImplicitReturns`. A handler that returns a
 * failure on one path and falls off its end on another is inferred to
 * return `Failure | undefined`, which TypeScript refuses under that option
 * (TS7030) unless the inferred type contains `void`. With it, the handler
 * needs no `return;` on its happy path.
 *
 * An answer typed `void` would also pass where a handler may return
 * nothing (an endpoint without `response`), whatever its status: there,
 * `endpoint()` checks the answers of the handler itself
 * (`UndeclaredAnswer`).
 */
export type Answer<T> = T & void;

/**
 * The `ok()` and `fail()` a handler returns that its endpoint does not
 * declare, for an endpoint without `response`: the one case where the
 * return type of the handler cannot refuse them (see `Answer`). `never`
 * when there are none, and for an endpoint with a `response`, whose
 * handler's return type refuses them.
 */
export type UndeclaredAnswer<THandler, TResponseSchema, TResponses> =
  TResponseSchema extends z.ZodType ? never
    : THandler extends (...args: never[]) => infer R ? Exclude<
        AnswerOf<Awaited<R>>,
        DeclaredSuccess<TResponses> | DeclaredFailure<TResponses>
      >
    : never;

/** The `ok()` and `fail()` values among what a handler returns. */
type AnswerOf<T> = T extends Failure<infer S, infer B, infer H>
  ? Failure<S, B, H>
  : T extends Success<infer S, infer B, infer H> ? Success<S, B, H>
  : never;

/**
 * The arguments `endpoint()` takes after the definition: none, or, when
 * the handler returns an answer its endpoint does not declare, that answer.
 * The compiler then says "Arguments for the rest parameter
 * 'answerTheEndpointDoesNotDeclare' were not provided", and hovering the
 * call shows the answer.
 */
export type CheckAnswers<THandler, TResponseSchema, TResponses> =
  [UndeclaredAnswer<THandler, TResponseSchema, TResponses>] extends [never] ? []
    : [answer: UndeclaredAnswer<THandler, TResponseSchema, TResponses>];

/** The `fail()` values a handler may return, given its `responses`. */
export type DeclaredFailure<TResponses> = TResponses extends ResponsesDef ? {
    [S in ErrorStatus<TResponses>]: Failure<
      S,
      ReadonlyDeep<z.input<DeclaredResponse<TResponses, S>>>,
      ReadonlyDeep<HeadersOf<DeclaredHeaders<TResponses, S>>>
    >;
  }[ErrorStatus<TResponses>]
  : never;

/**
 * A streaming, multipart, or raw-response method definition with its handler,
 * for context type `TContext`.
 *
 * Stage 1 (`policy.authenticate`) runs before touching the request body;
 * Stage 2 validates `query`, `params`, and `headers` while leaving
 * `request.body` unconsumed; Stage 3 runs `policy` authorizers and `authorize`,
 * passing the capability witness as the 3rd handler argument.
 */
export interface HandlerStreamMethodDef<
  TContext,
  TBodySchema extends z.ZodType | undefined = undefined,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TResponseSchema extends z.ZodType | undefined = z.ZodType | undefined,
  TResponses extends ResponsesDef | undefined = ResponsesDef | undefined,
  TResponseHeaders extends z.ZodType | undefined = z.ZodType | undefined,
  THeadersSchema extends z.ZodType | undefined = z.ZodType | undefined,
  // deno-lint-ignore no-explicit-any
  TPolicy extends EndpointPolicy<TContext, any, any> | undefined =
    // deno-lint-ignore no-explicit-any
    | EndpointPolicy<TContext, any, any>
    | undefined,
  TAuthorized = undefined,
> extends
  StreamMethodDef<
    TBodySchema,
    TQuerySchema,
    TParamsSchema,
    TResponseSchema,
    TResponses,
    TResponseHeaders,
    THeadersSchema
  > {
  /** Optional pre-stream authentication and post-Zod capability policy. */
  readonly policy?: TPolicy | undefined;
  /** Optional endpoint-local post-Zod authorization step (receives validated `{ query, params, headers }`). */
  readonly authorize?:
    | ((
      capability: ResolvedCapability<TPolicy, undefined>,
      validated: {
        readonly query: TQuerySchema extends z.ZodType ? z.infer<TQuerySchema>
          : unknown;
        readonly params: TParamsSchema extends z.ZodType
          ? z.infer<TParamsSchema>
          : unknown;
        readonly headers: THeadersSchema extends z.ZodType
          ? z.infer<THeadersSchema>
          : unknown;
      },
      context: TContext,
    ) => TAuthorized)
    | undefined;
  /**
   * Handles the request without pre-consuming `request.body`.
   * May return a raw `Response` (e.g. streaming bytes, `304`, multipart result),
   * a typed value when `response` is declared, or `ok()` / `fail()` for
   * statuses declared in `responses`.
   */
  readonly handler: (
    context: TContext,
    validated:
      & {
        readonly query: TQuerySchema extends z.ZodType ? z.infer<TQuerySchema>
          : unknown;
        readonly params: TParamsSchema extends z.ZodType
          ? z.infer<TParamsSchema>
          : unknown;
        readonly headers: THeadersSchema extends z.ZodType
          ? z.infer<THeadersSchema>
          : unknown;
      }
      & DeclaredAnswers<TResponses>,
    capability: ResolvedCapability<TPolicy, TAuthorized>,
  ) =>
    | HandlerResult<TResponseSchema, TResponses, TResponseHeaders>
    | Promise<HandlerResult<TResponseSchema, TResponses, TResponseHeaders>>;
}

/** An SSE method definition with its generator, for context `TContext`. */
export interface HandlerSseMethodDef<
  TContext,
  TQuerySchema extends z.ZodType | undefined = undefined,
  TParamsSchema extends z.ZodType | undefined = undefined,
  TEvents extends SseEventDef = SseEventDef,
  THeadersSchema extends z.ZodType | undefined = z.ZodType | undefined,
  // deno-lint-ignore no-explicit-any
  TPolicy extends EndpointPolicy<TContext, any, any> | undefined =
    // deno-lint-ignore no-explicit-any
    | EndpointPolicy<TContext, any, any>
    | undefined,
  TAuthorized = undefined,
> extends SseMethodDef<TQuerySchema, TParamsSchema, TEvents, THeadersSchema> {
  /** Optional pre-stream authentication and post-Zod capability policy. */
  readonly policy?: TPolicy | undefined;
  /** Optional post-Zod scope authorization for SSE connections. */
  readonly authorize?:
    | ((
      capability: ResolvedCapability<TPolicy, undefined>,
      validated: {
        query: TQuerySchema extends z.ZodType ? z.infer<TQuerySchema> : unknown;
        params: TParamsSchema extends z.ZodType ? z.infer<TParamsSchema>
          : unknown;
        headers: THeadersSchema extends z.ZodType ? z.infer<THeadersSchema>
          : unknown;
      },
      context: TContext,
    ) => TAuthorized)
    | undefined;
  /**
   * Produces the events. Receives the framework's context, the validated
   * query and path parameters with the id of the last event the client
   * saw, a signal that aborts when the client disconnects or the response
   * body is cancelled, and any capability established by `policy`/`authorize`.
   *
   * Each yielded event is parsed with the schema of its name before it is
   * sent. An event the schema rejects, an event the endpoint does not
   * declare, and an exception all end the stream as a failure: a comment
   * line (`: error`) is written before the stream closes, so the client
   * can tell a failure from the end of the events. The cause is logged.
   */
  readonly handler: (
    context: TContext,
    validated: {
      query: TQuerySchema extends z.ZodType ? z.infer<TQuerySchema> : unknown;
      params: TParamsSchema extends z.ZodType ? z.infer<TParamsSchema>
        : unknown;
      /** The request headers, parsed by the `headers` schema. */
      headers: THeadersSchema extends z.ZodType ? z.infer<THeadersSchema>
        : unknown;
      /**
       * The `Last-Event-ID` header: the id of the last event the client
       * received before it reconnected. `undefined` on a first connection.
       */
      lastEventId: string | undefined;
    },
    signal: AbortSignal,
    capability: ResolvedCapability<TPolicy, TAuthorized>,
  ) => AsyncGenerator<SseEvent<TEvents>, void, unknown>;
}

/**
 * The method definitions of a route without their handlers, with the schema
 * types as written. Tooling reads the schemas from here at runtime; protocol
 * composition (`fromEndpoint()`) reads their types.
 */
export type ApiDefOf<TDef> = {
  readonly [M in keyof TDef]: Omit<TDef[M], "handler" | "authorize">;
};

/** A handler in a framework's signature. */
export type RouteHandler<
  TContext,
  TRest extends unknown[] = [],
> = (context: TContext, ...rest: TRest) => Promise<Response>;

/** What `buildHandlers()` returns: one handler per defined method. */
export type Handlers<TContext, TDef, TRest extends unknown[] = []> =
  & { [M in keyof TDef]: RouteHandler<TContext, TRest> }
  & { __apiDef: ApiDefOf<TDef> };

/** Options of `buildHandlers()`. */
export interface BuildHandlersOptions {
  /**
   * Attach `__apiDef` as a non-enumerable property. For routers that
   * reject or iterate unknown keys of a route object. Default: false.
   */
  readonly hiddenApiDef?: boolean | undefined;
}

function isFailure(value: unknown): value is Failure {
  return typeof value === "object" && value !== null && FAILURE in value;
}

function isSuccess(value: unknown): value is Success {
  return typeof value === "object" && value !== null && SUCCESS in value;
}

function isReply(value: unknown): value is Reply {
  return typeof value === "object" && value !== null && REPLY in value;
}

/**
 * The headers of an answer as they are sent: parsed with the schema the
 * endpoint declares for them, each value written as text. A string is
 * sent as it is, a number or a boolean as JavaScript writes it, and a
 * header left out is not sent. Headers given without a schema, headers the
 * schema rejects, a value of another kind (a list, an object, null), and
 * text a header cannot carry are a server error: the 500 to answer with,
 * the reason logged.
 *
 * A `content-type` replaces `application/json`, and is a JSON media type
 * (`application/problem+json`): the body is JSON whatever a header says.
 *
 * A header carries visible ASCII, with tab and space between (RFC 9110,
 * 5.5: a field value has no leading or trailing whitespace, and a client
 * strips it, as fetch does). RFC 9110 also lets the bytes 0x80 to 0xFF
 * through, as opaque data with no charset: a client cannot read them as
 * text, so they are refused like a line break. A value that needs other
 * characters is encoded by the handler (a URI by percent encoding, a
 * parameter by RFC 8187).
 */
/** Pre-compiled header validator with cached input optionality. */
interface CompiledHeadersPlan {
  readonly parse: FastSafeParse<unknown>;
  readonly optional: boolean;
}

/** Pre-compiled declared response entry (`ok()` / `fail()`). */
interface CompiledDeclaredPlan {
  readonly parse: FastSafeParse<unknown>;
  readonly headers?: CompiledHeadersPlan | undefined;
}

/** Per-method REST / stream execution plan, initialized lazily on first request. */
interface CompiledRestPlan {
  readonly request: PreparedRequestValidation;
  readonly response?: FastSafeParse<unknown> | undefined;
  readonly responseHasDependent: boolean;
  readonly responseHeaders?: CompiledHeadersPlan | undefined;
  readonly declared?: ReadonlyMap<number, CompiledDeclaredPlan> | undefined;
}

/** Per-method SSE execution plan, initialized lazily on first request. */
interface CompiledSsePlan {
  readonly request: PreparedRequestValidation;
  readonly events: ReadonlyMap<string, FastSafeParse<unknown>>;
}

function buildHeadersPlan(
  schema: z.ZodType | undefined,
): CompiledHeadersPlan | undefined {
  if (schema === undefined) return undefined;
  return {
    parse: compileSchema(schema),
    optional: isOptionalField(schema, "input"),
  };
}

function buildRestPlan(def: {
  readonly body?: z.ZodType | undefined;
  readonly query?: z.ZodType | undefined;
  readonly params?: z.ZodType | undefined;
  readonly headers?: z.ZodType | undefined;
  readonly response?: z.ZodType | undefined;
  readonly responseHeaders?: z.ZodType | undefined;
  readonly responses?: ResponsesDef | undefined;
}): CompiledRestPlan {
  let declared: Map<number, CompiledDeclaredPlan> | undefined;
  if (def.responses) {
    declared = new Map();
    for (const [rawStatus, entry] of Object.entries(def.responses)) {
      const status = Number(rawStatus);
      const schema = "schema" in entry ? entry.schema : entry;
      const headers = "schema" in entry
        ? buildHeadersPlan(entry.headers)
        : undefined;
      declared.set(status, { parse: compileSchema(schema), headers });
    }
  }
  return {
    request: prepareRequestValidation(def),
    response: def.response ? compileSchema(def.response) : undefined,
    responseHasDependent: def.response
      ? hasDependentRules(def.response)
      : false,
    responseHeaders: buildHeadersPlan(def.responseHeaders),
    declared,
  };
}

function buildSsePlan(def: {
  readonly query?: z.ZodType | undefined;
  readonly params?: z.ZodType | undefined;
  readonly headers?: z.ZodType | undefined;
  readonly events: SseEventDef;
}): CompiledSsePlan {
  const events = new Map<string, FastSafeParse<unknown>>();
  for (const [name, schema] of Object.entries(def.events)) {
    events.set(name, compileSchema(schema));
  }
  return {
    request: prepareRequestValidation({
      query: def.query,
      params: def.params,
      headers: def.headers,
    }),
    events,
  };
}

/** Format `METHOD /pathname` lazily for error logs (never allocated on happy paths). */
function whereOf(method: string, url: string): string {
  try {
    return `${method} ${new URL(url).pathname}`;
  } catch {
    return `${method} ${url}`;
  }
}

function headersOf(
  where: () => string,
  status: number,
  plan: CompiledHeadersPlan | undefined,
  given: unknown,
): Record<string, string> | Response {
  if (plan === undefined) {
    if (given === undefined) return {};
    console.error(
      `${where()}: the handler answered ${status} with headers, which the endpoint does not declare for it`,
    );
    return jsonError("Internal Server Error", 500);
  }
  // Headers left out are no headers, unless the schema says what that is
  // (`.optional()`, `.default()`).
  const parsed = plan.parse(
    given === undefined && !plan.optional ? {} : given,
  );
  if (!parsed.success) {
    console.error(
      `${where()}: the handler answered ${status} with headers that do not match the schema declared for them:`,
      parsed.error.issues,
    );
    return jsonError("Internal Server Error", 500);
  }
  const written: Record<string, string> = {};
  // A header schema may admit no headers at all (`.optional()`,
  // `.nullable()`).
  for (const [name, value] of Object.entries(parsed.data ?? {})) {
    if (value === undefined) continue;
    const text = headerText(value);
    if (text === undefined) {
      console.error(
        `${where()}: the header ${name} of the ${status} answer cannot be sent:`,
        value,
      );
      return jsonError("Internal Server Error", 500);
    }
    written[name] = text;
  }
  // The body is JSON: a Content-Type the handler gives says which JSON.
  const contentType = written["content-type"];
  if (contentType !== undefined && !isJsonMediaType(contentType)) {
    console.error(
      `${where()}: the ${status} answer has a JSON body, and its content-type is ${contentType}; a body of another media type is sent as a Response`,
    );
    return jsonError("Internal Server Error", 500);
  }
  return written;
}

/**
 * What a header value carries as text: visible ASCII, with tab and space
 * between, or nothing.
 */
const HEADER_TEXT = /^(?:[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?)?$/;

/** A header's value as text; `undefined` when it has none to send. */
function headerText(value: unknown): string | undefined {
  const text = typeof value === "string"
    ? value
    : typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : undefined;
  return text !== undefined && HEADER_TEXT.test(text) ? text : undefined;
}

/**
 * The response for an `ok()` or a `fail()` a handler returned: the body
 * parsed by the schema declared for the status, as JSON with that status.
 * A status the endpoint does not declare for its kind (a success from
 * `ok()`, an error from `fail()`) is a server error, as is a body the
 * schema rejects.
 */
function respondWithDeclared(
  method: string,
  request: Request,
  plan: CompiledRestPlan,
  answer: Success | Failure,
): Response {
  const where = () => whereOf(method, request.url);
  const [verb, fits] = isSuccess(answer)
    ? ["answered", isBodySuccess(answer.status)]
    : ["failed", answer.status >= 400];
  const declared = fits ? plan.declared?.get(answer.status) : undefined;
  if (!declared) {
    console.error(
      `${where()}: the handler ${verb} with status ${answer.status}, which the endpoint does not declare in \`responses\``,
    );
    return jsonError("Internal Server Error", 500);
  }
  const parsed = declared.parse(answer.body);
  if (!parsed.success) {
    console.error(
      `${where()}: the handler ${verb} with a body that does not match the schema declared for ${answer.status}:`,
      parsed.error.issues,
    );
    return jsonError("Internal Server Error", 500);
  }
  const headers = headersOf(
    where,
    answer.status,
    declared.headers,
    answer.headers,
  );
  if (headers instanceof Response) return headers;
  return new Response(JSON.stringify(parsed.data), {
    status: answer.status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Whether a status is a success with a body: 200 to 203. */
function isBodySuccess(status: number): boolean {
  return status >= 200 && status <= 203;
}

/** JSON error response */
function jsonError(error: string, status: number): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The answer to a request that failed validation: 400, or 415 for a body
 * that is not JSON. The body names the part that failed and each issue.
 */
function invalidRequest(failure: ValidationError): Response {
  return new Response(
    JSON.stringify({
      error: failure.error,
      in: failure.type,
      issues: failure.issues,
    }),
    {
      status: failure.type === "content-type" ? 415 : 400,
      headers: { "Content-Type": "application/json" },
    },
  );
}

/** One event in `text/event-stream` framing. */
function formatSseEvent<TEvents extends SseEventDef>(
  event: SseEvent<TEvents>,
): string {
  let message = "";
  if (event.event) {
    message += `event: ${String(event.event)}\n`;
  }
  // An empty id is meaningful: it resets the client's last event ID.
  if (event.id !== undefined) {
    message += `id: ${event.id}\n`;
  }
  if (event.retry !== undefined) {
    message += `retry: ${event.retry}\n`;
  }
  return message + `data: ${JSON.stringify(event.data)}\n\n`;
}

/** What `createSseResponse()` needs to know about the endpoint. */
interface SseStreamOptions {
  /** Compiled data parser of each event, by event name. */
  readonly events: ReadonlyMap<string, FastSafeParse<unknown>>;
  /** Milliseconds without an event after which a comment is sent. */
  readonly keepAlive?: number | undefined;
  /** Method and path, computed lazily for error logs. */
  readonly where: () => string;
}

/** A comment line: ignored by clients, seen by intermediaries. */
const KEEP_ALIVE = ": keep-alive\n\n";

/**
 * The comment written before a stream is closed because its handler
 * failed. The client of this library reads it as a failure; any other
 * event-stream client ignores it.
 */
const STREAM_FAILED = `${SSE_FAILURE_COMMENT}\n\n`;

/**
 * Create SSE response from async generator.
 *
 * The generator is advanced only when the consumer reads, and it stops
 * when the response body is cancelled or `abort` fires, whichever is first:
 * the handler's signal aborts and its `finally` blocks run.
 *
 * Each event is parsed with its schema before it is sent. A handler that
 * throws, or yields an event its endpoint does not declare or its schema
 * rejects, fails the stream: the events sent so far stay sent, a comment
 * that says so is written, and the stream closes.
 *
 * The stream is closed, not errored: a response body that errors resets
 * the connection and can drop events that were sent just before it.
 */
function createSseResponse<TEvents extends SseEventDef>(
  generator: AsyncGenerator<SseEvent<TEvents>, void, unknown>,
  abort: AbortController,
  options: SseStreamOptions,
): Response {
  const encoder = new TextEncoder();
  const { signal } = abort;
  let finished = false;
  // The step of the generator that is under way. It outlives a `pull`
  // that sent a keep-alive instead of an event.
  let pending: Promise<IteratorResult<SseEvent<TEvents>, void>> | undefined;

  // Ends the generator once. A handler that throws while it winds down has
  // nowhere to report to, so the error is logged.
  const finish = () => {
    if (finished) return;
    finished = true;
    generator.return(undefined).catch((error) => {
      console.error(`${options.where()}: SSE stream error:`, error);
    });
  };

  /** The event as it goes on the wire, its data parsed by its schema. */
  const checked = (event: SseEvent<TEvents>): string => {
    const name = String(event.event);
    const parse = options.events.get(name);
    if (!parse) {
      throw new Error(
        `the handler yielded the event "${name}", which the endpoint does not declare`,
      );
    }
    const parsed = parse(event.data);
    if (!parsed.success) {
      throw new Error(
        `the handler yielded an event "${name}" whose data does not match its schema: ${parsed.error.message}`,
      );
    }
    return formatSseEvent({ ...event, data: parsed.data });
  };

  /** Resolves to `"idle"` after the keep-alive interval; can be cleared. */
  const idle = (): { promise: Promise<"idle">; clear: () => void } => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return {
      promise: new Promise((resolve) => {
        timer = setTimeout(() => resolve("idle"), options.keepAlive);
      }),
      clear: () => clearTimeout(timer),
    };
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (signal.aborted) {
          finish();
          controller.close();
          return;
        }

        pending ??= generator.next();
        let next: IteratorResult<SseEvent<TEvents>, void>;
        if (options.keepAlive === undefined) {
          next = await pending;
        } else {
          const timer = idle();
          const first = await Promise.race([pending, timer.promise]);
          timer.clear();
          if (first === "idle") {
            // Nothing to send yet: a comment answers this read, and the
            // next read waits for the same step of the generator.
            if (!finished) controller.enqueue(encoder.encode(KEEP_ALIVE));
            return;
          }
          next = first;
        }
        pending = undefined;

        // The body was cancelled while the handler was working.
        if (finished) return;
        if (next.done || signal.aborted) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(checked(next.value)));
      } catch (error) {
        if (finished) return;
        if (signal.aborted) {
          finished = true;
          controller.close();
          return;
        }
        console.error(`${options.where()}: SSE stream error:`, error);
        // The handler may still be running (an event it yielded was
        // rejected): stop it, then end the stream as a failure.
        abort.abort();
        finish();
        controller.enqueue(encoder.encode(STREAM_FAILED));
        controller.close();
      }
    },
    cancel() {
      abort.abort();
      finish();
    },
    // Nothing is produced ahead of the consumer.
  }, { highWaterMark: 0 });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    },
  });
}

/** Check if a definition is an SSE endpoint */
function isSseEndpoint(def: unknown): boolean {
  return typeof def === "object" && def !== null && "events" in def;
}

/** Check if a definition is a streaming / raw-body endpoint */
export function isStreamEndpoint(def: unknown): boolean {
  return typeof def === "object" && def !== null &&
    (def as { readonly stream?: unknown }).stream === true;
}

/**
 * The response for a value a handler returned: parsed by the response
 * schema, reduced by its request-dependent rules, as JSON.
 */
function respondWith(
  method: string,
  request: Request,
  def: {
    readonly response?: z.ZodType | undefined;
    readonly status?: SuccessStatus | undefined;
  },
  plan: CompiledRestPlan,
  returned: unknown,
  validated: { readonly query: unknown },
): Response {
  const where = () => whereOf(method, request.url);
  const status = def.status ?? (def.response ? 200 : 204);
  const [value, given] = isReply(returned)
    ? [returned.body, returned.headers]
    : [returned, undefined];
  const headers = headersOf(where, status, plan.responseHeaders, given);
  if (headers instanceof Response) return headers;
  let body = value;
  if (plan.response) {
    const parsed = plan.response(value);
    if (!parsed.success) {
      // The handler broke the endpoint's contract. That is a bug on the
      // server; the details are for its log, not for the client.
      console.error(
        `${where()}: the handler returned a value that does not match the response schema:`,
        parsed.error.issues,
      );
      return jsonError("Internal Server Error", 500);
    }
    body = plan.responseHasDependent
      ? applyDependentResponse(def.response, parsed.data, validated.query)
      : parsed.data;
  }
  if (body === undefined) {
    return new Response(null, { status: def.status ?? 204, headers });
  }
  if (def.status === 204) {
    console.error(
      `${where()}: the handler returned a value, and a 204 has no body`,
    );
    return jsonError("Internal Server Error", 500);
  }
  return new Response(JSON.stringify(body), {
    status: def.status ?? 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

const SUCCESS_STATUSES: readonly number[] = [
  200,
  201,
  202,
  203,
  204,
] satisfies SuccessStatus[];

/**
 * Refuses a `status` that is not a success a value can be sent with, when
 * the handlers are made rather than when a request comes.
 */
function checkStatus(
  method: string,
  def: {
    readonly response?: unknown;
    readonly status?: unknown;
    readonly responses?: ResponsesDef | undefined;
    readonly responseHeaders?: z.ZodType | undefined;
    readonly headers?: z.ZodType | undefined;
  },
): void {
  checkRequestHeaders(method, def.headers);
  checkHeaders(method, "`responseHeaders`", def.responseHeaders);
  if (
    def.response === undefined &&
    objectKeys(def.responseHeaders)?.includes("content-type")
  ) {
    throw new Error(
      `${method}: \`responseHeaders\` names content-type, and the answer has no body to describe`,
    );
  }
  for (const [status, declared] of Object.entries(def.responses ?? {})) {
    if ("schema" in declared) {
      checkHeaders(method, `the headers of ${status}`, declared.headers);
    }
  }
  // A success in `responses` is answered with `ok()` and needs a body; the
  // one a returned value is answered with is `response`.
  const own = (def.status as number | undefined) ??
    (def.response === undefined ? 204 : 200);
  for (const key of Object.keys(def.responses ?? {})) {
    const status = Number(key);
    if (status < 200 || status > 299) continue;
    if (!isBodySuccess(status)) {
      throw new Error(
        `${method}: \`responses\` declares ${status}, which has no body; a success in \`responses\` is one of 200, 201, 202, 203`,
      );
    }
    if (status === own) {
      throw new Error(
        `${method}: \`responses\` declares ${status}, the status a returned value is answered with; that one is \`response\``,
      );
    }
  }
  if (def.status === undefined) return;
  if (!SUCCESS_STATUSES.includes(def.status as number)) {
    throw new Error(
      `${method}: \`status\` is ${
        String(def.status)
      }; the status of a returned value is one of ${
        SUCCESS_STATUSES.join(", ")
      }`,
    );
  }
  if (def.status === 204 && def.response !== undefined) {
    throw new Error(
      `${method}: \`status\` is 204, which has no body, and the method has a \`response\` schema`,
    );
  }
}

/**
 * Refuses a schema of request headers that is not an object of lower-case
 * names (`checkHeaders()`), or that reads a header as a list: a header
 * arrives as one text value, the values of a header sent several times
 * joined by commas (RFC 9110, 5.3), so no request would have a list there.
 */
function checkRequestHeaders(
  method: string,
  schema: z.ZodType | undefined,
): void {
  checkHeaders(method, "`headers`", schema);
  for (const [name, field] of objectFields(schema, "input") ?? []) {
    const type = zodType(unwrapSchema(field, "input"));
    if (type === "array" || type === "set" || type === "tuple") {
      throw new Error(
        `${method}: \`headers\` reads "${name}" as a list, and a header is one text value: the values of a header sent several times are joined by commas; split them in a transform (\`z.string().transform(...)\`)`,
      );
    }
  }
}

/**
 * Refuses a header schema that is not an object of lower-case names: the
 * names a client reads a header by, since fetch's `Headers` lower-cases
 * them. Wrappers (`.readonly()`, `.optional()`, ...) and pipes are looked
 * through to the object the headers are once parsed: those are the names
 * sent. A transform has no such object, so the names it sends are not
 * known before it runs.
 */
function checkHeaders(
  method: string,
  what: string,
  schema: z.ZodType | undefined,
): void {
  if (schema === undefined) return;
  const keys = objectKeys(schema);
  if (keys === undefined) {
    throw new Error(
      `${method}: ${what} is not an object schema: the headers it parses to name the headers sent, so a transform is piped into an object (\`.pipe(z.object(...))\`)`,
    );
  }
  for (const key of keys) {
    if (key !== key.toLowerCase()) {
      throw new Error(
        `${method}: ${what} names the header "${key}"; header names are written lower-case: "${key.toLowerCase()}"`,
      );
    }
  }
}

/**
 * Create route handlers with automatic validation for any framework.
 *
 * @param apiDef Method definitions by HTTP method, each with its handler.
 * @param access How to read the request and the path parameters from the
 *   value the framework passes to a handler.
 */
export function buildHandlers<
  TContext,
  TDef extends Record<string, unknown>,
  TRest extends unknown[] = [],
>(
  apiDef: TDef,
  access: RequestAccess<TContext, TRest>,
  options: BuildHandlersOptions = {},
): Handlers<TContext, TDef, TRest> {
  const handlers: Record<
    string,
    (context: TContext, ...rest: TRest) => Promise<Response>
  > = {};

  // Path parameters without the entries a router left undefined.
  const paramsOf = async (
    context: TContext,
    rest: TRest,
  ): Promise<Record<string, string>> => {
    const raw = await access.params(context, ...rest) ?? {};
    return Object.fromEntries(
      Object.entries(raw).filter(([, value]) => value !== undefined),
    ) as Record<string, string>;
  };

  type MethodDef = HandlerMethodDef<TContext, z.ZodType, z.ZodType, z.ZodType>;
  type StreamDef = HandlerStreamMethodDef<
    TContext,
    z.ZodType,
    z.ZodType,
    z.ZodType
  >;
  type SseDef = HandlerSseMethodDef<
    TContext,
    z.ZodType,
    z.ZodType,
    SseEventDef
  >;

  for (const [method, def] of Object.entries(apiDef)) {
    if (!def) continue;

    // Handle SSE endpoints
    if (isSseEndpoint(def)) {
      const sseDef = def as SseDef;
      checkRequestHeaders(method, sseDef.headers);
      let plan: CompiledSsePlan | undefined;
      handlers[method] = async (context: TContext, ...rest: TRest) => {
        let capability: unknown = undefined;
        if (sseDef.policy) {
          const authed = await sseDef.policy.authenticate(context);
          if (isPolicyRefusal(authed)) return policyRefusalResponse(authed);
          capability = authed;
        }

        plan ??= buildSsePlan(sseDef);
        const request = access.request(context, ...rest);
        // Validate query, params and headers (SSE has no body)
        const result = await validatePreparedRequest(
          {
            json: () => Promise.resolve(undefined),
            url: request.url,
            params: await paramsOf(context, rest),
            headers: request.headers,
          },
          plan.request,
          "GET",
        );

        if (!result.success) return invalidRequest(result);

        const sseValidated = {
          query: result.data.query,
          params: result.data.params,
          headers: result.data.headers,
        };
        for (const step of sseDef.policy?.[POLICY_AUTHORIZE] ?? []) {
          const scoped = await step(capability, sseValidated, context);
          if (isPolicyRefusal(scoped)) return policyRefusalResponse(scoped);
          capability = scoped;
        }
        if (sseDef.authorize) {
          const narrowed = await sseDef.authorize(
            capability as never,
            sseValidated as never,
            context,
          );
          if (isPolicyRefusal(narrowed)) return policyRefusalResponse(narrowed);
          capability = narrowed;
        }

        const abortController = new AbortController();

        // Clean up on client disconnect
        request.signal.addEventListener("abort", () => {
          abortController.abort();
        });

        const generator = sseDef.handler(
          context,
          {
            ...sseValidated,
            lastEventId: request.headers.get("Last-Event-ID") ?? undefined,
          },
          abortController.signal,
          capability as never,
        );

        return createSseResponse(generator, abortController, {
          events: plan.events,
          keepAlive: sseDef.keepAlive,
          where: () => whereOf(method, request.url),
        });
      };
    } else if (isStreamEndpoint(def)) {
      // Handle streaming / multipart / raw-body endpoints (never touches request.body)
      const streamDef = def as StreamDef;
      checkStatus(method, streamDef);
      let plan: CompiledRestPlan | undefined;
      handlers[method] = async (context: TContext, ...rest: TRest) => {
        let capability: unknown = undefined;
        if (streamDef.policy) {
          const authed = await streamDef.policy.authenticate(context);
          if (isPolicyRefusal(authed)) return policyRefusalResponse(authed);
          capability = authed;
        }

        plan ??= buildRestPlan({
          query: streamDef.query,
          params: streamDef.params,
          headers: streamDef.headers,
          response: streamDef.response,
          responseHeaders: streamDef.responseHeaders,
          responses: streamDef.responses,
        });
        const request = access.request(context, ...rest);
        // Validate query, params, and headers without reading request.body
        const result = await validatePreparedRequest(
          {
            json: () => Promise.resolve(undefined),
            url: request.url,
            params: await paramsOf(context, rest),
            headers: request.headers,
          },
          plan.request,
          "GET",
        );

        if (!result.success) return invalidRequest(result);

        const streamValidated = {
          query: result.data.query,
          params: result.data.params,
          headers: result.data.headers,
        };
        for (const step of streamDef.policy?.[POLICY_AUTHORIZE] ?? []) {
          const scoped = await step(capability, streamValidated, context);
          if (isPolicyRefusal(scoped)) return policyRefusalResponse(scoped);
          capability = scoped;
        }
        if (streamDef.authorize) {
          const narrowed = await streamDef.authorize(
            capability as never,
            streamValidated as never,
            context,
          );
          if (isPolicyRefusal(narrowed)) return policyRefusalResponse(narrowed);
          capability = narrowed;
        }

        const returned = await streamDef.handler(
          context,
          {
            ...streamValidated,
            fail,
            ok,
          } as Parameters<StreamDef["handler"]>[1],
          capability as never,
        );
        if (returned instanceof Response) return returned;
        if (isFailure(returned) || isSuccess(returned)) {
          return respondWithDeclared(method, request, plan, returned);
        }
        return respondWith(
          method,
          request,
          streamDef,
          plan,
          returned,
          streamValidated,
        );
      };
    } else {
      // Handle regular REST endpoints
      const methodDef = def as MethodDef;
      checkStatus(method, methodDef);
      let plan: CompiledRestPlan | undefined;
      handlers[method] = async (context: TContext, ...rest: TRest) => {
        let capability: unknown = undefined;
        if (methodDef.policy) {
          const authed = await methodDef.policy.authenticate(context);
          if (isPolicyRefusal(authed)) return policyRefusalResponse(authed);
          capability = authed;
        }

        plan ??= buildRestPlan(methodDef);
        const request = access.request(context, ...rest);
        const result = await validatePreparedRequest(
          {
            json: () => request.json(),
            text: () => request.text(),
            contentType: request.headers.get("Content-Type"),
            url: request.url,
            params: await paramsOf(context, rest),
            headers: request.headers,
          },
          plan.request,
          method,
        );

        if (!result.success) return invalidRequest(result);

        for (const step of methodDef.policy?.[POLICY_AUTHORIZE] ?? []) {
          const scoped = await step(capability, result.data, context);
          if (isPolicyRefusal(scoped)) return policyRefusalResponse(scoped);
          capability = scoped;
        }
        if (methodDef.authorize) {
          const narrowed = await methodDef.authorize(
            capability as never,
            result.data as never,
            context,
          );
          if (isPolicyRefusal(narrowed)) return policyRefusalResponse(narrowed);
          capability = narrowed;
        }

        const returned = await methodDef.handler(
          context,
          {
            ...result.data,
            fail,
            ok,
          } as Parameters<MethodDef["handler"]>[1],
          capability as never,
        );
        if (returned instanceof Response) return returned;
        if (isFailure(returned) || isSuccess(returned)) {
          return respondWithDeclared(method, request, plan, returned);
        }
        return respondWith(
          method,
          request,
          methodDef,
          plan,
          returned,
          result.data,
        );
      };
    }
  }

  // Attach apiDef for OpenAPI/type generation (strip handlers)
  // deno-lint-ignore no-explicit-any
  const apiDefWithoutHandlers: Record<string, any> = {};
  for (const [method, def] of Object.entries(apiDef)) {
    if (!def) continue;
    // deno-lint-ignore no-explicit-any
    const { handler: _, authorize: __, ...rest } = def as Record<string, any>;
    apiDefWithoutHandlers[method as HttpMethod] = rest;
  }

  Object.defineProperty(handlers, "__apiDef", {
    value: apiDefWithoutHandlers,
    enumerable: !options.hiddenApiDef,
    writable: true,
    configurable: true,
  });
  return handlers as unknown as Handlers<TContext, TDef, TRest>;
}

// =============================================================================
// Integrations
// =============================================================================

/**
 * The helpers of a framework integration, typed for the framework's
 * handler signature.
 */
export interface Integration<TContext, TRest extends unknown[] = []> {
  /**
   * Define an API endpoint with full type inference for the handler.
   *
   * Zero runtime cost: returns its argument. It exists so that the schemas
   * type the `validated` argument of the handler.
   */
  endpoint<
    TBodySchema extends z.ZodType | undefined = undefined,
    TQuerySchema extends z.ZodType | undefined = undefined,
    TParamsSchema extends z.ZodType | undefined = undefined,
    TResponseSchema extends z.ZodType | undefined = undefined,
    const TResponses extends ResponsesDef | undefined = undefined,
    TResponseHeaders extends z.ZodType | undefined = undefined,
    THeadersSchema extends z.ZodType | undefined = undefined,
    // deno-lint-ignore no-explicit-any
    TPolicy extends EndpointPolicy<TContext, any, any> | undefined = undefined,
    TAuthorized = undefined,
    THandler = unknown,
  >(
    def:
      & HandlerMethodDef<
        TContext,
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
  ): HandlerMethodDef<
    TContext,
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
   * Define an SSE endpoint with full type inference.
   *
   * Zero runtime cost: returns its argument.
   */
  sseEndpoint<
    TQuerySchema extends z.ZodType | undefined = undefined,
    TParamsSchema extends z.ZodType | undefined = undefined,
    TEvents extends SseEventDef = SseEventDef,
    THeadersSchema extends z.ZodType | undefined = undefined,
    // deno-lint-ignore no-explicit-any
    TPolicy extends EndpointPolicy<TContext, any, any> | undefined = undefined,
    TAuthorized = undefined,
  >(
    def: HandlerSseMethodDef<
      TContext,
      TQuerySchema,
      TParamsSchema,
      TEvents,
      THeadersSchema,
      TPolicy,
      TAuthorized
    >,
  ): HandlerSseMethodDef<
    TContext,
    TQuerySchema,
    TParamsSchema,
    TEvents,
    THeadersSchema,
    TPolicy,
    TAuthorized
  >;

  /**
   * Define a streaming, multipart, or raw-response endpoint whose
   * `request.body` is never consumed before the handler runs.
   */
  streamEndpoint<
    TBodySchema extends z.ZodType | undefined = undefined,
    TQuerySchema extends z.ZodType | undefined = undefined,
    TParamsSchema extends z.ZodType | undefined = undefined,
    TResponseSchema extends z.ZodType | undefined = undefined,
    const TResponses extends ResponsesDef | undefined = undefined,
    TResponseHeaders extends z.ZodType | undefined = undefined,
    THeadersSchema extends z.ZodType | undefined = undefined,
    // deno-lint-ignore no-explicit-any
    TPolicy extends EndpointPolicy<TContext, any, any> | undefined = undefined,
    TAuthorized = undefined,
    THandler = unknown,
  >(
    def:
      & HandlerStreamMethodDef<
        TContext,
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
    & HandlerStreamMethodDef<
      TContext,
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

  /**
   * Create the framework's handlers, with automatic validation: one
   * function per method, each in the framework's handler signature.
   */
  createApiHandlers<TDef extends Record<string, unknown>>(
    apiDef: TDef,
  ): Handlers<TContext, TDef, TRest>;

  /**
   * The same helpers, where every `endpoint()`, `sseEndpoint()`, and
   * `createApiHandlers()` entry is required to declare a `policy` at compile
   * time and when handlers are created.
   */
  withPolicy(): ProtectedIntegration<TContext, TRest>;
}

/**
 * Like `Integration`, except every `endpoint()` and `sseEndpoint()` must
 * declare a `policy` at compile time and when handlers are created.
 */
export interface ProtectedIntegration<TContext, TRest extends unknown[] = []> {
  endpoint<
    // deno-lint-ignore no-explicit-any
    TPolicy extends EndpointPolicy<TContext, any, any>,
    TBodySchema extends z.ZodType | undefined = undefined,
    TQuerySchema extends z.ZodType | undefined = undefined,
    TParamsSchema extends z.ZodType | undefined = undefined,
    TResponseSchema extends z.ZodType | undefined = undefined,
    const TResponses extends ResponsesDef | undefined = undefined,
    TResponseHeaders extends z.ZodType | undefined = undefined,
    THeadersSchema extends z.ZodType | undefined = undefined,
    TAuthorized = undefined,
    THandler = unknown,
  >(
    def:
      & HandlerMethodDef<
        TContext,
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
      & {
        readonly policy: TPolicy;
        readonly handler: THandler;
      },
    ...answerTheEndpointDoesNotDeclare: CheckAnswers<
      THandler,
      TResponseSchema,
      TResponses
    >
  ):
    & HandlerMethodDef<
      TContext,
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
    & { readonly policy: TPolicy };

  sseEndpoint<
    // deno-lint-ignore no-explicit-any
    TPolicy extends EndpointPolicy<TContext, any, any>,
    TQuerySchema extends z.ZodType | undefined = undefined,
    TParamsSchema extends z.ZodType | undefined = undefined,
    TEvents extends SseEventDef = SseEventDef,
    THeadersSchema extends z.ZodType | undefined = undefined,
    TAuthorized = undefined,
  >(
    def:
      & HandlerSseMethodDef<
        TContext,
        TQuerySchema,
        TParamsSchema,
        TEvents,
        THeadersSchema,
        TPolicy,
        TAuthorized
      >
      & { readonly policy: TPolicy },
  ):
    & HandlerSseMethodDef<
      TContext,
      TQuerySchema,
      TParamsSchema,
      TEvents,
      THeadersSchema,
      TPolicy,
      TAuthorized
    >
    & { readonly policy: TPolicy };

  streamEndpoint<
    // deno-lint-ignore no-explicit-any
    TPolicy extends EndpointPolicy<TContext, any, any>,
    TBodySchema extends z.ZodType | undefined = undefined,
    TQuerySchema extends z.ZodType | undefined = undefined,
    TParamsSchema extends z.ZodType | undefined = undefined,
    TResponseSchema extends z.ZodType | undefined = undefined,
    const TResponses extends ResponsesDef | undefined = undefined,
    TResponseHeaders extends z.ZodType | undefined = undefined,
    THeadersSchema extends z.ZodType | undefined = undefined,
    TAuthorized = undefined,
    THandler = unknown,
  >(
    def:
      & HandlerStreamMethodDef<
        TContext,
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
      & {
        readonly policy: TPolicy;
        readonly handler: THandler;
      },
    ...answerTheEndpointDoesNotDeclare: CheckAnswers<
      THandler,
      TResponseSchema,
      TResponses
    >
  ):
    & HandlerStreamMethodDef<
      TContext,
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
    & {
      readonly policy: TPolicy;
      readonly stream: true;
    };

  createApiHandlers<
    TDef extends Readonly<
      Record<
        string,
        // deno-lint-ignore no-explicit-any
        { readonly policy: EndpointPolicy<TContext, any, any> } | undefined
      >
    >,
  >(
    apiDef: TDef,
  ): Handlers<TContext, TDef, TRest>;
}

/**
 * Create the helpers of an integration from how the framework's handler
 * arguments give access to the request.
 *
 * @example
 * ```ts
 * // A framework that calls handlers with (request, { params })
 * const { endpoint, sseEndpoint, createApiHandlers } = defineIntegration<
 *   Request,
 *   [route: { params: Record<string, string> }]
 * >({
 *   request: (request) => request,
 *   params: (_request, route) => route.params,
 * });
 * ```
 */
export function defineIntegration<TContext, TRest extends unknown[] = []>(
  access: RequestAccess<TContext, TRest>,
  options: BuildHandlersOptions = {},
): Integration<TContext, TRest> {
  return {
    endpoint: (def, ..._answer) => def,
    sseEndpoint: (def) => def,
    streamEndpoint: (def, ..._answer) => ({ ...def, stream: true as const }),
    createApiHandlers: (apiDef) => buildHandlers(apiDef, access, options),
    withPolicy: () => defineProtectedIntegration(access, options),
  };
}

/**
 * Create a policy-enforcing integration where every `endpoint()`,
 * `sseEndpoint()`, `streamEndpoint()`, and `createApiHandlers()` entry must
 * declare a `policy` at compile time and when handlers are created.
 */
export function defineProtectedIntegration<
  TContext,
  TRest extends unknown[] = [],
>(
  access: RequestAccess<TContext, TRest>,
  options: BuildHandlersOptions = {},
): ProtectedIntegration<TContext, TRest> {
  return {
    endpoint: (def, ..._answer) => def,
    sseEndpoint: (def) => def,
    streamEndpoint: (def, ..._answer) => ({ ...def, stream: true as const }),
    createApiHandlers: (apiDef) => {
      for (const [method, def] of Object.entries(apiDef)) {
        if (!def) continue;
        if (!("policy" in def) || !def.policy) {
          throw new Error(
            `${method}: protected integration requires a \`policy\` on every endpoint`,
          );
        }
      }
      return buildHandlers(apiDef, access, options);
    },
  };
}
