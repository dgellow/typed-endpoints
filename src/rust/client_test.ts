/**
 * The Rust client module, part by part.
 *
 * These tests compare text. That the text compiles, is formatted as
 * rustfmt formats, has nothing for clippy to say and talks to a server is
 * established by `./scripts/test-rust`.
 */

import { assertEquals } from "@std/assert";

import type { Contract, ContractOperation } from "../contract/index.ts";
import { renderRustClient } from "./client.ts";

const NOTE = {
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
};
const NOT_FOUND = {
  type: "object",
  properties: { error: { const: "not_found" } },
  required: ["error"],
};

function operation(
  overrides: Partial<ContractOperation> & { operationId: string },
): ContractOperation {
  return {
    method: "GET",
    path: "/notes",
    pathParams: [],
    ...overrides,
  };
}

function render(...operations: ContractOperation[]): string[] {
  const contract: Contract = { version: 1, operations };
  return renderRustClient(contract).split("\n");
}

/** The lines from one that starts with `start` to the next closing brace at its indentation. */
function block(lines: readonly string[], start: string): string[] {
  const from = lines.findIndex((line) => line.trimStart().startsWith(start));
  const firstLine = from < 0 ? undefined : lines[from];
  if (firstLine === undefined) return [];
  const indent = firstLine.length - firstLine.trimStart().length;
  const to = lines.findIndex((line, i) =>
    i > from && line === `${" ".repeat(indent)}}`
  );
  return lines.slice(from, to + 1).map((line) => line.slice(indent));
}

Deno.test("rust client: a method per operation; a path parameter is an argument", () => {
  const lines = render(
    operation({ operationId: "notesList", response: NOTE }),
    operation({
      operationId: "notesUpdate",
      method: "PUT",
      path: "/notes/{id}",
      pathParams: [{ name: "id", catchAll: false }],
      body: NOTE,
      response: NOTE,
    }),
    operation({
      operationId: "filesRetrieve",
      path: "/files/{+path}",
      pathParams: [{ name: "path", catchAll: true }],
      response: NOTE,
    }),
    operation({ operationId: "notesClear", method: "DELETE" }),
  );

  assertEquals(block(lines, "pub async fn notes_list("), [
    "pub async fn notes_list(&self) -> Result<NotesListResponse, Error> {",
    '    let answer = self.send(Method::GET, "/notes", &[], &[], None).await?;',
    "    answer.success()",
    "}",
  ]);
  // A parameter is one segment, and refused when it would name another
  // path; the body is written as JSON.
  assertEquals(block(lines, "pub async fn notes_update("), [
    "pub async fn notes_update(",
    "    &self,",
    "    id: &str,",
    "    body: &NotesUpdateBody,",
    ") -> Result<NotesUpdateResponse, Error> {",
    '    let path = format!("/notes/{}", runtime::segment(id)?);',
    "    let body = runtime::body(body)?;",
    "    let answer = self.send(Method::PUT, &path, &[], &[], Some(body)).await?;",
    "    answer.success()",
    "}",
  ]);
  // A catch-all keeps its slashes.
  assertEquals(
    lines.includes(
      '        let path = format!("/files/{}", runtime::rest(path)?);',
    ),
    true,
  );
  // Without a response there is nothing to read.
  assertEquals(block(lines, "pub async fn notes_clear("), [
    "pub async fn notes_clear(&self) -> Result<(), Error> {",
    '    let answer = self.send(Method::DELETE, "/notes", &[], &[], None).await?;',
    "    answer.done()",
    "}",
  ]);
});

Deno.test("rust client: declared successes are a success type, told apart by status", () => {
  const update = {
    method: "PUT",
    path: "/notes/{id}",
    pathParams: [{ name: "id", catchAll: false }],
    body: NOTE,
    response: NOTE,
  } as const;
  const lines = render(
    operation({
      operationId: "notesUpdate",
      ...update,
      successes: { 201: NOTE },
    }),
    operation({
      operationId: "notesReplace",
      ...update,
      path: "/notes/{id}/replace",
      successes: { 201: NOTE },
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
    "}",
  ]);
  // A status that is neither declared success is an error, not the
  // response.
  assertEquals(block(lines, "pub async fn notes_update(").slice(-7), [
    "    let answer = self.send(Method::PUT, &path, &[], &[], Some(body)).await?;",
    "    match answer.status() {",
    "        200 => Ok(NotesUpdateSuccess::Ok(answer.success()?)),",
    "        201 => Ok(NotesUpdateSuccess::Created(answer.success()?)),",
    "        _ => Err(answer.unexpected()),",
    "    }",
    "}",
  ]);
  assertEquals(
    lines.includes(
      "    ) -> Result<NotesUpdateSuccess, Error> {",
    ),
    true,
  );
  assertEquals(
    lines.includes(
      "    /// Returns [`NotesUpdateSuccess::Ok`] for a 200 and",
    ),
    true,
  );
  // With declared errors as well: the error type, which an unexpected
  // answer converts into.
  assertEquals(block(lines, "pub async fn notes_replace(").slice(-7), [
    "    match answer.status() {",
    "        200 => Ok(NotesReplaceSuccess::Ok(answer.success()?)),",
    "        201 => Ok(NotesReplaceSuccess::Created(answer.success()?)),",
    "        404 => Err(NotesReplaceError::NotFound(answer.declared()?)),",
    "        _ => Err(answer.unexpected().into()),",
    "    }",
    "}",
  ]);
  assertEquals(
    lines.includes(
      "    ) -> Result<NotesReplaceSuccess, NotesReplaceError> {",
    ),
    true,
  );
  assertEquals(block(lines, "pub enum NotesTouchSuccess"), [
    "pub enum NotesTouchSuccess {",
    "    /// 200, with its body.",
    "    Ok(String),",
    "    /// 204, without a body.",
    "    NoContent,",
    "}",
  ]);
  assertEquals(block(lines, "pub async fn notes_touch(").slice(-6), [
    "    match answer.status() {",
    "        200 => Ok(NotesTouchSuccess::Ok(answer.success()?)),",
    "        204 => Ok(NotesTouchSuccess::NoContent),",
    "        _ => Err(answer.unexpected()),",
    "    }",
    "}",
  ]);
});

Deno.test("rust client: an operation without declared successes is written as before", () => {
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
  // Any other success is read as the response, as it was.
  assertEquals(block(alone, "pub async fn notes_retrieve("), [
    "pub async fn notes_retrieve(",
    "    &self,",
    "    id: &str,",
    ") -> Result<NotesRetrieveResponse, NotesRetrieveError> {",
    '    let path = format!("/notes/{}", runtime::segment(id)?);',
    "    let answer = self.send(Method::GET, &path, &[], &[], None).await?;",
    "    match answer.status() {",
    "        404 => Err(NotesRetrieveError::NotFound(answer.declared()?)),",
    "        _ => Ok(answer.success()?),",
    "    }",
    "}",
  ]);
  assertEquals(
    block(beside, "pub async fn notes_retrieve("),
    block(alone, "pub async fn notes_retrieve("),
  );
  // A module without them names no success type and says nothing of one.
  assertEquals(alone.filter((line) => line.includes("Success")), []);
  assertEquals(
    alone.filter((line) =>
      line.includes("declared success") || line.includes("success type")
    ),
    [],
  );
});

Deno.test("rust client: a declared error is a variant of the operation's error type", () => {
  const lines = render(operation({
    operationId: "notesRetrieve",
    path: "/notes/{id}",
    pathParams: [{ name: "id", catchAll: false }],
    response: NOTE,
    errors: { 404: NOT_FOUND, 499: { type: "string" } },
  }));
  assertEquals(block(lines, "pub enum NotesRetrieveError"), [
    "pub enum NotesRetrieveError {",
    "    /// 404, with its body.",
    "    NotFound(NotesRetrieveError404),",
    "    /// 499, with its body.",
    "    Status499(String),",
    "    /// Not an error the operation declares.",
    "    Other(Error),",
    "}",
  ]);
  // The status decides the variant; any other failure converts.
  assertEquals(block(lines, "match answer.status() {"), [
    "match answer.status() {",
    "    404 => Err(NotesRetrieveError::NotFound(answer.declared()?)),",
    "    499 => Err(NotesRetrieveError::Status499(answer.declared()?)),",
    "    _ => Ok(answer.success()?),",
    "}",
  ]);
  assertEquals(
    lines.includes("impl From<Error> for NotesRetrieveError {"),
    true,
  );
  assertEquals(
    lines.includes("impl std::error::Error for NotesRetrieveError {"),
    true,
  );
});

Deno.test("rust client: a paginated list has pages and items, and its rule is data", () => {
  const page = {
    type: "object",
    properties: {
      items: { type: "array", items: NOTE },
      next: { type: "string" },
    },
    required: ["items"],
  };
  const lines = render(operation({
    operationId: "notesList",
    query: { type: "object", properties: { after: { type: "string" } } },
    response: page,
    pagination: {
      style: "cursor",
      items: "items",
      cursor: "next",
      cursorParam: "after",
    },
  }));
  const rule = lines.findIndex((line) =>
    line.startsWith("static NOTES_LIST_PAGINATION")
  );
  assertEquals(lines.slice(rule, rule + 5), [
    "static NOTES_LIST_PAGINATION: runtime::Pagination = runtime::Pagination::Cursor {",
    '    items: "items",',
    '    cursor: "next",',
    '    cursor_param: "after",',
    "};",
  ]);
  assertEquals(
    lines.filter((line) => line.includes("pub fn notes_list_")),
    [
      "    pub fn notes_list_pages(&self, query: &NotesListQuery) -> Pages<'_, NotesListResponse> {",
      "    pub fn notes_list_items(",
    ],
  );
  // The item is the type of the list's items.
  assertEquals(
    lines.includes(
      "    ) -> Items<'_, NotesListResponse, NotesListItem> {",
    ),
    true,
  );
  assertEquals(lines.includes("pub struct Pages<'a, P> {"), true);

  // Without a list there is none of it.
  const without = render(
    operation({ operationId: "notesList", response: NOTE }),
  );
  assertEquals(without.includes("pub struct Pages<'a, P> {"), false);
  assertEquals(without.includes("use std::marker::PhantomData;"), false);
});

Deno.test("rust client: an event stream is named in the documentation and left out", () => {
  const lines = render(
    operation({ operationId: "notesList", response: NOTE }),
    operation({
      operationId: "ticksList",
      path: "/ticks",
      events: { tick: { type: "object" } },
    }),
  );
  assertEquals(lines.some((line) => line.includes("ticks_list")), false);
  const at = lines.indexOf("//! # Not in this module");
  assertEquals(lines.slice(at + 2, at + 5), [
    "//! Server-sent event streams:",
    "//!",
    "//! - `GET /ticks`",
  ]);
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

Deno.test("rust client: declared headers are read into their struct and returned with the body", () => {
  const lines = render(...HEADED);
  assertEquals(block(lines, "pub async fn notes_create("), [
    "pub async fn notes_create(",
    "    &self,",
    "    body: &NotesCreateBody,",
    ") -> Result<NotesCreateReply, NotesCreateError> {",
    "    let body = runtime::body(body)?;",
    "    let answer = self",
    '        .send(Method::POST, "/notes", &[], &[], Some(body))',
    "        .await?;",
    "    match answer.status() {",
    "        503 => Err(NotesCreateError::ServiceUnavailable(WithHeaders {",
    "            body: answer.declared()?,",
    "            headers: answer.headers()?,",
    "        })),",
    "        _ => Ok(WithHeaders {",
    "            body: answer.success()?,",
    "            headers: answer.headers()?,",
    "        }),",
    "    }",
    "}",
  ]);
  // Without a body, the headers are the success.
  assertEquals(block(lines, "pub async fn notes_clear("), [
    "pub async fn notes_clear(&self) -> Result<NotesClearHeaders204, Error> {",
    '    let answer = self.send(Method::DELETE, "/notes", &[], &[], None).await?;',
    "    answer.done_with_headers()",
    "}",
  ]);
  assertEquals(
    lines.includes(
      "pub type NotesCreateReply = WithHeaders<NotesCreateResponse, NotesCreateHeaders201>;",
    ),
    true,
  );
  assertEquals(block(lines, "pub enum NotesCreateError").slice(1, 3), [
    "    /// 503, with its body and headers.",
    "    ServiceUnavailable(WithHeaders<NotesCreateError503, NotesCreateHeaders503>),",
  ]);
  // Headers that are not the declared ones are an error of their own, and
  // the runtime has what reads them.
  const variant = lines.indexOf("    Headers {");
  assertEquals(lines.slice(variant - 1, variant + 6), [
    "    /// Headers that are not what the operation declares for the answer.",
    "    Headers {",
    "        /// The status of the answer.",
    "        status: StatusCode,",
    "        /// Why the headers are not the declared ones.",
    "        error: serde_json::Error,",
    "    },",
  ]);
  assertEquals(lines.includes("    mod headers {"), true);
});

Deno.test("rust client: a declared success carries its headers, with a body or alone", () => {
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
  assertEquals(block(lines, "pub async fn flags_update(").slice(2, 9), [
    "    match answer.status() {",
    "        200 => Ok(FlagsUpdateSuccess::Ok(WithHeaders {",
    "            body: answer.success()?,",
    "            headers: answer.headers()?,",
    "        })),",
    "        204 => Ok(FlagsUpdateSuccess::NoContent(answer.headers()?)),",
    "        _ => Err(answer.unexpected()),",
  ]);
});

Deno.test("rust client: an operation without declared headers is written as before", () => {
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
      "pub async fn notes_retrieve(",
      "pub enum NotesRetrieveError",
      "impl fmt::Display for NotesRetrieveError",
    ]
  ) {
    assertEquals(block(beside, start), block(alone, start), start);
  }
  assertEquals(
    block(alone, "pub async fn notes_retrieve(")[3],
    ") -> Result<NotesRetrieveResponse, NotesRetrieveError> {",
  );
  // A module without them has no type for them, no error for them, and
  // nothing in its runtime that reads them.
  assertEquals(
    alone.filter((line) =>
      line.includes("WithHeaders") || line.includes("Headers {") ||
      line.includes("mod headers") || line.includes("declares headers")
    ),
    [],
  );
});

Deno.test("rust client: a request is sent on one line while rustfmt keeps the chain on one", () => {
  // rustfmt's chain_width is 60: the pinned rustfmt keeps a chain of 59
  // characters on its line and breaks one of 60.
  const put = (path: string) =>
    operation({
      operationId: "betaUpdate",
      method: "PUT",
      path,
      body: NOTE,
      response: NOTE,
    });
  const chain = (path: string) =>
    `self.send(Method::PUT, "${path}", &[], &[], Some(body)).await?`;
  assertEquals(chain("/bet").length, 59);
  assertEquals(
    render(put("/bet")).includes(`        let answer = ${chain("/bet")};`),
    true,
  );
  assertEquals(chain("/beta").length, 60);
  const lines = render(put("/beta"));
  const at = lines.indexOf("        let answer = self");
  assertEquals(lines.slice(at, at + 3), [
    "        let answer = self",
    '            .send(Method::PUT, "/beta", &[], &[], Some(body))',
    "            .await?;",
  ]);
});
