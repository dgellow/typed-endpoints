/**
 * The Python client module, as far as its text says.
 *
 * That the module runs against a server, is formatted as `ruff format`
 * formats, and passes every ruff rule and pyright in strict mode is
 * established by `./scripts/test-python`. These tests are about an API
 * that uses only a part of what the generator writes: its module carries
 * only the parts it uses.
 */

import { assertEquals } from "@std/assert";

import {
  PARTIAL_APIS,
  undefinedNames,
  unused,
  unusedImports,
} from "../../e2e_tests/python/partial_modules.ts";
import { renderPythonClient } from "./client.ts";

for (const [name, api] of Object.entries(PARTIAL_APIS)) {
  Deno.test(`python client module: ${name}: nothing is defined or imported and not used`, () => {
    const source = renderPythonClient(api);
    assertEquals(unused(source), []);
    assertEquals(undefinedNames(source), []);
    assertEquals(unusedImports(source), []);
  });
}

Deno.test("python client module: a module has the functions its operations call", () => {
  // After the models, which have helpers of their own.
  const defined = (source: string) =>
    [...source.slice(source.indexOf("\n# Client\n")).matchAll(/^def (_\w+)/gm)]
      .map((match) => match[1]);

  // A list without parameters: a response is read, and nothing else.
  assertEquals(defined(renderPythonClient(PARTIAL_APIS.nothing_read)), [
    "_content",
    "_parse",
    "_expect",
  ]);
  assertEquals(defined(renderPythonClient(PARTIAL_APIS.query_only)), [
    "_query",
    "_content",
    "_parse",
    "_expect",
  ]);
  // A catch-all parameter and a declared error.
  assertEquals(defined(renderPythonClient(PARTIAL_APIS.catch_all_and_error)), [
    "_rest",
    "_content",
    "_parse",
    "_expect",
    "_result",
  ]);
  // Only event streams, which the client does not have yet: no operation.
  assertEquals(defined(renderPythonClient(PARTIAL_APIS.stream_only)), []);
});

Deno.test("python client module: the class says what its methods do, and no more", () => {
  const plain = renderPythonClient(PARTIAL_APIS.nothing_read);
  assertEquals(plain.includes("`_result` returns"), false);
  assertEquals(plain.includes("_pages"), false);

  const paginated = renderPythonClient(PARTIAL_APIS.paginated);
  assertEquals(paginated.includes("def _pages("), true);
  assertEquals(
    paginated.includes(
      "`_pages` and `_items` follow a paginated list to its end.",
    ),
    true,
  );
  assertEquals(paginated.includes("`_result` returns"), false);
});

Deno.test("python client module: a module without models has no banner for them", () => {
  // No operation, no model: the banner of the client follows the errors.
  const source = renderPythonClient(PARTIAL_APIS.stream_only);
  assertEquals(source.includes("# Models"), false);
  assertEquals(/\n\n\n\n/.test(source), false);
});

Deno.test("python client module: a call with the declared answers gives the headers they declare", () => {
  const defined = (source: string) =>
    [...source.slice(source.indexOf("\n# Client\n")).matchAll(/^def (_\w+)/gm)]
      .map((match) => match[1]);

  // Headers on the success of the response only: read, and put with it.
  const success = renderPythonClient(PARTIAL_APIS.headers_on_success);
  assertEquals(defined(success), [
    "_body",
    "_content",
    "_parse",
    "_expect",
    "_read_headers",
  ]);
  assertEquals(
    success.includes(
      "type NotesCreateResult = Reply[NotesCreateResponse, NotesCreateHeaders]",
    ),
    true,
  );
  // Headers arrive as text, and are coerced, as a query is.
  assertEquals(success.includes("class NotesCreateHeaders(_Model):"), true);

  // Headers on a declared error: the error gets them.
  const error = renderPythonClient(PARTIAL_APIS.headers_on_error);
  assertEquals(defined(error).slice(-2), ["_read_headers", "_replied"]);
  assertEquals(
    error.includes(
      "Fail[Literal[404], Reply[FilesRetrieveError404, FilesRetrieveHeaders404]]",
    ),
    true,
  );

  // A module without headers has none of this.
  const plain = renderPythonClient(PARTIAL_APIS.successes_and_errors);
  for (
    const part of ["Reply", "_read_headers", "_replied", "body or headers"]
  ) {
    assertEquals(plain.includes(part), false, part);
  }
});

Deno.test("python client module: the pagination of a list is a value of its style's class", () => {
  const [pages] = PARTIAL_APIS.paginated.operations;
  const constant = (pagination: unknown) =>
    renderPythonClient({
      version: 1,
      operations: [{ ...pages!, pagination } as typeof pages & object],
    }).match(/^_NOTES_PAGES_PAGINATION = .*(?:\n(?: .*|\)))*/m)?.[0];

  // What the client does not read (a cursor style's limit) is left out.
  assertEquals(
    constant({
      style: "cursor",
      items: "items",
      cursor: "next",
      cursorParam: "after",
      limitParam: "limit",
    }),
    '_NOTES_PAGES_PAGINATION = _Cursor(items="items", cursor="next", cursor_param="after")',
  );
  assertEquals(
    constant({
      style: "page",
      items: "data",
      pageParam: "page",
      totalPages: "meta.pages",
    }),
    [
      "_NOTES_PAGES_PAGINATION = _Page(",
      '    items="data", page_param="page", total_pages="meta.pages"',
      ")",
    ].join("\n"),
  );
  assertEquals(
    constant({ style: "url", items: "items", nextUrl: "links.next" }),
    '_NOTES_PAGES_PAGINATION = _Url(items="items", next_url="links.next")',
  );

  let refused: string | undefined;
  try {
    constant({ style: "keyset", items: "items" });
  } catch (error) {
    refused = (error as Error).message;
  }
  assertEquals(refused, 'unknown pagination style "keyset"');
});

Deno.test("python client module: a SafeInt alone imports Annotated, which it is written with", () => {
  const source = renderPythonClient(PARTIAL_APIS.safe_int_only);
  assertEquals(source.includes("SafeInt = Annotated[int, Field("), true);
  assertEquals(
    /^from typing import .*\bAnnotated\b/m.test(source),
    true,
  );
});
