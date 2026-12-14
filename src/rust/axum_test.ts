/**
 * The axum module as source: its handlers, error types, routes and
 * imports.
 *
 * These tests compare text. That the text compiles and behaves is
 * established by `./scripts/test-rust`; two of the rules tested here
 * (which bodies convert into an error type) exist because the other
 * choice does not compile.
 */

import { assertEquals } from "@std/assert";

import type { Contract, ContractOperation } from "../contract/index.ts";
import { renderAxum } from "./axum.ts";

const NOTE = {
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
};
const NOT_FOUND = {
  type: "object",
  properties: { missing: { type: "string" } },
  required: ["missing"],
};

function operation(
  parts: Partial<ContractOperation> & { operationId: string },
): ContractOperation {
  return { method: "GET", path: "/notes", pathParams: [], ...parts };
}

function render(...operations: ContractOperation[]): string[] {
  const contract: Contract = { version: 1, operations };
  return renderAxum(contract).split("\n");
}

/** The lines from the one that starts with `start` to the next `}`. */
function block(lines: readonly string[], start: string): string[] {
  const from = lines.findIndex((line) => line.startsWith(start));
  const to = lines.findIndex((line, i) => i > from && line === "}");
  return from < 0 ? [] : lines.slice(from, to + 1);
}

Deno.test("rust axum: every handler can fail; what is not declared is an InternalError", () => {
  const lines = render(
    operation({ operationId: "notesList", response: NOTE }),
    operation({
      operationId: "notesRetrieve",
      path: "/notes/{id}",
      pathParams: [{ name: "id", catchAll: false }],
      response: NOTE,
      errors: { 404: NOT_FOUND },
    }),
    operation({ operationId: "notesClear", method: "DELETE" }),
  );
  assertEquals(block(lines, "pub trait Handlers").slice(1), [
    "    /// `GET /notes`",
    "    fn notes_list(&self) -> impl Future<Output = Result<NotesListResponse, InternalError>> + Send;",
    "",
    "    /// `GET /notes/{id}`",
    "    fn notes_retrieve(",
    "        &self,",
    "        params: NotesRetrieveParams,",
    "    ) -> impl Future<Output = Result<NotesRetrieveResponse, NotesRetrieveError>> + Send;",
    "",
    "    /// `DELETE /notes`",
    "    fn notes_clear(&self) -> impl Future<Output = Result<(), InternalError>> + Send;",
    "}",
  ]);

  // A route answers a failure as the operation says, or as a 500.
  assertEquals(block(lines, "async fn notes_list<H: Handlers>").slice(-5), [
    "    Ok(match handlers.notes_list().await {",
    "        Ok(response) => operation.respond(StatusCode::OK, &response),",
    "        Err(error) => operation.internal(&error),",
    "    })",
    "}",
  ]);
  // What axum itself may refuse is taken as a `Result`; a refusal leaves
  // the function at the question mark.
  assertEquals(block(lines, "async fn notes_retrieve<H: Handlers>"), [
    "async fn notes_retrieve<H: Handlers>(",
    "    State(handlers): State<Arc<H>>,",
    "    path: Result<Path<HashMap<String, String>>, PathRejection>,",
    ") -> Result<Response, runtime::Refused> {",
    "    let operation = &contract::NOTES_RETRIEVE;",
    "    let params = operation.params(path)?;",
    "    Ok(match handlers.notes_retrieve(params).await {",
    "        Ok(response) => operation.respond(StatusCode::OK, &response),",
    "        Err(error) => error.respond(operation),",
    "    })",
    "}",
  ]);
  assertEquals(block(lines, "async fn notes_clear<H: Handlers>").slice(-5), [
    "    Ok(match handlers.notes_clear().await {",
    "        Ok(()) => StatusCode::NO_CONTENT.into_response(),",
    "        Err(error) => operation.internal(&error),",
    "    })",
    "}",
  ]);
});

Deno.test("rust axum: an error type has a variant per status, named as the status is", () => {
  const lines = render(operation({
    operationId: "notesRetrieve",
    response: NOTE,
    errors: { 404: NOT_FOUND, 499: { type: "string" } },
  }));
  assertEquals(block(lines, "pub enum NotesRetrieveError"), [
    "pub enum NotesRetrieveError {",
    "    /// 404, with its body.",
    "    NotFound(NotesRetrieveError404),",
    "    /// 499, with its body.",
    "    Status499(String),",
    "    /// Not part of the contract: a 500.",
    "    Internal(InternalError),",
    "}",
  ]);
  assertEquals(
    lines.filter((line) =>
      line.includes("=> StatusCode::") || /=> status\(/.test(line)
    )
      .map((line) => line.trim()),
    [
      "Self::NotFound(_) => StatusCode::NOT_FOUND,",
      // A status without a name in `http`.
      "Self::Status499(_) => status(499),",
      "Self::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,",
    ],
  );
  assertEquals(lines.includes("fn status(code: u16) -> StatusCode {"), true);

  // Each body is checked against the schema declared for its status,
  // which the generator names; nothing is looked up when a request fails.
  assertEquals(block(lines, "    fn respond("), [
    "    fn respond(&self, operation: &runtime::Operation) -> Response {",
    "        match self {",
    "            Self::NotFound(body) => operation.fail(",
    "                StatusCode::NOT_FOUND,",
    "                &contract::NOTES_RETRIEVE_ERROR404,",
    "                body,",
    "            ),",
    "            Self::Status499(body) => {",
    "                operation.fail(status(499), &contract::NOTES_RETRIEVE_ERROR499, body)",
    "            }",
    "            Self::Internal(error) => operation.internal(error),",
    "        }",
    "    }",
    "}",
  ]);
});

Deno.test("rust axum: a body converts into the error only when its type says which variant", () => {
  const conversions = (errors: ContractOperation["errors"]) =>
    render(operation({ operationId: "notesRetrieve", response: NOTE, errors }))
      .filter((line) => line.startsWith("impl") && line.includes("From<"));
  const any =
    "impl<E: Into<Box<dyn std::error::Error + Send + Sync>>> From<E> for NotesRetrieveError {";
  const internal =
    "impl<E: Into<Box<dyn std::error::Error + Send + Sync>>> From<E> for InternalError {";

  // A type of the module: `?` on it gives its variant.
  assertEquals(conversions({ 404: NOT_FOUND }), [
    internal,
    "impl From<NotesRetrieveError404> for NotesRetrieveError {",
    any,
  ]);

  // A string converts into any error already (E0119 if it were written
  // again), so its variant is written out by the handler.
  assertEquals(conversions({ 404: NOT_FOUND, 409: { type: "string" } }), [
    internal,
    "impl From<NotesRetrieveError404> for NotesRetrieveError {",
    any,
  ]);

  // The same body for two statuses does not say which.
  assertEquals(conversions({ 404: NOT_FOUND, 410: NOT_FOUND }), [
    internal,
    any,
  ]);
});

Deno.test("rust axum: the module imports what its code names, and no more", () => {
  const imports = (...operations: ContractOperation[]) =>
    render(...operations).filter((line) => line.startsWith("use "));

  assertEquals(
    imports(operation({ operationId: "notesList", response: NOTE })),
    [
      "use std::fmt;",
      "use std::future::Future;",
      "use std::sync::Arc;",
      "use axum::extract::State;",
      "use axum::http::StatusCode;",
      "use axum::response::Response;",
      "use axum::routing::get;",
      "use serde::{Deserialize, Serialize};",
    ],
  );

  assertEquals(
    imports(
      operation({
        operationId: "notesUpdate",
        method: "PUT",
        path: "/notes/{id}",
        pathParams: [{ name: "id", catchAll: false }],
        query: {
          type: "object",
          properties: { dry: { type: "boolean" } },
        },
        body: {
          type: "object",
          properties: {
            meta: { type: "object", additionalProperties: {} },
          },
        },
        errors: { 404: NOT_FOUND },
      }),
    ),
    [
      "use std::collections::{BTreeMap, HashMap};",
      "use std::fmt;",
      "use std::future::Future;",
      "use std::sync::Arc;",
      "use axum::body::Bytes;",
      "use axum::extract::rejection::{BytesRejection, PathRejection};",
      "use axum::extract::{Path, Query, State};",
      "use axum::http::{HeaderMap, StatusCode};",
      "use axum::response::{IntoResponse, Response};",
      "use axum::routing::put;",
      "use serde::{Deserialize, Serialize};",
      "use serde_json::Value;",
    ],
  );
});

Deno.test("rust axum: one route per operation; a catch-all is written as axum writes it", () => {
  const lines = render(
    operation({ operationId: "notesList", response: NOTE }),
    operation({ operationId: "notesCreate", method: "POST", response: NOTE }),
    operation({
      operationId: "filesRetrieve",
      path: "/files/{+path}",
      pathParams: [{ name: "path", catchAll: true }],
      response: NOTE,
    }),
  );
  assertEquals(block(lines, "pub fn router<H: Handlers>"), [
    "pub fn router<H: Handlers>(handlers: H) -> axum::Router {",
    "    router_from_arc(Arc::new(handlers))",
    "}",
  ]);
  // For handlers that something else holds as well.
  assertEquals(block(lines, "pub fn router_from_arc<H: Handlers>"), [
    "pub fn router_from_arc<H: Handlers>(handlers: Arc<H>) -> axum::Router {",
    "    axum::Router::new()",
    '        .route("/notes", get(notes_list::<H>))',
    '        .route("/notes", post(notes_create::<H>))',
    '        .route("/files/{*path}", get(files_retrieve::<H>))',
    // A path that cannot be decoded is refused before a route reads
    // anything of the request.
    "        .layer(axum::middleware::from_fn(runtime::well_formed))",
    "        .with_state(handlers)",
    "}",
  ]);
});

Deno.test("rust axum: the router compiles the contract's patterns, and says that it may panic", () => {
  const withPattern = render(operation({
    operationId: "notesCreate",
    method: "POST",
    body: {
      type: "object",
      properties: { code: { type: "string", pattern: "^\\d+$" } },
    },
    response: NOTE,
  }));
  const at = withPattern.findIndex((line) =>
    line.startsWith("pub fn router_from_arc")
  );
  assertEquals(
    withPattern[at + 1],
    "    runtime::compile(contract::PATTERNS);",
  );
  assertEquals(withPattern.slice(at - 6, at)[1], "/// # Panics");

  // No pattern: nothing to compile, and nothing to warn of.
  const without = render(
    operation({ operationId: "notesList", response: NOTE }),
  );
  assertEquals(
    without.some((line) => line.includes("runtime::compile")),
    false,
  );
  assertEquals(without.includes("/// # Panics"), false);
});

Deno.test("rust axum: an event stream is an enum of its events and a handler that returns a stream", () => {
  const lines = render(
    operation({ operationId: "notesList", response: NOTE }),
    operation({
      operationId: "ticksList",
      path: "/ticks",
      query: {
        type: "object",
        properties: { count: { type: "integer" } },
      },
      events: {
        tick: { type: "object", properties: { n: { type: "integer" } } },
        "all-done": {
          type: "object",
          properties: { total: { type: "integer" } },
        },
      },
      keepAlive: 40,
    }),
  );

  // A variant per event, with the type of its data. Written as that
  // data: the name is not part of it.
  assertEquals(block(lines, "pub enum TicksListEvent"), [
    "pub enum TicksListEvent {",
    "    /// The event `tick`.",
    "    Tick(TicksListTickData),",
    "    /// The event `all-done`.",
    "    AllDone(TicksListAllDoneData),",
    "}",
  ]);
  const at = lines.indexOf("pub enum TicksListEvent {");
  assertEquals(lines.slice(at - 2, at), [
    "#[derive(Debug, Clone, PartialEq, Serialize)]",
    "#[serde(untagged)]",
  ]);
  // What the stream writer asks of an event: its name and its schema.
  assertEquals(
    lines.filter((line) => line.startsWith("            Self::AllDone")),
    [
      '            Self::AllDone(_) => "all-done",',
      "            Self::AllDone(_) => &contract::TICKS_LIST_ALL_DONE_DATA,",
    ],
  );

  // The handler takes the id a client resumes after, and returns the
  // stream; it can still fail before the stream begins.
  const method = lines.findIndex((line) => line === "    fn ticks_list(");
  assertEquals(lines.slice(method, method + 5), [
    "    fn ticks_list(",
    "        &self,",
    "        query: TicksListQuery,",
    "        last_event_id: Option<String>,",
    "    ) -> impl Future<Output = Result<EventStream<TicksListEvent>, InternalError>> + Send;",
  ]);

  // The request is checked before the stream begins.
  assertEquals(block(lines, "async fn ticks_list<H: Handlers>"), [
    "async fn ticks_list<H: Handlers>(",
    "    State(handlers): State<Arc<H>>,",
    "    Query(pairs): Query<Vec<(String, String)>>,",
    "    headers: HeaderMap,",
    ") -> Result<Response, runtime::Refused> {",
    "    let operation = &contract::TICKS_LIST;",
    "    let query = operation.query(pairs)?;",
    "    let last_event_id = streams::last_event_id(&headers);",
    "    Ok(match handlers.ticks_list(query, last_event_id).await {",
    "        Ok(events) => streams::respond(operation.name, events, Some(Duration::from_millis(40))),",
    "        Err(error) => operation.internal(&error),",
    "    })",
    "}",
  ]);

  // What streams need is there, and named in the documentation.
  for (
    const line of [
      "pub struct Event<T> {",
      "mod streams {",
      "use futures_core::Stream;",
      "//! # Event streams",
    ]
  ) {
    assertEquals(lines.includes(line), true, line);
  }

  // Without a stream none of it is.
  const without = render(
    operation({ operationId: "notesList", response: NOTE }),
  );
  for (const line of ["pub struct Event<T> {", "mod streams {"]) {
    assertEquals(without.includes(line), false, line);
  }
  assertEquals(
    without.some((line) => line.includes("futures")),
    false,
  );

  // The documentation names what a crate with the module needs and what
  // a client is answered.
  for (const heading of ["//! # Crates", "//! # Types", "//! # Answers"]) {
    assertEquals(lines.includes(heading), true, heading);
  }
});

Deno.test("rust axum: a success is answered with the status the operation sets", () => {
  const lines = render(
    operation({
      operationId: "notesCreate",
      method: "POST",
      response: NOTE,
      status: 201,
    }),
    operation({
      operationId: "notesTouch",
      method: "POST",
      path: "/notes/touch",
      status: 202,
    }),
  );
  assertEquals(block(lines, "async fn notes_create<H: Handlers>").slice(-5), [
    "    Ok(match handlers.notes_create().await {",
    "        Ok(response) => operation.respond(StatusCode::CREATED, &response),",
    "        Err(error) => operation.internal(&error),",
    "    })",
    "}",
  ]);
  assertEquals(block(lines, "async fn notes_touch<H: Handlers>").slice(-5), [
    "    Ok(match handlers.notes_touch().await {",
    "        Ok(()) => StatusCode::ACCEPTED.into_response(),",
    "        Err(error) => operation.internal(&error),",
    "    })",
    "}",
  ]);
});

Deno.test("rust axum: declared successes are a success type, a variant per status", () => {
  const QUEUED = {
    type: "object",
    properties: { queued: { type: "boolean" } },
    required: ["queued"],
  };
  const lines = render(
    operation({
      operationId: "notesUpdate",
      method: "PUT",
      path: "/notes/{id}",
      pathParams: [{ name: "id", catchAll: false }],
      response: NOTE,
      successes: { 201: NOTE, 202: QUEUED },
      errors: { 404: NOT_FOUND },
    }),
    // Without a response, the operation's own success has no body.
    operation({
      operationId: "notesTouch",
      method: "POST",
      successes: { 200: { type: "string" } },
    }),
  );
  assertEquals(block(lines, "pub enum NotesUpdateSuccess"), [
    "pub enum NotesUpdateSuccess {",
    "    /// 200, with its body.",
    "    Ok(NotesUpdateResponse),",
    "    /// 201, with its body.",
    "    Created(NotesUpdateResponse201),",
    "    /// 202, with its body.",
    "    Accepted(NotesUpdateResponse202),",
    "}",
  ]);
  // The operation's own success is checked against its response; one
  // declared besides, against the schema of its status (here the one of
  // the path parameters too: a schema written once is one static).
  assertEquals(block(lines, "impl NotesUpdateSuccess {"), [
    "impl NotesUpdateSuccess {",
    "    /// The status the success is answered with.",
    "    #[must_use]",
    "    pub fn status(&self) -> StatusCode {",
    "        match self {",
    "            Self::Ok(_) => StatusCode::OK,",
    "            Self::Created(_) => StatusCode::CREATED,",
    "            Self::Accepted(_) => StatusCode::ACCEPTED,",
    "        }",
    "    }",
    "",
    "    fn respond(&self, operation: &runtime::Operation) -> Response {",
    "        match self {",
    "            Self::Ok(body) => operation.respond(StatusCode::OK, body),",
    "            Self::Created(body) => {",
    "                operation.succeed(StatusCode::CREATED, &contract::NOTES_UPDATE_PARAMS, body)",
    "            }",
    "            Self::Accepted(body) => operation.succeed(",
    "                StatusCode::ACCEPTED,",
    "                &contract::NOTES_UPDATE_RESPONSE202,",
    "                body,",
    "            ),",
    "        }",
    "    }",
    "}",
  ]);
  assertEquals(block(lines, "pub enum NotesTouchSuccess"), [
    "pub enum NotesTouchSuccess {",
    "    /// 200, with its body.",
    "    Ok(String),",
    "    /// 204, without a body.",
    "    NoContent,",
    "}",
  ]);
  assertEquals(
    lines.includes(
      "            Self::NoContent => StatusCode::NO_CONTENT.into_response(),",
    ),
    true,
  );

  // The handler returns the success type and still fails with the error
  // type; the route answers each as it says.
  assertEquals(
    lines.includes(
      "    ) -> impl Future<Output = Result<NotesUpdateSuccess, NotesUpdateError>> + Send;",
    ),
    true,
  );
  assertEquals(block(lines, "async fn notes_update<H: Handlers>").slice(-5), [
    "    Ok(match handlers.notes_update(params).await {",
    "        Ok(success) => success.respond(operation),",
    "        Err(error) => error.respond(operation),",
    "    })",
    "}",
  ]);
  assertEquals(
    lines.includes(
      "//! | another declared success | the handler returned that success | its body |",
    ),
    true,
  );
});

Deno.test("rust axum: an operation without declared successes is written as before", () => {
  const retrieve = operation({
    operationId: "notesRetrieve",
    path: "/notes/{id}",
    pathParams: [{ name: "id", catchAll: false }],
    response: NOTE,
    errors: { 404: NOT_FOUND },
  });
  const alone = render(retrieve);
  const beside = render(
    retrieve,
    operation({
      operationId: "notesUpdate",
      method: "PUT",
      path: "/notes/{id}",
      pathParams: [{ name: "id", catchAll: false }],
      response: NOTE,
      successes: { 201: NOTE },
    }),
  );
  // Its route and its error type are the same next to an operation that
  // declares successes; its handler returns the response.
  for (
    const start of ["async fn notes_retrieve<H", "impl NotesRetrieveError"]
  ) {
    assertEquals(block(beside, start), block(alone, start), start);
  }
  assertEquals(block(alone, "async fn notes_retrieve<H").slice(-4), [
    "        Ok(response) => operation.respond(StatusCode::OK, &response),",
    "        Err(error) => error.respond(operation),",
    "    })",
    "}",
  ]);
  const signature =
    "    ) -> impl Future<Output = Result<NotesRetrieveResponse, NotesRetrieveError>> + Send;";
  assertEquals(alone.includes(signature), true);
  assertEquals(beside.includes(signature), true);
  // A module without them names no success type and says nothing of one.
  assertEquals(alone.filter((line) => line.includes("Success")), []);
  assertEquals(
    alone.filter((line) =>
      line.includes("declared success") || line.includes("success type")
    ),
    [],
  );
});

const LOCATION = {
  type: "object",
  properties: { location: { type: "string" } },
  required: ["location"],
  additionalProperties: false,
};
const RETRY = {
  type: "object",
  properties: { "retry-after": { type: "integer", minimum: 0 } },
  additionalProperties: false,
};

/** A create that says where, and may say when to come back; a clear. */
const HEADED = [
  operation({
    operationId: "notesCreate",
    method: "POST",
    body: NOTE,
    response: NOTE,
    status: 201,
    headers: { 201: LOCATION, 503: RETRY },
    errors: { 503: NOT_FOUND },
  }),
  operation({
    operationId: "notesClear",
    method: "DELETE",
    headers: { 204: RETRY },
  }),
];

Deno.test("rust axum: declared headers are a struct, returned with the body and checked on the way out", () => {
  const lines = render(...HEADED);
  // A struct per header schema, a member per header; one with no
  // required header is a Default.
  assertEquals(block(lines, "pub struct NotesCreateHeaders201"), [
    "pub struct NotesCreateHeaders201 {",
    "    pub location: String,",
    "}",
  ]);
  assertEquals(block(lines, "pub struct NotesCreateHeaders503"), [
    "pub struct NotesCreateHeaders503 {",
    "    #[serde(",
    '        rename = "retry-after",',
    "        default,",
    '        skip_serializing_if = "Option::is_none"',
    "    )]",
    "    pub retry_after: Option<u64>,",
    "}",
  ]);
  assertEquals(
    lines.includes(
      "#[derive(Debug, Clone, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]",
    ),
    true,
  );

  // The success of the response, with its headers, under an alias; the
  // headers alone where there is no response.
  assertEquals(
    lines.includes(
      "pub type NotesCreateReply = WithHeaders<NotesCreateResponse, NotesCreateHeaders201>;",
    ),
    true,
  );
  assertEquals(block(lines, "pub struct WithHeaders<T, H>"), [
    "pub struct WithHeaders<T, H> {",
    "    /// The body.",
    "    pub body: T,",
    "    /// The headers, a member each.",
    "    pub headers: H,",
    "}",
  ]);
  assertEquals(block(lines, "pub trait Handlers").slice(1), [
    "    /// `POST /notes`",
    "    fn notes_create(",
    "        &self,",
    "        body: NotesCreateBody,",
    "    ) -> impl Future<Output = Result<NotesCreateReply, NotesCreateError>> + Send;",
    "",
    "    /// `DELETE /notes`",
    "    fn notes_clear(",
    "        &self,",
    "    ) -> impl Future<Output = Result<NotesClearHeaders204, InternalError>> + Send;",
    "}",
  ]);

  // The body is checked as before, then the headers, against the schema
  // of the status.
  assertEquals(block(lines, "async fn notes_create<H").slice(-9), [
    "    Ok(match handlers.notes_create(body).await {",
    "        Ok(reply) => operation.headed(",
    "            operation.respond(StatusCode::CREATED, &reply.body),",
    "            &contract::NOTES_CREATE_HEADERS201,",
    "            &reply.headers,",
    "        ),",
    "        Err(error) => error.respond(operation),",
    "    })",
    "}",
  ]);
  assertEquals(block(lines, "async fn notes_clear<H").slice(-9), [
    "    Ok(match handlers.notes_clear().await {",
    "        Ok(headers) => operation.headed(",
    "            StatusCode::NO_CONTENT.into_response(),",
    "            &contract::NOTES_CREATE_HEADERS503,",
    "            &headers,",
    "        ),",
    "        Err(error) => operation.internal(&error),",
    "    })",
    "}",
  ]);

  // An error that declares headers carries them, and its body alone does
  // not convert into the error.
  assertEquals(block(lines, "pub enum NotesCreateError").slice(1, 3), [
    "    /// 503, with its body and headers.",
    "    ServiceUnavailable(WithHeaders<NotesCreateError503, NotesCreateHeaders503>),",
  ]);
  assertEquals(block(lines, "impl NotesCreateError").slice(-15), [
    "    fn respond(&self, operation: &runtime::Operation) -> Response {",
    "        match self {",
    "            Self::ServiceUnavailable(reply) => operation.headed(",
    "                operation.fail(",
    "                    StatusCode::SERVICE_UNAVAILABLE,",
    "                    &contract::NOTES_CREATE_ERROR503,",
    "                    &reply.body,",
    "                ),",
    "                &contract::NOTES_CREATE_HEADERS503,",
    "                &reply.headers,",
    "            ),",
    "            Self::Internal(error) => operation.internal(error),",
    "        }",
    "    }",
    "}",
  ]);
  assertEquals(
    lines.filter((line) => line.startsWith("impl From<NotesCreateError503>")),
    [],
  );
  // The schemas of the headers are statics of the contract.
  assertEquals(
    lines.filter((line) => line.includes("static NOTES_CREATE_HEADERS")),
    [
      "    pub(super) static NOTES_CREATE_HEADERS201: Schema = Schema {",
      "    pub(super) static NOTES_CREATE_HEADERS503: Schema = Schema {",
    ],
  );
});

Deno.test("rust axum: a declared success and an answer without a body carry their headers", () => {
  const lines = render(
    operation({
      operationId: "flagsUpdate",
      method: "PUT",
      successes: { 200: NOTE },
      headers: { 200: LOCATION, 204: RETRY },
    }),
  );
  assertEquals(block(lines, "pub enum FlagsUpdateSuccess").slice(1), [
    "    /// 200, with its body and headers.",
    "    Ok(WithHeaders<FlagsUpdateResponse200, FlagsUpdateHeaders200>),",
    "    /// 204, with its headers.",
    "    NoContent(FlagsUpdateHeaders204),",
    "}",
  ]);
  // Made from a variant by reference: its headers are one already.
  assertEquals(block(lines, "impl FlagsUpdateSuccess").slice(-19), [
    "    fn respond(&self, operation: &runtime::Operation) -> Response {",
    "        match self {",
    "            Self::Ok(reply) => operation.headed(",
    "                operation.succeed(",
    "                    StatusCode::OK,",
    "                    &contract::FLAGS_UPDATE_RESPONSE200,",
    "                    &reply.body,",
    "                ),",
    "                &contract::FLAGS_UPDATE_HEADERS200,",
    "                &reply.headers,",
    "            ),",
    "            Self::NoContent(headers) => operation.headed(",
    "                StatusCode::NO_CONTENT.into_response(),",
    "                &contract::FLAGS_UPDATE_HEADERS204,",
    "                headers,",
    "            ),",
    "        }",
    "    }",
    "}",
  ]);
});

Deno.test("rust axum: an operation without declared headers is written as before", () => {
  const retrieve = operation({
    operationId: "notesRetrieve",
    path: "/notes/{id}",
    pathParams: [{ name: "id", catchAll: false }],
    response: NOTE,
    errors: { 404: NOT_FOUND },
  });
  const alone = render(retrieve);
  const beside = render(retrieve, ...HEADED);
  for (
    const start of [
      "async fn notes_retrieve<H",
      "pub enum NotesRetrieveError",
      "impl NotesRetrieveError",
    ]
  ) {
    assertEquals(block(beside, start), block(alone, start), start);
  }
  const signature =
    "    ) -> impl Future<Output = Result<NotesRetrieveResponse, NotesRetrieveError>> + Send;";
  assertEquals(alone.includes(signature), true);
  assertEquals(beside.includes(signature), true);
  // A module without them has no type for them and says nothing of them.
  assertEquals(
    alone.filter((line) =>
      line.includes("WithHeaders") || line.includes("Headers2") ||
      line.includes("declares headers")
    ),
    [],
  );
});

Deno.test("rust axum: an API whose contract has more lines than a call takes arguments", () => {
  // 3,000 operations, each with its own body of 40 fields: the contract
  // module has about 175,000 lines, more than V8 takes as the arguments of
  // one call. Spreading it into `push()` overflowed the stack.
  const operations = Array.from({ length: 3000 }, (_, i) =>
    operation({
      operationId: `op${i}`,
      method: "POST",
      path: `/r${i}`,
      body: {
        type: "object",
        properties: Object.fromEntries(
          Array.from(
            { length: 40 },
            (_, f) => [`f${f}_${i}`, { type: "string", minLength: 1 }],
          ),
        ),
        additionalProperties: false,
      },
    }));
  const lines = render(...operations);
  assertEquals(lines.includes("mod contract {"), true);
  assertEquals(lines.length > 400_000, true);
});

Deno.test("rust axum: with State alone from axum::extract, the rejection of a body is named by its path", () => {
  // `use axum::extract::State;` beside `use axum::extract::rejection::…;`
  // is ordered one way by rustfmt's 2021 style edition and the other way
  // by 2024's; no order or nesting passes both.
  const create = operation({
    operationId: "notesCreate",
    method: "POST",
    body: NOTE,
    response: NOTE,
  });
  const alone = render(create);
  assertEquals(alone.filter((line) => line.startsWith("use axum::extract")), [
    "use axum::extract::State;",
  ]);
  assertEquals(
    alone.includes(
      "    bytes: Result<Bytes, axum::extract::rejection::BytesRejection>,",
    ),
    true,
  );
  // With a path parameter, `State` is in braces with `Path`, and the
  // rejections are imported.
  const beside = render(
    create,
    operation({
      operationId: "notesRetrieve",
      path: "/notes/{id}",
      pathParams: [{ name: "id", catchAll: false }],
      response: NOTE,
    }),
  );
  assertEquals(
    beside.filter((line) => line.startsWith("use axum::extract")),
    [
      "use axum::extract::rejection::{BytesRejection, PathRejection};",
      "use axum::extract::{Path, State};",
    ],
  );
  assertEquals(
    beside.includes("    bytes: Result<Bytes, BytesRejection>,"),
    true,
  );
});

Deno.test("rust axum: a default function that is always Some says why it returns an Option", () => {
  const lines = render(operation({
    operationId: "defaultsNullable",
    method: "POST",
    body: {
      type: "object",
      properties: {
        sku: { default: "x", anyOf: [{ type: "string" }, { type: "null" }] },
        size: { default: 3, type: "integer" },
      },
    },
  }));
  const at = (start: string) =>
    lines.findIndex((line) => line.startsWith(start));
  // An `Option` that is always `Some`, which serde needs.
  assertEquals(
    lines[at("fn default_defaults_nullable_body_sku()") - 1],
    '#[allow(clippy::unnecessary_wraps, reason = "serde asks for the member\'s type")]',
  );
  // Not an `Option`: nothing to say.
  assertEquals(
    lines[at("fn default_defaults_nullable_body_size()") - 1]?.startsWith(
      "#[allow",
    ),
    false,
  );
});
