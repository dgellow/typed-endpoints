/**
 * An axum module from a contract.
 *
 * The generated module holds, in this order:
 *
 * - a serde type for every request part, response, declared success and
 *   declared error body
 * - a success enum per operation that declares successes besides its
 *   response, and an error enum per operation that declares errors: one
 *   variant per status, named as the status is. A handler returns
 *   `Result<Response, Error>`, or `Result<Success, Error>`, and a status
 *   the operation does not declare cannot be written
 * - a struct for the headers each answer declares. An answer that has
 *   them is `WithHeaders<Body, Headers>`, or the headers alone without a
 *   body; for the success of the response, under an alias (`<Operation>Reply`)
 * - `Handlers`: a trait with one method per operation. The application
 *   implements it in a module of its own; a method that is missing or no
 *   longer fits the routes does not compile
 * - `router(handlers)`: an `axum::Router` that checks each request
 *   against the contract, calls the handler and checks what it returns
 * - two private modules: the contract as static data, and the runtime
 *   that checks values against it
 *
 * The source is written as rustfmt writes it, and without what
 * `clippy::pedantic` would flag.
 *
 * @module
 */

import type {
  Contract,
  ContractOperation,
  JsonSchema,
} from "../contract/index.ts";
import { checkOperationIds, schemaIds } from "../contract/index.ts";
import {
  refuseUnportableChecks,
  type UnportableChecks,
} from "../contract/checks.ts";
import { pascalCase, TypeGraph } from "../contract/types.ts";
import { RustContract } from "./contract.ts";
import {
  constantCase,
  documentation,
  identifier,
  RESERVED_TYPES,
  RustModels,
  snakeCase,
  wrapped,
} from "./models.ts";
import {
  EVENTS,
  INTERNAL_ERROR,
  MAYBE_ABSENT,
  RUNTIME,
  STREAMS,
  WITH_HEADERS,
} from "./runtime.ts";

/** What the generated module needs to be told. */
export interface AxumOptions {
  /** Where the routes came from, for the module's documentation. */
  readonly source?: string | undefined;
  /**
   * What to do with a check no generated server can run (`refine()`,
   * `z.url()`, `trim()`): refuse the contract (the default), or leave the
   * check out and accept what it would refuse.
   */
  readonly unportableChecks?: UnportableChecks | undefined;
}

/** The constants `http::StatusCode` has, by status. */
export const STATUS_NAMES: Readonly<Record<string, string>> = {
  200: "OK",
  201: "CREATED",
  202: "ACCEPTED",
  203: "NON_AUTHORITATIVE_INFORMATION",
  204: "NO_CONTENT",
  300: "MULTIPLE_CHOICES",
  301: "MOVED_PERMANENTLY",
  302: "FOUND",
  303: "SEE_OTHER",
  304: "NOT_MODIFIED",
  307: "TEMPORARY_REDIRECT",
  308: "PERMANENT_REDIRECT",
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  402: "PAYMENT_REQUIRED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED",
  406: "NOT_ACCEPTABLE",
  407: "PROXY_AUTHENTICATION_REQUIRED",
  408: "REQUEST_TIMEOUT",
  409: "CONFLICT",
  410: "GONE",
  411: "LENGTH_REQUIRED",
  412: "PRECONDITION_FAILED",
  413: "PAYLOAD_TOO_LARGE",
  414: "URI_TOO_LONG",
  415: "UNSUPPORTED_MEDIA_TYPE",
  416: "RANGE_NOT_SATISFIABLE",
  417: "EXPECTATION_FAILED",
  418: "IM_A_TEAPOT",
  421: "MISDIRECTED_REQUEST",
  422: "UNPROCESSABLE_ENTITY",
  423: "LOCKED",
  424: "FAILED_DEPENDENCY",
  425: "TOO_EARLY",
  426: "UPGRADE_REQUIRED",
  428: "PRECONDITION_REQUIRED",
  429: "TOO_MANY_REQUESTS",
  431: "REQUEST_HEADER_FIELDS_TOO_LARGE",
  451: "UNAVAILABLE_FOR_LEGAL_REASONS",
  500: "INTERNAL_SERVER_ERROR",
  501: "NOT_IMPLEMENTED",
  502: "BAD_GATEWAY",
  503: "SERVICE_UNAVAILABLE",
  504: "GATEWAY_TIMEOUT",
  505: "HTTP_VERSION_NOT_SUPPORTED",
  507: "INSUFFICIENT_STORAGE",
  508: "LOOP_DETECTED",
  511: "NETWORK_AUTHENTICATION_REQUIRED",
};

/** The headers an answer declares. */
interface DeclaredHeaders {
  /** Their type: a struct with a member per header. */
  readonly type: string;
  /** The static that holds their schema. */
  readonly schema: string;
}

/** A declared error of an operation. */
interface DeclaredError {
  readonly status: string;
  /** The type of its body. */
  readonly type: string;
  /** The variant of the operation's error enum: the status by name. */
  readonly variant: string;
  /** The status as a `StatusCode` expression. */
  readonly code: string;
  /** The static that holds the schema of its body. */
  readonly schema: string;
  /** The headers it declares, if any. */
  readonly headers?: DeclaredHeaders | undefined;
}

/**
 * A success of an operation that declares successes besides its
 * response: that response, or one of the others.
 */
interface DeclaredSuccess {
  readonly status: string;
  /** The type of its body; none for an operation without a response. */
  readonly type?: string | undefined;
  /** The variant of the operation's success enum: the status by name. */
  readonly variant: string;
  /** The status as a `StatusCode` expression. */
  readonly code: string;
  /**
   * The static that holds the schema of its body, for a success declared
   * besides the response: the response is checked as the operation's own.
   */
  readonly schema?: string | undefined;
  /** The headers it declares, if any. */
  readonly headers?: DeclaredHeaders | undefined;
}

/** The variant that stands for a status in an enum of statuses. */
export function variantOf(status: string): string {
  const name = STATUS_NAMES[status];
  return name ? pascalCase(name.toLowerCase()) : `Status${status}`;
}

/**
 * A status as a `StatusCode` expression: its constant, or `status(code)`,
 * a function of the module, for a status `http` has no constant for.
 */
function statusCode(status: number): string {
  const name = STATUS_NAMES[status];
  return name ? `StatusCode::${name}` : `status(${status})`;
}

/** One operation, with the Rust names the module gives its parts. */
interface Rendered {
  readonly operation: ContractOperation;
  /** `GET /notes/{id}`. */
  readonly label: string;
  /** Name of the handler method. */
  readonly method: string;
  /** Name of the route function: the method's, unless the module has it. */
  readonly route: string;
  /** The static that describes the operation. */
  readonly constant: string;
  readonly params?: string | undefined;
  readonly query?: string | undefined;
  readonly body?: string | undefined;
  /** The headers of the request, as the handler receives them. */
  readonly requestHeaders?: string | undefined;
  readonly response?: string | undefined;
  /**
   * The status of a success as a `StatusCode` expression: the one the
   * operation sets, else 200 with a response and 204 without.
   */
  readonly success: string;
  /**
   * The headers of that success, when the operation declares them and no
   * successes besides its response (else they are those of its variant).
   */
  readonly headers?: DeclaredHeaders | undefined;
  /**
   * The alias of `WithHeaders<Response, Headers>`, for a success that has
   * a response and headers.
   */
  readonly reply?: string | undefined;
  /**
   * Every success, by status, when the operation declares successes
   * besides its response; else none.
   */
  readonly successes: readonly DeclaredSuccess[];
  /** Name of the success enum, when the operation declares successes. */
  readonly successEnum?: string | undefined;
  readonly errors: readonly DeclaredError[];
  /** Name of the error enum, when the operation declares errors. */
  readonly errorEnum?: string | undefined;
  /** For an event stream: its events. */
  readonly stream?: {
    /** Name of the enum of its events. */
    readonly events: string;
    readonly variants: readonly {
      /** The name of the event on the wire. */
      readonly name: string;
      readonly variant: string;
      /** The type of its data. */
      readonly type: string;
      /** The static that holds the schema of its data. */
      readonly schema: string;
    }[];
    /** Milliseconds of silence before a keep-alive comment. */
    readonly keepAlive?: number | undefined;
  } | undefined;
}

/** `/files/{+path}` as axum writes it: `/files/{*path}`. */
function axumPath(path: string): string {
  return path.replace(/\{\+(\w+)\}/g, "{*$1}");
}

/** A banner between the parts of the module. */
function banner(title: string): string[] {
  const rule = `// ${"-".repeat(77)}`;
  return [rule, `// ${title}`, rule, ""];
}

/** Append `more` to `lines`, however many lines it has. */
function append(lines: string[], more: readonly string[]): void {
  for (const line of more) lines.push(line);
}

/**
 * Render a contract as the source of a Rust module.
 *
 * An operation that streams server-sent events has a handler that
 * returns a stream of typed events.
 */
export function renderAxum(
  contract: Contract,
  options: AxumOptions = {},
): string {
  checkOperationIds(contract);
  refuseUnportableChecks(contract, options.unportableChecks);
  // One type for both sides of a schema: the runtime checks what differs.
  const graph = new TypeGraph({ mergeSides: true });
  // Names the language and the module have a use for, which no type may
  // have; then the ids of the schemas, kept for them: a name the module
  // makes up yields to both.
  graph.forbid(
    [
      ...RESERVED_TYPES,
      "Event",
      "EventStream",
      "Handlers",
      "InternalError",
      "MaybeAbsent",
      "WithHeaders",
    ],
  );
  graph.reserve(schemaIds(contract).map(pascalCase));
  const models = new RustModels(graph);
  const data = new RustContract();
  const rendered: Rendered[] = [];
  // Functions of the module: the route of an operation is named after it,
  // unless the module has a function of that name already, or the router
  // that names the routes has a variable of it (`handlers`).
  const functions = new Set([
    "handlers",
    "router",
    "router_from_arc",
    "status",
  ]);
  const routeName = (name: string) => {
    let candidate = identifier(name);
    for (let i = 2; functions.has(candidate); i++) candidate = `${name}_${i}`;
    functions.add(candidate);
    return candidate;
  };

  for (const operation of contract.operations) {
    const label = `${operation.method} ${operation.path}`;
    const base = pascalCase(operation.operationId);
    const constant = constantCase(operation.operationId);
    const part = (
      suffix: string,
      role: string,
      schema: JsonSchema | undefined,
      text: boolean,
    ): { type: string; schema: string } | undefined => {
      if (!schema) return undefined;
      const type = models.type(graph.define(`${base}${suffix}`, schema, text));
      models.describe(type, role, label);
      return {
        type,
        schema: data.define(`${constant}_${constantCase(suffix)}`, schema),
      };
    };

    // Path parameters without a schema are strings.
    const paramsSchema = operation.params ??
      (operation.pathParams.length > 0
        ? {
          type: "object",
          properties: Object.fromEntries(
            operation.pathParams.map(({ name }) => [name, { type: "string" }]),
          ),
          required: operation.pathParams.map(({ name }) => name),
        }
        : undefined);

    // The headers an answer declares, by its status: written as text, and
    // checked as the handler gave them, as a body is.
    const headersOf = (status: string) => {
      const declared = operation.events ? undefined : part(
        `Headers${status}`,
        `${status} headers`,
        operation.headers?.[status],
        false,
      );
      return declared && { headers: declared };
    };

    const params = part("Params", "path parameters", paramsSchema, true);
    const query = part("Query", "query", operation.query, true);
    const body = part("Body", "body", operation.body, false);
    const requestHeaders = part(
      "RequestHeaders",
      "request headers",
      operation.requestHeaders,
      true,
    );
    const response = part("Response", "response", operation.response, false);
    const own = operation.status ?? (response ? 200 : 204);
    const ownHeaders = headersOf(String(own));
    const errors = Object.entries(operation.errors ?? {}).map(
      ([status, schema]) => ({
        status,
        ...part(`Error${status}`, `${status} body`, schema, false)!,
        variant: variantOf(status),
        code: statusCode(Number(status)),
        ...headersOf(status),
      }),
    );
    // The operation's own success and the ones declared besides it, by
    // status: a handler returns one of them.
    const successes: DeclaredSuccess[] = operation.successes
      ? [
        {
          status: String(own),
          ...(response && { type: response.type }),
          variant: variantOf(String(own)),
          code: statusCode(own),
          ...ownHeaders,
        },
        ...Object.entries(operation.successes).map(([status, schema]) => ({
          status,
          ...part(`Response${status}`, `${status} body`, schema, false)!,
          variant: variantOf(status),
          code: statusCode(Number(status)),
          ...headersOf(status),
        })),
      ].sort((a, b) => Number(a.status) - Number(b.status))
      : [];

    // An event stream: an enum with a variant per event, each with the
    // type of that event's data.
    const used = new Set<string>();
    const stream = operation.events && {
      events: graph.claim(`${base}Event`),
      variants: Object.entries(operation.events).map(([name, schema], i) => {
        let variant = pascalCase(name).replace(/^_/, "Event");
        if (variant === "" || used.has(variant)) variant = `Event${i + 1}`;
        used.add(variant);
        return {
          name,
          variant,
          ...part(
            `${pascalCase(name)}Data`,
            `data of the event \`${name}\``,
            schema,
            false,
          )!,
        };
      }),
      ...(operation.keepAlive !== undefined &&
        { keepAlive: operation.keepAlive }),
    };

    rendered.push({
      operation,
      label,
      method: identifier(snakeCase(operation.operationId)),
      route: routeName(snakeCase(operation.operationId)),
      constant: data.operation(constant, {
        label,
        params: params?.schema,
        query: query?.schema,
        body: body?.schema,
        headers: requestHeaders?.schema,
        response: response?.schema,
      }),
      ...(params && { params: params.type }),
      ...(query && { query: query.type }),
      ...(body && { body: body.type }),
      ...(requestHeaders && { requestHeaders: requestHeaders.type }),
      ...(response && { response: response.type }),
      success: statusCode(own),
      ...(successes.length === 0 && ownHeaders),
      ...(successes.length === 0 && ownHeaders && response &&
        { reply: graph.claim(`${base}Reply`) }),
      successes,
      ...(successes.length > 0 &&
        { successEnum: graph.claim(`${base}Success`) }),
      errors,
      ...(errors.length > 0 && { errorEnum: graph.claim(`${base}Error`) }),
      ...(stream && { stream }),
    });
  }

  // Rendered first: what the types use decides what is imported.
  const types = models.render();
  const succeeding = rendered.filter((item) => item.successEnum);
  const failing = rendered.filter((item) => item.errorEnum);
  const streaming = rendered.filter((item) => item.stream);
  const replying = rendered.filter((item) => item.reply);
  // Whether an answer has a body and headers: a `WithHeaders`.
  const headed = replying.length > 0 ||
    rendered.some((item) =>
      item.errors.some((error) => error.headers) ||
      item.successes.some((success) => success.type && success.headers)
    );
  const unnamed = rendered.some((item) =>
    [...item.successes, ...item.errors].some((declared) =>
      declared.code.startsWith("status(")
    )
  );

  const lines: string[] = [
    `//! The API${
      options.source ? ` of \`${options.source}\`` : ""
    }: its types,`,
    "//! [`Handlers`] and [`router`].",
    "//!",
    "//! Generated by typed-endpoints from the schemas of the routes. Do not",
    "//! edit: implement [`Handlers`] in a module of your own and pass it to",
    "//! [`router`]. A request reaches a handler once it fits the contract,",
    "//! as the type the handler takes; what a handler returns is checked",
    "//! against the contract before it is sent.",
    "//!",
    "//! # Crates",
    "//!",
    "//! `axum` 0.8, `serde` with `derive`, `serde_json`, `tracing`, and",
    ...(streaming.length > 0
      ? [
        "//! `fancy-regex` for the patterns of the contract; `futures-core` for",
        "//! the event streams.",
      ]
      : ["//! `fancy-regex` for the patterns of the contract."]),
    "//!",
    "//! # Types",
    "//!",
    "//! A type says what Rust's types can say; a field's documentation says",
    "//! what else the contract requires of it, which is checked on the way in",
    "//! and on the way out. A member that is an `Option` is left out when it",
    "//! is `None`, unless its documentation says it is written `null`.",
    "//!",
    "//! # Answers",
    "//!",
    "//! | Status | When | Body |",
    "//! | --- | --- | --- |",
    "//! | 200, or the operation's own | the handler returned a response | the response |",
    "//! | 204, or the operation's own | the operation has no response | none |",
    ...(succeeding.length > 0
      ? [
        "//! | another declared success | the handler returned that success | its body |",
      ]
      : []),
    "//! | a declared status | the handler returned that error | its body |",
    "//! | 400 | the request does not fit the contract | see below |",
    '//! | 415 | the body is not JSON | `{"error": "..."}` |',
    '//! | 500 | the handler failed or broke the contract | `{"error": "Internal Server Error"}` |',
    "//!",
    "//! A 400 names the part of the request and every issue with it:",
    "//!",
    "//! ```json",
    "//! {",
    '//!   "error": "Validation error: tags: Too big: expected array to have <=4 items",',
    '//!   "in": "body",',
    '//!   "issues": [',
    "//!     {",
    '//!       "code": "too_big",',
    '//!       "message": "Too big: expected array to have <=4 items",',
    '//!       "path": ["tags"]',
    "//!     }",
    "//!   ]",
    "//! }",
    "//! ```",
    "//!",
    "//! The cause of a 500 is not in its body. It is reported through",
    "//! `tracing`, at the error level: an application without a subscriber",
    "//! sees nothing.",
    ...(streaming.length > 0
      ? [
        "//!",
        "//! # Event streams",
        "//!",
        "//! The handler of a stream returns an [`EventStream`] of its events. An",
        "//! event is written once its data fits the contract. When the handler",
        "//! fails, or yields an event that does not fit, the stream ends with",
        "//! the comment `: error`: a stream has no status once it has begun.",
      ]
      : []),
    ...(rendered.some(declaresHeaders)
      ? [
        "//!",
        "//! # Headers",
        "//!",
        "//! An answer that declares headers has a struct for them, a member per",
        "//! header. A handler returns them with the body, as a [`WithHeaders`],",
        "//! or alone for an answer without a body. They are checked against the",
        "//! contract as a body is, and each is written as text; headers that do",
        "//! not fit are a 500.",
      ]
      : []),
    "",
    ...imports(rendered, models),
    "",
    ...banner("Types"),
    ...types,
    ...(models.usesMaybeAbsent ? [MAYBE_ABSENT, ""] : []),
    ...(streaming.length > 0 ? [EVENTS, ""] : []),
    ...streaming.flatMap((item) => eventEnum(item)),
    ...(headed ? [WITH_HEADERS, ""] : []),
    ...replying.flatMap((item) =>
      replyAlias(item.label, item.reply!, item.response!, item.headers!.type)
    ),
    ...banner("Handlers"),
    INTERNAL_ERROR,
    "",
    ...succeeding.flatMap((item) => successEnum(item)),
    ...failing.flatMap((item) => errorEnum(item, graph)),
    "/// The operations of the API, one method each.",
    "///",
    "/// A method returns the response, or fails. What an operation declares as",
    "/// an error is a variant of its error type, named as the status is; any",
    "/// other failure is an [`InternalError`], which every error converts into.",
    ...(succeeding.length > 0
      ? [
        "/// An operation that declares successes besides its response returns",
        "/// its success type instead, with a variant per status in the same way.",
      ]
      : []),
    ...(rendered.some(declaresHeaders)
      ? ["/// An answer that declares headers is returned with them."]
      : []),
    "pub trait Handlers: Send + Sync + 'static {",
  ];
  rendered.forEach((item, i) => {
    if (i > 0) lines.push("");
    lines.push(...handlerSignature(item));
  });
  lines.push("}", "");

  // Written before the router: what it does depends on the contract.
  const contractModule = data.render();
  lines.push(...banner("Router"));
  // The router and the contract grow with the API. Spread as the
  // arguments of one call, they overflow the stack (1,078 operations
  // were enough): appended one line at a time.
  append(lines, router(rendered, data.hasPatterns));
  lines.push("");
  const rejection = bytesRejection(rendered);
  for (const item of rendered) lines.push(...route(item, rejection), "");
  if (unnamed) {
    lines.push(
      "/// A status that has no name.",
      "fn status(code: u16) -> StatusCode {",
      "    StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)",
      "}",
      "",
    );
  }
  append(lines, contractModule);
  lines.push("", RUNTIME, "");
  if (streaming.length > 0) lines.push(STREAMS, "");

  return lines.join("\n");
}

/** The `use` lines of the module: only what its code names. */
function imports(rendered: readonly Rendered[], models: RustModels): string[] {
  const group = (path: string, names: string[]) =>
    names.length === 0
      ? []
      : names.length === 1
      ? [`use ${path}::${names[0]};`]
      : [`use ${path}::{${names.sort().join(", ")}};`];
  const any = (test: (item: Rendered) => boolean) => rendered.some(test);
  const failing = any((item) => item.errorEnum !== undefined);
  const streaming = any((item) => item.stream !== undefined);
  const silent = any((item) => !item.response && !item.stream);
  const responding = any((item) => !!item.response && !item.stream);
  const methods = [
    ...new Set(rendered.map((item) => item.operation.method.toLowerCase())),
  ];

  return [
    ...group("std::collections", [
      ...(models.usesMap ? ["BTreeMap"] : []),
      ...(any((item) => !!item.params) ? ["HashMap"] : []),
    ]),
    "use std::fmt;",
    "use std::future::Future;",
    ...(streaming ? ["use std::pin::Pin;"] : []),
    "use std::sync::Arc;",
    ...(streaming ? ["use std::time::Duration;"] : []),
    "",
    ...(any((item) => !!item.body) ? ["use axum::body::Bytes;"] : []),
    ...group("axum::extract::rejection", [
      ...(any((item) => !!item.body) && !stateAlone(rendered)
        ? ["BytesRejection"]
        : []),
      ...(any((item) => !!item.params) ? ["PathRejection"] : []),
    ]),
    ...group("axum::extract", [
      ...(any((item) => !!item.params) ? ["Path"] : []),
      ...(any((item) => !!item.query) ? ["Query"] : []),
      "State",
    ]),
    ...group("axum::http", [
      ...(any((item) => !!item.body || !!item.requestHeaders) || streaming
        ? ["HeaderMap"]
        : []),
      ...(failing || silent || responding ? ["StatusCode"] : []),
    ]),
    ...group("axum::response", [
      ...(silent ? ["IntoResponse"] : []),
      "Response",
    ]),
    ...group("axum::routing", methods),
    ...(streaming ? ["use futures_core::Stream;"] : []),
    "use serde::{Deserialize, Serialize};",
    ...(models.usesValue ? ["use serde_json::Value;"] : []),
  ];
}

/**
 * Whether `State` is all the module takes from `axum::extract`. Then
 * `use axum::extract::State;` and `use axum::extract::rejection::…;` are
 * two lines that rustfmt orders one way under the 2021 style edition
 * (ignoring case) and the other way under 2024 (by code point), and no
 * order or nesting of them passes both: `BytesRejection` is written by
 * its path instead (`bytesRejection()`). `PathRejection` comes with
 * `Path`, which is in braces with `State`.
 */
function stateAlone(rendered: readonly Rendered[]): boolean {
  return !rendered.some((item) => !!item.params || !!item.query);
}

/** The type of the rejection of a body, as the module can name it. */
function bytesRejection(rendered: readonly Rendered[]): string {
  return stateAlone(rendered)
    ? "axum::extract::rejection::BytesRejection"
    : "BytesRejection";
}

/** Whether an answer of an operation declares headers. */
function declaresHeaders(item: Rendered): boolean {
  return item.headers !== undefined ||
    [...item.successes, ...item.errors].some((declared) => declared.headers);
}

/**
 * What the handler of an operation succeeds with: its success enum; its
 * response, with the headers it declares for it; or those headers alone.
 */
function succeedsWith(item: Rendered): string {
  return item.successEnum ?? item.reply ?? item.headers?.type ??
    item.response ?? "()";
}

/** What a handler returns: the response or the success, or how it failed. */
function returns(item: Rendered): string {
  return `Result<${succeedsWith(item)}, ${item.errorEnum ?? "InternalError"}>`;
}

/**
 * The variant of an enum of statuses for one status, with its
 * documentation, as rustfmt writes it. It holds the body, the body and
 * the headers as a `WithHeaders`, or the headers alone.
 *
 * @param body The type of its body, if it has one.
 * @param headers The type of its headers, if it declares them.
 */
export function variantLines(
  status: string,
  variant: string,
  body: string | undefined,
  headers: string | undefined,
): string[] {
  const type = body && headers
    ? `WithHeaders<${body}, ${headers}>`
    : body ?? headers;
  const carries = body
    ? headers ? "with its body and headers" : "with its body"
    : headers
    ? "with its headers"
    : "without a body";
  return [
    `    /// ${status}, ${carries}.`,
    ...(type === undefined
      ? [`    ${variant},`]
      : wrapped(4, `${variant}(`, [type], "),")),
  ];
}

/**
 * The alias of the success of an operation that has a response and
 * declares headers for it: what its handler returns, and what a call to
 * it returns.
 *
 * @param label The operation, as documentation names it.
 */
export function replyAlias(
  label: string,
  name: string,
  response: string,
  headers: string,
): string[] {
  const type = `WithHeaders<${response}, ${headers}>;`;
  const line = `pub type ${name} = ${type}`;
  return [
    ...documentation(
      `The success of \`${label}\`: its response, and the headers it is ` +
        "answered with.",
    ),
    ...(line.length <= 100 ? [line] : [`pub type ${name} =`, `    ${type}`]),
    "",
  ];
}

/**
 * The answer to a success or an error that declares headers: the body
 * checked against the schema of its status, then the headers against
 * theirs.
 *
 * @param code The status, as a `StatusCode` expression.
 * @param body The call that answers with the body of `reply`, a
 *   `WithHeaders`; none for an answer without a body, where `headers` are
 *   what the handler returned.
 * @param borrowed Whether `headers` is a reference already: a variant of
 *   an enum the answer is made from by reference.
 */
function headedAnswer(
  code: string,
  headers: DeclaredHeaders,
  body: Call | undefined,
  borrowed = false,
): Call {
  return {
    call: "operation.headed(",
    args: [
      body ?? `${code}.into_response()`,
      `&contract::${headers.schema}`,
      body ? "&reply.headers" : borrowed ? "headers" : "&headers",
    ],
  };
}

function successEnum(item: Rendered): string[] {
  const name = item.successEnum!;
  return [
    ...documentation(
      `How \`${item.label}\` succeeds: with its response, or with a ` +
        "success it declares besides. Each is answered with its status, " +
        "its body checked against the schema of that status.",
    ),
    "#[derive(Debug, Clone, PartialEq)]",
    `pub enum ${name} {`,
    ...item.successes.flatMap((success) =>
      variantLines(
        success.status,
        success.variant,
        success.type,
        success.headers?.type,
      )
    ),
    "}",
    "",
    `impl ${name} {`,
    "    /// The status the success is answered with.",
    "    #[must_use]",
    "    pub fn status(&self) -> StatusCode {",
    "        match self {",
    ...item.successes.map((success) =>
      `            Self::${success.variant}${
        success.type || success.headers ? "(_)" : ""
      } => ${success.code},`
    ),
    "        }",
    "    }",
    "",
    "    fn respond(&self, operation: &runtime::Operation) -> Response {",
    "        match self {",
    ...item.successes.flatMap((success) => {
      const pattern = `Self::${success.variant}`;
      // The body, checked against the schema of its status; the response
      // is checked as the operation's own.
      const body = (value: string): Call =>
        success.schema
          ? {
            call: "operation.succeed(",
            args: [success.code, `&contract::${success.schema}`, value],
          }
          : { call: "operation.respond(", args: [success.code, value] };
      if (success.headers) {
        const bound = success.type ? "reply" : "headers";
        const answer = headedAnswer(
          success.code,
          success.headers,
          success.type ? body("&reply.body") : undefined,
          true,
        );
        return arm(12, `${pattern}(${bound})`, answer.call, answer.args);
      }
      if (!success.type) {
        return [`            ${pattern} => ${success.code}.into_response(),`];
      }
      const answer = body("body");
      return arm(12, `${pattern}(body)`, answer.call, answer.args);
    }),
    "        }",
    "    }",
    "}",
    "",
  ];
}

function errorEnum(item: Rendered, graph: TypeGraph): string[] {
  const name = item.errorEnum!;
  // A body converts into the error when its type says which variant it
  // is: a type of this module, in one variant only. Anything else (a
  // string, a number) already converts into `InternalError`. A variant
  // with headers is made with them, so its body alone does not convert.
  const defined = (type: string) => graph.definition(type) !== undefined;
  const bare = item.errors.filter((error) => !error.headers);
  const bodies = bare.map((error) =>
    graph.object(error.type)?.name ?? error.type
  );
  const convertible = bare.filter((error, i) => {
    const body = bodies[i]!;
    return defined(error.type) &&
      bodies.indexOf(body) === bodies.lastIndexOf(body);
  });

  return [
    `/// How \`${item.label}\` fails: the errors it declares, or outside the`,
    "/// contract.",
    "///",
    "/// A declared body converts into its variant and any error into",
    "/// `Internal`, so the question mark works on both. For that the type is",
    "/// not an error type itself.",
    "#[derive(Debug)]",
    `pub enum ${name} {`,
    ...item.errors.flatMap((error) =>
      variantLines(error.status, error.variant, error.type, error.headers?.type)
    ),
    "    /// Not part of the contract: a 500.",
    "    Internal(InternalError),",
    "}",
    "",
    `impl ${name} {`,
    "    /// The status the error is answered with.",
    "    #[must_use]",
    "    pub fn status(&self) -> StatusCode {",
    "        match self {",
    ...item.errors.map((error) =>
      `            Self::${error.variant}(_) => ${error.code},`
    ),
    "            Self::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,",
    "        }",
    "    }",
    "",
    "    fn respond(&self, operation: &runtime::Operation) -> Response {",
    "        match self {",
    ...item.errors.flatMap((error) => {
      const fail = (value: string): Call => ({
        call: "operation.fail(",
        args: [error.code, `&contract::${error.schema}`, value],
      });
      const answer = error.headers
        ? headedAnswer(error.code, error.headers, fail("&reply.body"))
        : fail("body");
      const bound = error.headers ? "reply" : "body";
      return arm(
        12,
        `Self::${error.variant}(${bound})`,
        answer.call,
        answer.args,
      );
    }),
    "            Self::Internal(error) => operation.internal(error),",
    "        }",
    "    }",
    "}",
    "",
    ...convertible.flatMap((error) => [
      `impl From<${error.type}> for ${name} {`,
      `    fn from(body: ${error.type}) -> Self {`,
      `        Self::${error.variant}(body)`,
      "    }",
      "}",
      "",
    ]),
    `impl<E: Into<Box<dyn std::error::Error + Send + Sync>>> From<E> for ${name} {`,
    "    fn from(error: E) -> Self {",
    "        Self::Internal(InternalError::from(error))",
    "    }",
    "}",
    "",
  ];
}

/**
 * A match arm that is a call, as rustfmt writes it: an argument per line
 * when the arguments are wider than rustfmt's `fn_call_width`; otherwise
 * on one line, or the call in a block when the line is too long.
 */
export function arm(
  indent: number,
  pattern: string,
  open: string,
  args: readonly Expression[],
): string[] {
  const pad = " ".repeat(indent);
  const flat = args.map(oneLine).join(", ");
  const call = `${open}${flat})`;
  if (flat.length <= 60) {
    return `${pad}${pattern} => ${call},`.length <= 100
      ? [`${pad}${pattern} => ${call},`]
      : [`${pad}${pattern} => {`, `${pad}    ${call}`, `${pad}}`];
  }
  return [
    `${pad}${pattern} => ${open}`,
    ...args.flatMap((arg) => expression(indent + 4, arg, ",")),
    `${pad}),`,
  ];
}

/** A call: what opens it (`operation.fail(`) and its arguments. */
export interface Call {
  readonly call: string;
  readonly args: readonly Expression[];
}

/** An expression of a statement: text, or a call rustfmt may break. */
export type Expression = string | Call;

/** An expression on one line. */
function oneLine(expression: Expression): string {
  return typeof expression === "string"
    ? expression
    : `${expression.call}${expression.args.map(oneLine).join(", ")})`;
}

/**
 * An expression that starts a line, followed by `end`, as rustfmt writes
 * it: a call on one line when its arguments are no wider than
 * `fn_call_width` and the line fits, else an argument per line.
 */
function expression(indent: number, value: Expression, end: string): string[] {
  const pad = " ".repeat(indent);
  const line = `${pad}${oneLine(value)}${end}`;
  if (typeof value === "string") return [line];
  if (value.args.map(oneLine).join(", ").length <= 60 && line.length <= 100) {
    return [line];
  }
  return [
    `${pad}${value.call}`,
    ...value.args.flatMap((arg) => expression(indent + 4, arg, ",")),
    `${pad})${end}`,
  ];
}

/** The arguments a handler takes, in a fixed order. */
function handlerArguments(item: Rendered): string[] {
  return [
    ...(item.params ? [`params: ${item.params}`] : []),
    ...(item.query ? [`query: ${item.query}`] : []),
    ...(item.body ? [`body: ${item.body}`] : []),
    ...(item.requestHeaders ? [`headers: ${item.requestHeaders}`] : []),
  ];
}

/** The enum of a stream's events, and what the stream writer asks of it. */
function eventEnum(item: Rendered): string[] {
  const { events, variants } = item.stream!;
  const match = (value: (variant: typeof variants[number]) => string) => [
    "        match self {",
    ...variants.map((variant) =>
      `            Self::${variant.variant}(_) => ${value(variant)},`
    ),
    "        }",
  ];
  return [
    `/// The events of \`${item.label}\`.`,
    "#[derive(Debug, Clone, PartialEq, Serialize)]",
    // Written as its data: the name of an event is not part of it.
    "#[serde(untagged)]",
    `pub enum ${events} {`,
    ...variants.flatMap((variant) => [
      `    /// The event \`${variant.name}\`.`,
      `    ${variant.variant}(${variant.type}),`,
    ]),
    "}",
    "",
    `impl streams::Declared for ${events} {`,
    "    fn name(&self) -> &'static str {",
    ...match((variant) => JSON.stringify(variant.name)),
    "    }",
    "",
    "    fn schema(&self) -> &'static runtime::Schema {",
    ...match((variant) => `&contract::${variant.schema}`),
    "    }",
    "}",
    "",
  ];
}

function handlerSignature(item: Rendered): string[] {
  const { operation } = item;
  const summary = operation.summary ?? operation.description;
  if (item.stream) {
    return [
      ...documentation(
        `\`${item.label}\`: a stream of events.${
          summary ? ` ${summary.split("\n")[0]}` : ""
        }\n\n` +
          "A client that reconnects says which event it saw last: its id is " +
          "`last_event_id`, and `None` on a first connection.",
        4,
      ),
      ...wrapped(
        4,
        `fn ${item.method}(`,
        ["&self", ...handlerArguments(item), "last_event_id: Option<String>"],
        `) -> impl Future<Output = Result<EventStream<${item.stream.events}>, InternalError>> + Send;`,
      ),
    ];
  }
  return [
    ...documentation(
      `\`${item.label}\`${summary ? `: ${summary.split("\n")[0]}` : ""}`,
      4,
    ),
    ...wrapped(
      4,
      `fn ${item.method}(`,
      ["&self", ...handlerArguments(item)],
      `) -> impl Future<Output = ${returns(item)}> + Send;`,
    ),
  ];
}

function route(item: Rendered, rejection: string): string[] {
  const extractors = ["State(handlers): State<Arc<H>>"];
  // What axum itself can refuse is taken as a `Result`, and answered in
  // the shape of every other refusal.
  if (item.params) {
    extractors.push(
      "path: Result<Path<HashMap<String, String>>, PathRejection>",
    );
  }
  if (item.query) {
    extractors.push("Query(pairs): Query<Vec<(String, String)>>");
  }
  if (item.body || item.stream || item.requestHeaders) {
    extractors.push("headers: HeaderMap");
  }
  if (item.body) {
    extractors.push(`bytes: Result<Bytes, ${rejection}>`);
  }

  const read = (name: string, expression: string) => [
    `    let ${name} = ${expression}?;`,
  ];
  const passed = [
    ...(item.params ? ["params"] : []),
    ...(item.query ? ["query"] : []),
    ...(item.body ? ["body"] : []),
    ...(item.requestHeaders ? ["headers"] : []),
  ];
  if (item.stream) passed.push("last_event_id");
  const call = `handlers.${item.method}(${passed.join(", ")}).await`;
  const { keepAlive } = item.stream ?? {};

  return [
    ...wrapped(
      0,
      `async fn ${item.route}<H: Handlers>(`,
      extractors,
      ") -> Result<Response, runtime::Refused> {",
    ),
    `    let operation = &contract::${item.constant};`,
    // In the order the TypeScript handlers check: body, query, path,
    // headers. The typed headers take the name of the map they are read
    // from, which is not needed after them.
    ...(item.body ? read("body", "operation.body(&headers, bytes)") : []),
    ...(item.query ? read("query", "operation.query(pairs)") : []),
    ...(item.params ? read("params", "operation.params(path)") : []),
    ...(item.stream
      ? ["    let last_event_id = streams::last_event_id(&headers);"]
      : []),
    ...(item.requestHeaders
      ? read("headers", "operation.headers(&headers)")
      : []),
    `    Ok(match ${call} {`,
    ...(item.stream
      ? arm(8, "Ok(events)", "streams::respond(", [
        "operation.name",
        "events",
        keepAlive === undefined
          ? "None"
          : `Some(Duration::from_millis(${keepAlive}))`,
      ])
      : item.headers
      ? ownHeaded(item, item.headers)
      : [
        item.successEnum
          ? "        Ok(success) => success.respond(operation),"
          : item.response
          ? `        Ok(response) => operation.respond(${item.success}, &response),`
          : `        Ok(()) => ${item.success}.into_response(),`,
      ]),
    item.errorEnum
      ? "        Err(error) => error.respond(operation),"
      : "        Err(error) => operation.internal(&error),",
    "    })",
    "}",
  ];
}

/**
 * The arm of a route for the success of an operation that declares
 * headers for it: the reply, or the headers alone without a response.
 */
function ownHeaded(item: Rendered, headers: DeclaredHeaders): string[] {
  const answer = headedAnswer(
    item.success,
    headers,
    item.response
      ? {
        call: "operation.respond(",
        args: [item.success, "&reply.body"],
      }
      : undefined,
  );
  const bound = item.response ? "reply" : "headers";
  return arm(8, `Ok(${bound})`, answer.call, answer.args);
}

function router(
  rendered: readonly Rendered[],
  patterns: boolean,
): string[] {
  const panics = (text: readonly string[]) =>
    patterns ? ["///", "/// # Panics", "///", ...text] : [];
  return [
    "/// The operations as routes that call the given handlers.",
    ...panics(["/// As [`router_from_arc`] does."]),
    "pub fn router<H: Handlers>(handlers: H) -> axum::Router {",
    "    router_from_arc(Arc::new(handlers))",
    "}",
    "",
    "/// [`router`], for handlers that something else holds as well.",
    ...panics([
      "/// If a pattern of the contract is not one this module's regular",
      "/// expression engine can compile. It is found here, when the server",
      "/// starts, and not by the first request that reaches it.",
    ]),
    "pub fn router_from_arc<H: Handlers>(handlers: Arc<H>) -> axum::Router {",
    ...(patterns ? ["    runtime::compile(contract::PATTERNS);"] : []),
    "    axum::Router::new()",
    // One line per operation; axum joins the methods of a path.
    ...rendered.flatMap((item) =>
      wrapped(
        8,
        ".route(",
        [
          JSON.stringify(axumPath(item.operation.path)),
          `${item.operation.method.toLowerCase()}(${item.route}::<H>)`,
        ],
        ")",
      )
    ),
    // Around every route: a path that cannot be decoded is refused before
    // anything else of the request is read.
    "        .layer(axum::middleware::from_fn(runtime::well_formed))",
    "        .with_state(handlers)",
    "}",
  ];
}
