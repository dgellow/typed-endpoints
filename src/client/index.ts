/**
 * Typed HTTP client for typed-endpoints.
 *
 * @example
 * ```typescript
 * import { createClient } from "@dgellow/typed-endpoints/client";
 * import type { Api } from "./api-types";
 *
 * const client = createClient<Api>("http://localhost:3000");
 *
 * // List all users
 * const users = await client.users.list();
 *
 * // Get a single user
 * const user = await client.users.retrieve("123");
 *
 * // Create a user
 * const created = await client.users.create({ name: "Sam", email: "sam@example.com" });
 *
 * // Delete a user
 * await client.users.delete("123");
 *
 * // Nested resources
 * const posts = await client.users.posts.list();
 * ```
 */

import type {
  ApiSchema,
  RawResponse,
  RequestOptions,
  SseEventsDef,
  SubscribeOptions,
  TypedClient,
  TypedSseEvent,
} from "./types.ts";
import { isJsonMediaType } from "../core/media_type.ts";
import { pathRest, pathSegment } from "../core/path_segment.ts";
import { createSseParser } from "./sse.ts";

export { SSE_FAILURE_COMMENT } from "./sse.ts";

export type {
  AllOf,
  Apply,
  CertainNames,
  Dependent,
  Expansion,
  Flatten,
  IsUnion,
  PossibleNames,
  Projection,
  QueryList,
  ReadonlyDeep,
  Requires,
  RequiresIn,
  Resolve,
  ResolveIn,
  ResponseFamily,
} from "../core/dependent_types.ts";

export type {
  ChildrenOf,
  ParseItem,
  ParseItems,
  ParseSelect,
  PartialDeep,
  QueryText,
  SelectableIn,
  SelectDelimiter,
  Selected,
  SelectedBy,
  SelectError,
  Selection,
  SelectIssues,
  SelectNode,
  SelectProblem,
  SelectRequirement,
  TakeName,
  TrimSpaces,
} from "../core/selection_types.ts";

export type {
  AllParams,
  ApiSchema,
  Call,
  CapturedOptionsArg,
  CreateMethod,
  DeleteMethod,
  ElementAt,
  Empty,
  HeadersAt,
  HeadersOption,
  HeadMethod,
  IdArg,
  ItemOf,
  ListMethod,
  Method,
  MethodDef,
  MethodOptions,
  NeedsOptions,
  OptionsArg,
  Outcome,
  Paginated,
  ParamName,
  ParamsOption,
  ParentParams,
  PathOf,
  PathParamNames,
  RawCall,
  RawResponse,
  RequestOptions,
  ResourceClient,
  ResourceDef,
  ResourceMethod,
  RetrieveMethod,
  Returned,
  SseEventsDef,
  SseMethodDef,
  SubscribeMethod,
  SubscribeOptions,
  SubscribeOptionsFor,
  SuccessBody,
  TrailingParam,
  TypedClient,
  TypedSseEvent,
  UpdateMethod,
} from "./types.ts";

/** Static header map or dynamic per-request header resolver. */
export type ClientHeadersSource =
  | Record<string, string>
  | (() => Record<string, string> | Promise<Record<string, string>>);

/** Configuration of `createClient()`. */
export interface ClientConfig {
  /** Base URL for all requests (e.g., "http://localhost:3000", or "" for same-origin) */
  readonly baseUrl: string;
  /** Base path prefix (e.g., "/api"). Defaults to "/api" */
  readonly basePath?: string | undefined;
  /** Default headers (or per-request header resolver) to include in all requests */
  readonly headers?: ClientHeadersSource | undefined;
  /** Default credentials mode forwarded to `fetch` (e.g. `"same-origin"`) */
  readonly credentials?: RequestCredentials | undefined;
  /** Default redirect mode forwarded to `fetch` (e.g. `"error"`) */
  readonly redirect?: RequestRedirect | undefined;
  /** Default timeout in milliseconds for unary HTTP requests */
  readonly timeoutMs?: number | undefined;
  /** Custom fetch implementation */
  readonly fetch?: typeof fetch | undefined;
  /**
   * The route table the type generator writes next to `Api`
   * (`export const routes` in the `client` format).
   *
   * With it, each call takes its HTTP method and its URL from the table:
   * routes with several path parameters, routes outside `basePath`, PUT
   * next to PATCH and catch-all paths all work, and a call knows whether
   * it takes a body. Without it, the client derives the URL from the
   * property names, which covers `basePath/resource[/id]` only, and a
   * `create`, `update` or `replace` takes a body as its first argument
   * after the id.
   */
  readonly routes?: ClientRoutes | undefined;
}

/** Pagination metadata of a route, as the type generator writes it. */
export interface RoutePagination {
  /** `cursor`, `cursorId`, `offset`, `page` or `url`. */
  readonly style: string;
  /** Path of the response field that holds the items. */
  readonly items: string;
  /** Query parameter that sets the page size. */
  readonly limitParam?: string | undefined;
  /** `cursor`: response field that holds the next cursor. */
  readonly cursor?: string | undefined;
  /** `cursor`: query parameter that takes the cursor. */
  readonly cursorParam?: string | undefined;
  /** `cursorId`: query parameter that takes the id of the last item. */
  readonly cursorIdParam?: string | undefined;
  /** `cursorId`: item field that holds its id. */
  readonly idField?: string | undefined;
  /** `offset`, `page`: response field that holds the item count. */
  readonly total?: string | undefined;
  /** `offset`: query parameter that takes the offset. */
  readonly offsetParam?: string | undefined;
  /** `page`: query parameter that takes the page number. */
  readonly pageParam?: string | undefined;
  /** `page`: query parameter that sets the page size. */
  readonly perPageParam?: string | undefined;
  /** `page`: response field that holds the page count. */
  readonly totalPages?: string | undefined;
  /** `url`: path of the response field that holds the next page's URL. */
  readonly nextUrl?: string | undefined;
  /** `url`: path of the response field that holds the previous page's URL. */
  readonly prevUrl?: string | undefined;
}

/**
 * A generated route table: method and path template by client method,
 * and the pagination metadata of a paginated endpoint.
 */
export type ClientRoutes = Readonly<
  Record<
    string,
    {
      readonly method: string;
      readonly path: string;
      /**
       * Whether the call takes a body, where its method name does not say:
       * `true` for a `delete` whose endpoint declares a request body,
       * `false` for a `create`, `update` or `replace` whose endpoint
       * declares none.
       */
      readonly body?: boolean | undefined;
      /** Statuses of the error responses the endpoint declares. */
      readonly errors?: readonly number[] | undefined;
      readonly pagination?: RoutePagination | undefined;
    }
  >
>;

/** The value at a dot-notation path of a response. */
function valueAt(value: unknown, path: string): unknown {
  let current = value;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** What to ask for after a page: a new query, a URL, or nothing. */
type NextPage =
  | { readonly query: Record<string, unknown> }
  | { readonly url: string }
  | undefined;

/**
 * Where the page after `page` is, by pagination style.
 *
 * @param call Name of the client method, for errors.
 * @param meta The endpoint's pagination metadata.
 * @param page The response that was just received.
 * @param query The query it was requested with.
 * @param pageSize Number of items of the first page: the server's page
 * size when the query does not set one.
 */
function nextPage(
  call: string,
  meta: RoutePagination,
  page: unknown,
  query: Record<string, unknown>,
  pageSize: number,
): NextPage {
  const items = valueAt(page, meta.items);
  const count = Array.isArray(items) ? items.length : 0;
  const stuck = (what: string): never => {
    throw new Error(
      `${call}: the server answered with the ${what} it was asked for; there is no next page to ask for`,
    );
  };
  const param = (name: string | undefined, what: string): string => {
    if (name === undefined) {
      throw new TypeError(
        `${call}: the pagination metadata has no ${what} for style "${meta.style}"`,
      );
    }
    return name;
  };

  switch (meta.style) {
    case "cursor": {
      const cursorParam = param(meta.cursorParam, "cursorParam");
      const cursor = valueAt(page, param(meta.cursor, "cursor"));
      if (cursor === undefined || cursor === null || cursor === "") {
        return undefined;
      }
      if (cursor === query[cursorParam]) stuck("cursor");
      return { query: { ...query, [cursorParam]: cursor } };
    }
    case "cursorId": {
      const cursorIdParam = param(meta.cursorIdParam, "cursorIdParam");
      if (count === 0) return undefined;
      // A page shorter than the size asked for is the last one.
      const limit = Number(query[meta.limitParam ?? ""]);
      if (Number.isFinite(limit) && count < limit) return undefined;
      const last = (items as unknown[])[count - 1];
      const id = valueAt(last, param(meta.idField, "idField"));
      if (id === undefined || id === null) {
        throw new Error(
          `${call}: the last item of the page has no "${meta.idField}" to continue from`,
        );
      }
      if (String(id) === query[cursorIdParam]) stuck("item");
      return { query: { ...query, [cursorIdParam]: String(id) } };
    }
    case "offset": {
      const offsetParam = param(meta.offsetParam, "offsetParam");
      if (count === 0) return undefined;
      const offset = Number(query[offsetParam] ?? 0) + count;
      const total = valueAt(page, meta.total ?? "");
      if (typeof total === "number" && offset >= total) return undefined;
      return { query: { ...query, [offsetParam]: offset } };
    }
    case "page": {
      const pageParam = param(meta.pageParam, "pageParam");
      if (count === 0) return undefined;
      const current = Number(query[pageParam] ?? 1);
      const totalPages = valueAt(page, meta.totalPages ?? "");
      if (typeof totalPages === "number" && current >= totalPages) {
        return undefined;
      }
      const size = Number(query[meta.perPageParam ?? ""]) || pageSize;
      const total = valueAt(page, meta.total ?? "");
      if (
        typeof total === "number" && (current - 1) * size + count >= total
      ) {
        return undefined;
      }
      if (count < size) return undefined;
      return { query: { ...query, [pageParam]: current + 1 } };
    }
    case "url": {
      const url = valueAt(page, param(meta.nextUrl, "nextUrl"));
      return typeof url === "string" && url !== "" ? { url } : undefined;
    }
    default:
      throw new TypeError(
        `${call}: unknown pagination style "${meta.style}"`,
      );
  }
}

/** Methods that address one resource: their first argument can be its id. */
const ID_METHODS: ReadonlySet<string> = new Set([
  "retrieve",
  "update",
  "replace",
  "delete",
  "head",
  "subscribe",
]);

/**
 * Methods whose argument after the id, if any, is the request body,
 * unless the route table says otherwise (`body`).
 */
const BODY_METHODS: ReadonlySet<string> = new Set([
  "create",
  "update",
  "replace",
]);

/** Client methods; any other property is a nested resource. */
const CLIENT_METHODS: ReadonlySet<string> = new Set([
  "list",
  ...ID_METHODS,
  ...BODY_METHODS,
]);

/**
 * Headers of a call as text. A declared header may be typed by what its
 * schema accepts (a number, a boolean); it is sent as JavaScript writes
 * it. One left out (`undefined`) is not sent.
 */
function headerText(
  headers: RequestOptions["headers"],
): Record<string, string> {
  const text: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value !== undefined) text[name] = String(value);
  }
  return text;
}

/** Whether a path template ends with a parameter, e.g. `/users/{id}`. */
function endsWithParameter(template: string): boolean {
  return /\/\{\+?\w+\}$/.test(template);
}

/**
 * Fill a path template (`{name}`, and `{+name}` for a catch-all whose
 * value keeps its slashes, as in RFC 6570).
 *
 * The id fills the trailing parameter; `params` fill the others. A
 * parameter without a value is an error that names it.
 */
function fillTemplate(
  call: string,
  template: string,
  id: string | undefined,
  params: Readonly<Record<string, string>> = {},
): string {
  const trailing = id === undefined
    ? undefined
    : /\{\+?(\w+)\}$/.exec(template)?.[1];

  return template.replace(/\{(\+?)(\w+)\}/g, (_match, plus, name) => {
    const value = name === trailing ? id : params[name];
    if (value === undefined) {
      throw new TypeError(
        `${call}: no value for the path parameter "${name}" of ${template}; pass it in \`params\``,
      );
    }
    const describe = () =>
      `${call}: the path parameter "${name}" of ${template}`;
    // A catch-all spans segments: each one is encoded, the slashes kept.
    return plus === "+"
      ? pathRest(value, describe)
      : pathSegment(value, describe);
  });
}

/**
 * Build query string from object.
 */
function buildQuery(query?: Record<string, unknown>): string {
  if (!query) return "";

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      if (Array.isArray(value)) {
        for (const v of value) {
          params.append(key, String(v));
        }
      } else {
        params.append(key, String(value));
      }
    }
  }

  const str = params.toString();
  return str ? `?${str}` : "";
}

/**
 * Raised when the data of an SSE event is not valid JSON.
 *
 * Thrown to the consumer of the subscription. It does not trigger a
 * reconnect: the server would send the same event again.
 */
export class SseDataError extends Error {
  /**
   * Create the error.
   *
   * @param event Type of the event.
   * @param data The `data` field as received.
   * @param options Standard error options, e.g. `cause`.
   */
  constructor(
    public readonly event: string,
    public readonly data: string,
    options?: ErrorOptions,
  ) {
    super(`SSE event "${event}" has data that is not valid JSON`, options);
    this.name = "SseDataError";
  }
}

/** Resolve static or dynamic client headers. */
async function resolveClientHeaders(
  source: ClientHeadersSource | undefined,
): Promise<Record<string, string>> {
  if (!source) return {};
  if (typeof source === "function") {
    return { ...(await source()) };
  }
  return { ...source };
}

/** Case-insensitive check for a header name in a plain object. */
function hasHeader(
  headers: Readonly<Record<string, string>>,
  lowerName: string,
): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === lowerName);
}

/** Combine an optional caller `AbortSignal` with an optional `timeoutMs`. */
function mergeSignalWithTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  }
  return signal;
}

/** Wait `ms` milliseconds. Resolves `false` early if the signal aborts. */
function delay(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Errors that asking again cannot fix. */
function isFatalSseError(error: unknown): boolean {
  if (error instanceof SseDataError) return true;
  return error instanceof ClientError && error.status >= 400 &&
    error.status < 500;
}

/**
 * Create SSE subscription as AsyncIterable.
 *
 * The iteration ends when the server closes the stream: an SSE endpoint
 * signals completion by returning from its handler. Network failures and 5xx
 * responses are retried; 4xx responses and undecodable events are not.
 *
 * A stream the server ended because its handler failed (`SseStreamError`)
 * and a connection that dropped are failures, not ends: the client
 * reconnects with the id of the last event it saw. The count of attempts starts over once an event arrives;
 * `maxReconnectAttempts` connections in a row without one reject the
 * iteration with the last error.
 */
async function* createSseSubscription<TEvents extends SseEventsDef>(
  fetchFn: typeof fetch,
  url: string,
  baseHeaders: ClientHeadersSource | undefined,
  callHeaders: Record<string, string>,
  defaults: {
    readonly credentials?: RequestCredentials | undefined;
    readonly redirect?: RequestRedirect | undefined;
  },
  options: SubscribeOptions = {},
): AsyncIterable<TypedSseEvent<TEvents>> {
  const {
    signal,
    reconnect = true,
    reconnectOnClose = false,
    maxReconnectAttempts = 5,
    maxReconnectDelay,
    onOpen,
    onDisconnect,
  } = options;
  const credentials = options.credentials ?? defaults.credentials;
  const redirect = options.redirect ?? defaults.redirect;
  let reconnectDelay = options.reconnectDelay ?? 1000;

  let attempts = 0;
  let lastEventId: string | undefined;

  const computeBackoffMs = (attempt: number): number => {
    const raw = reconnectDelay * Math.max(1, attempt);
    return maxReconnectDelay !== undefined && maxReconnectDelay > 0
      ? Math.min(raw, maxReconnectDelay)
      : raw;
  };

  while (true) {
    let opened = false;
    try {
      const resolvedBase = await resolveClientHeaders(baseHeaders);
      const requestHeaders: Record<string, string> = {
        ...resolvedBase,
        ...callHeaders,
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      };

      if (lastEventId) {
        requestHeaders["Last-Event-ID"] = lastEventId;
      }

      const response = await fetchFn(url, {
        headers: requestHeaders,
        ...(credentials && { credentials }),
        ...(redirect && { redirect }),
        ...(signal && { signal }),
      });

      if (!response.ok) {
        throw new ClientError(
          response.status,
          response.statusText,
          await response.text(),
        );
      }

      // Per WHATWG EventSource, HTTP 204 explicitly instructs the client not to reconnect.
      if (response.status === 204) {
        await response.body?.cancel().catch(() => {});
        return;
      }

      if (!response.body) {
        throw new Error("SSE response has no body");
      }

      opened = true;
      onOpen?.();

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSseParser();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const events = parser.push(decoder.decode(value, { stream: true }));
          if (parser.lastEventId !== undefined) {
            lastEventId = parser.lastEventId;
          }
          if (parser.retry !== undefined) {
            reconnectDelay = parser.retry;
          }

          for (const raw of events) {
            // An event arrived: the connection made progress, so a later
            // failure starts counting reconnects afresh. A connection
            // that fails before its first event keeps counting, which is
            // what ends the retries against a server that always fails.
            attempts = 0;

            // An event with empty data carries no JSON value (some servers
            // use it as a keep-alive). It is skipped.
            if (raw.data === "") continue;

            let data: unknown;
            try {
              data = JSON.parse(raw.data);
            } catch (cause) {
              throw new SseDataError(raw.event, raw.data, { cause });
            }

            // `id` is a key only when the event has one.
            yield {
              event: raw.event,
              data,
              ...(raw.id !== undefined && { id: raw.id }),
            } as TypedSseEvent<TEvents>;
          }
        }
      } finally {
        // Runs when the stream ends, fails, or the consumer stops iterating.
        // Cancelling releases the connection in the last two cases.
        await reader.cancel().catch(() => {});
      }

      // The server closed the stream. If it said its handler failed, that
      // is a failure like a dropped connection, and retried like one.
      if (parser.failed) throw new SseStreamError();

      if (reconnect && reconnectOnClose && !signal?.aborted) {
        onDisconnect?.();
        attempts++;
        if (attempts >= maxReconnectAttempts) {
          return;
        }
        const waited = await delay(computeBackoffMs(attempts), signal);
        if (!waited) return;
        continue;
      }

      // Stream ended normally, exit
      return;
    } catch (error) {
      if (signal?.aborted) {
        if (opened) onDisconnect?.(error);
        return;
      }

      onDisconnect?.(error);

      if (isFatalSseError(error)) {
        throw error;
      }

      attempts++;
      if (!reconnect || attempts >= maxReconnectAttempts) {
        throw error;
      }

      const waited = await delay(computeBackoffMs(attempts), signal);
      if (!waited) return;
    }
  }
}

/**
 * The server ended an event stream because its handler failed.
 *
 * Retried like a dropped connection. It is what the iteration rejects
 * with when `maxReconnectAttempts` connections in a row end this way
 * before any event.
 */
export class SseStreamError extends Error {
  /** Create the error. */
  constructor() {
    super("The server ended the event stream after a failure");
    this.name = "SseStreamError";
  }
}

/**
 * HTTP client error with status and response body.
 */
export class ClientError extends Error {
  /**
   * Create the error.
   *
   * @param status HTTP status code.
   * @param statusText HTTP status text.
   * @param body Response body: parsed JSON when the response is JSON, text
   *   otherwise.
   */
  constructor(
    public readonly status: number,
    public readonly statusText: string,
    public readonly body: unknown,
  ) {
    super(`HTTP ${status}: ${statusText}`);
    this.name = "ClientError";
  }
}

/**
 * Properties that must not resolve to a nested resource.
 *
 * - Symbols are looked up by the runtime (inspection, iteration, coercion).
 * - `then` is looked up by `await` and `Promise.resolve`: a resource that
 *   answers it with a function is treated as a thenable that never settles.
 * - `toJSON` is looked up by `JSON.stringify`.
 */
function isReservedProperty(prop: string | symbol): prop is symbol {
  return typeof prop === "symbol" || prop === "then" || prop === "toJSON";
}

/**
 * Create a typed HTTP client.
 */
export function createClient<Api extends ApiSchema>(
  config: string | ClientConfig,
): TypedClient<Api> {
  const cfg: ClientConfig = typeof config === "string"
    ? { baseUrl: config }
    : config;
  const basePath = cfg.basePath ?? "/api";
  const fetchFn: typeof fetch = cfg.fetch ??
    ((input, init) => globalThis.fetch(input, init));

  function request(
    method: string,
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<unknown> {
    const url = cfg.baseUrl + path + buildQuery(options?.query);
    return requestUrl(method, url, body, options);
  }

  async function requestUrl(
    method: string,
    url: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<unknown> {
    const answer = await send(method, url, body, options);
    if (!answer.ok) {
      throw new ClientError(answer.status, answer.statusText, answer.body);
    }
    return answer.body;
  }

  /** Send a request without consuming `response.body`. */
  async function sendRaw(
    method: string,
    url: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<RawResponse> {
    const baseHeaders = await resolveClientHeaders(cfg.headers);
    const headers: Record<string, string> = {
      ...baseHeaders,
      ...headerText(options?.headers),
    };

    let fetchBody: BodyInit | undefined;
    let needsHalfDuplex = false;

    if (body !== undefined) {
      if (body instanceof FormData) {
        fetchBody = body;
      } else if (body instanceof URLSearchParams) {
        fetchBody = body;
      } else if (body instanceof ReadableStream) {
        if (!hasHeader(headers, "content-type")) {
          headers["Content-Type"] = "application/octet-stream";
        }
        fetchBody = body;
        needsHalfDuplex = true;
      } else if (body instanceof Blob) {
        if (!hasHeader(headers, "content-type") && !body.type) {
          headers["Content-Type"] = "application/octet-stream";
        }
        fetchBody = body;
      } else if (body instanceof ArrayBuffer) {
        if (!hasHeader(headers, "content-type")) {
          headers["Content-Type"] = "application/octet-stream";
        }
        fetchBody = body;
      } else if (ArrayBuffer.isView(body)) {
        if (!hasHeader(headers, "content-type")) {
          headers["Content-Type"] = "application/octet-stream";
        }
        const bytes = new Uint8Array(body.byteLength);
        bytes.set(
          new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        );
        fetchBody = bytes;
      } else {
        if (!hasHeader(headers, "content-type")) {
          headers["Content-Type"] = "application/json";
        }
        fetchBody = JSON.stringify(body);
      }
    }

    const effectiveSignal = mergeSignalWithTimeout(
      options?.signal,
      options?.timeoutMs ?? cfg.timeoutMs,
    );
    const credentials = options?.credentials ?? cfg.credentials;
    const redirect = options?.redirect ?? cfg.redirect;

    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers,
      ...(fetchBody !== undefined && { body: fetchBody }),
      ...(effectiveSignal && { signal: effectiveSignal }),
      ...(credentials && { credentials }),
      ...(redirect && { redirect }),
      ...(needsHalfDuplex && { duplex: "half" }),
    };

    const response = await fetchFn(url, init);
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers),
      body: response.body,
      response,
    };
  }

  /** Send a request and read the answer, whatever its status. */
  async function send(
    method: string,
    url: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<
    {
      ok: boolean;
      status: number;
      statusText: string;
      headers: Record<string, string>;
      body: unknown;
    }
  > {
    const raw = await sendRaw(method, url, body, options);
    const { response, ok, status, statusText, headers: answered } = raw;

    if (
      method === "HEAD" || status === 204 || status === 205 || status === 304
    ) {
      await response.body?.cancel().catch(() => {});
      return { ok, status, statusText, headers: answered, body: undefined };
    }

    if (!ok) {
      const text = await response.text();
      if (text === "") {
        return { ok, status, statusText, headers: answered, body: undefined };
      }
      // An error body is JSON if it parses as JSON, else the text.
      let errorBody: unknown = text;
      try {
        errorBody = JSON.parse(text);
      } catch {
        // Not JSON: the text is the body.
      }
      return { ok, status, statusText, headers: answered, body: errorBody };
    }

    const contentType = response.headers.get("Content-Type") ?? "";
    if (isJsonMediaType(contentType)) {
      const text = await response.text();
      return {
        ok,
        status,
        statusText,
        headers: answered,
        body: text === "" ? undefined : JSON.parse(text),
      };
    }

    const lowerType = contentType.toLowerCase();
    if (lowerType === "" || lowerType.startsWith("text/")) {
      const text = await response.text();
      return {
        ok,
        status,
        statusText,
        headers: answered,
        body: text === "" ? undefined : text,
      };
    }

    // Binary payload: return exact lossless bytes without UTF-8 decoding.
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      ok,
      status,
      statusText,
      headers: answered,
      body: bytes,
    };
  }

  /**
   * A call whose declared error responses are values: `{ ok, status, data }`
   * or `{ ok, status, error }`. A status the route table does not list for
   * the endpoint is a `ClientError`, as for a plain call.
   */
  async function outcome(
    pathSegments: string[],
    methodName: string,
    args: unknown[],
  ): Promise<unknown> {
    const { method, path, body, options } = resolveCall(
      pathSegments,
      methodName,
      args,
    );
    const url = cfg.baseUrl + path + buildQuery(options.query);
    const answer = await send(method, url, body, options);
    const { headers } = answer;
    if (answer.ok) {
      return { ok: true, status: answer.status, data: answer.body, headers };
    }
    const declared = cfg.routes?.[[...pathSegments, methodName].join(".")]
      ?.errors;
    if (declared?.includes(answer.status)) {
      return { ok: false, status: answer.status, error: answer.body, headers };
    }
    throw new ClientError(answer.status, answer.statusText, answer.body);
  }

  /**
   * Where a call goes: the HTTP method and the path, from the route table
   * when there is one, otherwise from the property names.
   */
  function resolveCall(
    pathSegments: string[],
    methodName: string,
    args: unknown[],
  ): {
    method: string;
    path: string;
    body: unknown;
    options: RequestOptions & SubscribeOptions;
  } {
    const call = [...pathSegments, methodName].join(".");
    const route = cfg.routes?.[call];
    if (cfg.routes && !route) {
      throw new TypeError(
        `${call}() is not in the route table passed to createClient()`,
      );
    }

    // With a route, the id is there exactly when the path ends with a
    // parameter. Without one, a resource method takes an id; a
    // subscription takes one if its first argument is a string.
    const rest = [...args];
    const takesId = !ID_METHODS.has(methodName)
      ? false
      : route
      ? endsWithParameter(route.path)
      : methodName !== "subscribe" || typeof rest[0] === "string";
    const id = takesId ? rest.shift() as string : undefined;
    const takesBody = route?.body ?? BODY_METHODS.has(methodName);
    const body = takesBody ? rest.shift() : undefined;
    const options = (rest.shift() ?? {}) as RequestOptions & SubscribeOptions;

    if (route) {
      return {
        method: route.method,
        path: fillTemplate(call, route.path, id, options.params),
        body,
        options,
      };
    }

    if (options.params && Object.keys(options.params).length > 0) {
      throw new TypeError(
        `${call}(): \`params\` needs the generated route table; pass \`routes\` to createClient()`,
      );
    }
    const legacyMethods: Record<string, string> = {
      list: "GET",
      retrieve: "GET",
      create: "POST",
      update: "PUT",
      replace: "PUT",
      delete: "DELETE",
      head: "HEAD",
      subscribe: "GET",
    };
    const legacyMethod = legacyMethods[methodName];
    if (!legacyMethod) {
      throw new TypeError(`${call}(): unknown method "${methodName}"`);
    }
    return {
      method: legacyMethod,
      path: basePath + "/" + pathSegments.join("/") +
        (id === undefined
          ? ""
          : "/" + pathSegment(id, () => `${pathSegments.join(".")}: the id`)),
      body,
      options,
    };
  }

  /**
   * Every page of a paginated `list`, from the one the options ask for.
   * Each page is requested when the consumer asks for it.
   */
  async function* pagesOf(
    pathSegments: string[],
    args: unknown[],
  ): AsyncGenerator<unknown> {
    const call = [...pathSegments, "list"].join(".");
    const meta = cfg.routes?.[call]?.pagination;
    if (!meta) {
      throw new TypeError(
        cfg.routes
          ? `${call} is not paginated: its entry in the route table has no pagination metadata`
          : `${call}: paging needs the generated route table; pass \`routes\` to createClient()`,
      );
    }

    const { method, path, options } = resolveCall(pathSegments, "list", args);
    let query: Record<string, unknown> = { ...options.query };
    let url: string | undefined;
    let pageSize = 0;

    while (true) {
      const page = url === undefined
        ? await request(method, path, undefined, { ...options, query })
        : await requestUrl(method, url, undefined, options);
      if (pageSize === 0) {
        const items = valueAt(page, meta.items);
        pageSize = Array.isArray(items) ? items.length : 0;
      }
      yield page;

      const next = nextPage(call, meta, page, query, pageSize);
      if (!next) return;
      if ("query" in next) {
        query = next.query;
      } else {
        // The server names the next page. It is followed on the origin of
        // `baseUrl` only: the request carries the client's headers.
        const baseOrigin = cfg.baseUrl !== ""
          ? new URL(cfg.baseUrl).origin
          : globalThis.location?.origin;
        let nextHref: string;
        if (baseOrigin) {
          const target = new URL(next.url, baseOrigin);
          if (target.origin !== baseOrigin) {
            throw new Error(
              `${call}: the next page is at ${target.origin}, which is not the origin of baseUrl`,
            );
          }
          nextHref = cfg.baseUrl === ""
            ? `${target.pathname}${target.search}`
            : target.href;
        } else {
          if (/^[a-zA-Z][a-zA-Z\d+\-.]*:|^\/\//.test(next.url)) {
            throw new Error(
              `${call}: the next page "${next.url}" is not relative to empty baseUrl`,
            );
          }
          nextHref = next.url;
        }
        if (nextHref === url) {
          throw new Error(
            `${call}: the server answered with the URL it was asked for; there is no next page to ask for`,
          );
        }
        url = nextHref;
      }
    }
  }

  /** Every item of every page of a paginated `list`. */
  async function* itemsOf(
    pathSegments: string[],
    args: unknown[],
  ): AsyncGenerator<unknown> {
    const call = [...pathSegments, "list"].join(".");
    const path = cfg.routes?.[call]?.pagination?.items;
    for await (const page of pagesOf(pathSegments, args)) {
      const items = valueAt(page, path ?? "");
      if (Array.isArray(items)) yield* items;
    }
  }

  /**
   * Create a resource proxy that handles method calls and nested resources.
   */
  function createResourceProxy(pathSegments: string[]): unknown {
    return new Proxy(() => {}, {
      apply() {
        // Reached when a property that is not a client method is called,
        // e.g. a typo such as `client.users.lst()`.
        throw new TypeError(
          `"${pathSegments.at(-1)}" is not a client method (called as ${
            pathSegments.join(".")
          }())`,
        );
      },
      get(_target, prop: string | symbol) {
        if (isReservedProperty(prop)) return undefined;

        if (prop === "subscribe") {
          return (...args: unknown[]) => {
            const { path, options } = resolveCall(pathSegments, prop, args);
            const url = cfg.baseUrl + path + buildQuery(options.query);
            return createSseSubscription(
              fetchFn,
              url,
              cfg.headers,
              headerText(options.headers),
              { credentials: cfg.credentials, redirect: cfg.redirect },
              options,
            );
          };
        }

        if (CLIENT_METHODS.has(prop)) {
          const call = (...args: unknown[]) => {
            const { method, path, body, options } = resolveCall(
              pathSegments,
              prop,
              args,
            );
            return request(method, path, body, options);
          };
          const result = (...args: unknown[]) =>
            outcome(pathSegments, prop, args);
          const raw = (...args: unknown[]) => {
            const { method, path, body, options } = resolveCall(
              pathSegments,
              prop,
              args,
            );
            const url = cfg.baseUrl + path + buildQuery(options.query);
            return sendRaw(method, url, body, options);
          };
          if (prop !== "list") return Object.assign(call, { result, raw });
          return Object.assign(call, {
            result,
            raw,
            pages: (...args: unknown[]) => pagesOf(pathSegments, args),
            items: (...args: unknown[]) => itemsOf(pathSegments, args),
          });
        }

        // Handle nested resources
        return createResourceProxy([...pathSegments, prop]);
      },
    });
  }

  // Create the root proxy
  return new Proxy({} as TypedClient<Api>, {
    get(_target, prop: string | symbol) {
      if (isReservedProperty(prop)) return undefined;
      return createResourceProxy([prop]);
    },
  });
}
