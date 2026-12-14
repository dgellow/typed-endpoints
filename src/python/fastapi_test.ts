/**
 * The FastAPI module, as far as its text says.
 *
 * That the module runs, is formatted as `ruff format` formats, passes
 * every ruff rule and pyright in strict mode, and answers as the
 * TypeScript handlers answer is established by `./scripts/test-python`,
 * for the fixture's API. The fixture has every kind of operation, so it
 * uses every fixed part of the module. These tests are about an API that
 * does not: its module carries only the parts it uses, and a type checker
 * in strict mode reports a private name that nothing uses.
 */

import { assertEquals } from "@std/assert";

import {
  PARTIAL_APIS,
  undefinedNames,
  unused,
  unusedImports,
} from "../../e2e_tests/python/partial_modules.ts";
import type { Contract, ContractOperation } from "../contract/index.ts";
import { renderFastApi } from "./fastapi.ts";

const LIST = PARTIAL_APIS.nothing_read.operations[0]!;
const SEARCH = PARTIAL_APIS.query_only.operations[0]!;
const CREATE = PARTIAL_APIS.body_only.operations[0]!;

function contract(...operations: ContractOperation[]): Contract {
  return { version: 1, operations };
}

for (const [name, api] of Object.entries(PARTIAL_APIS)) {
  Deno.test(`fastapi module: ${name}: nothing is defined or imported and not used`, () => {
    const source = renderFastApi(api);
    assertEquals(unused(source), []);
    assertEquals(undefinedNames(source), []);
    assertEquals(unusedImports(source), []);
  });
}

Deno.test("fastapi module: the checks themselves find what is not used", () => {
  const source = [
    "import json",
    "from typing import Any, Final",
    "",
    "_KEPT: Final = 1",
    "_DROPPED = 2",
    "",
    "def _helper(value: Any) -> int:",
    "    return _KEPT",
    "",
    "class _Unused:",
    "    pass",
  ].join("\n");
  assertEquals(unused(source), ["_DROPPED", "_helper", "_Unused"]);
  assertEquals(undefinedNames(`${source}\n_other = _missing(_KEPT)`), [
    "_missing",
  ]);
  // A name in a string is not a use of the module.
  assertEquals(unusedImports(`${source}\n_TEXT = "json"`), ["json"]);
});

Deno.test("fastapi module: a module without a request part has no contract and no checker", () => {
  const source = renderFastApi(contract(LIST));
  for (
    const name of ["_Part", "_Checker", "_Route", "_described", ": Request"]
  ) {
    assertEquals(source.includes(name), false, name);
  }
  assertEquals(source.includes("router = APIRouter()"), true);
});

Deno.test("fastapi module: a route reads the body, the query, the path, then the headers", () => {
  const [MINE] = PARTIAL_APIS.request_headers_only.operations;
  const source = renderFastApi(contract({
    ...CREATE,
    operationId: "notesReplace",
    method: "PUT",
    path: "/notes/{id}",
    pathParams: [{ name: "id", catchAll: false }],
    query: SEARCH.query!,
    requestHeaders: MINE!.requestHeaders!,
  }));
  // The last one: the first is the method of `Handlers`.
  const start = source.lastIndexOf("    async def notes_replace(");
  assertEquals(
    source.slice(start, source.indexOf("\n\n\n", start)).split("\n"),
    [
      "    async def notes_replace(request: Request) -> Response:",
      "        body = await _body(request, _NOTES_REPLACE_BODY)",
      "        query = _query(request, _NOTES_REPLACE_QUERY)",
      "        params = _params(request, _NOTES_REPLACE_PARAMS)",
      "        headers = _request_headers(request, _NOTES_REPLACE_REQUEST_HEADERS)",
      "        return await _respond(",
      '            "PUT /notes/{id}",',
      "            handlers.notes_replace(",
      "                params=params, query=query, body=body, headers=headers",
      "            ),",
      "            _NOTES_REPLACE_RESPONSE,",
      "            _NOTES_REPLACE_ERRORS,",
      "        )",
    ],
  );
});

Deno.test("fastapi module: operations that take the same part share it, each under its name", () => {
  const source = renderFastApi(contract(CREATE, {
    ...CREATE,
    operationId: "notesDraft",
    path: "/drafts",
  }));
  // Written once, as the class of the body is.
  assertEquals(source.match(/^_NOTES_\w+_BODY: _Part/gm), [
    "_NOTES_CREATE_BODY: _Part",
  ]);
  assertEquals(source.includes("\nNotesDraftBody = NotesCreateBody\n"), true);
  assertEquals(
    source.includes("\n_NOTES_DRAFT_BODY = _NOTES_CREATE_BODY\n"),
    true,
  );
  assertEquals(
    source.includes("body = await _body(request, _NOTES_DRAFT_BODY)"),
    true,
  );
});

Deno.test("fastapi module: a success is answered with the status the operation sets", () => {
  const route = (source: string, name: string) => {
    const start = source.indexOf(`def _add_${name}(`);
    return source.slice(start, source.indexOf("\n\n\n", start)).split("\n");
  };
  const { response: _, ...touch } = {
    ...CREATE,
    operationId: "notesTouch",
    path: "/notes/touch",
    status: 202,
  };
  const source = renderFastApi(
    contract({ ...CREATE, status: 201 }, touch, LIST),
  );

  const created = route(source, "notes_create");
  assertEquals(created.includes("        status_code=201,"), true);
  assertEquals(
    created.includes('            201: {"model": NotesCreateResponse},'),
    true,
  );
  assertEquals(created.includes("            status=201,"), true);
  // Without a response: a body-less answer of that status.
  const touched = route(source, "notes_touch");
  assertEquals(touched.includes("        status_code=202,"), true);
  assertEquals(touched.includes("            status=202,"), true);
  // Without a status, the module's own default: 200 with a response.
  assertEquals(
    route(source, "notes_list").some((line) => line.includes("status")),
    false,
  );
});

Deno.test("fastapi module: headers are written only into a module whose operations declare some", () => {
  for (const [name, api] of Object.entries(PARTIAL_APIS)) {
    const source = renderFastApi(api);
    const declares = api.operations.some((operation) => operation.headers);
    for (const part of ["class Reply", "class _Answers", "def _headers("]) {
      assertEquals(source.includes(part), declares, `${name}: ${part}`);
    }
  }
});

Deno.test("fastapi module: a body comes in a `Reply` with its headers, and has to where one is required", () => {
  const source = renderFastApi(PARTIAL_APIS.headers_on_every_answer);
  // The statement, on one line.
  const result = (name: string) =>
    source.match(new RegExp(`^type ${name} = .*?(?=\\ntype |\\n\\n)`, "ms"))![0]
      .replace(/\s+/g, " ");
  // No header of the 200 is required: the body may come by itself. The
  // 201 has to say where the note is; the 404 need not say more.
  assertEquals(
    result("NotesReplaceResult"),
    "type NotesReplaceResult = ( NotesReplaceResponse" +
      " | Reply[NotesReplaceResponse, NotesReplaceHeaders]" +
      " | Ok[Literal[201], Reply[NotesReplaceResponse201, NotesReplaceHeaders201]]" +
      " | Fail[ Literal[404], NotesReplaceError404" +
      " | Reply[NotesReplaceError404, NotesReplaceHeaders404], ]" +
      " | Response )",
  );
  // A 204 has no body, and a header is required: never None by itself.
  assertEquals(
    result("NotesTouchResult"),
    "type NotesTouchResult = Reply[None, NotesTouchHeaders] | Response",
  );
  // An operation without headers, in the same module, as anywhere.
  assertEquals(
    result("NotesListResult"),
    "type NotesListResult = list[NotesListResponseItem] | Response",
  );
});

Deno.test("fastapi module: the description FastAPI serves lists the headers of an answer", () => {
  const source = renderFastApi(PARTIAL_APIS.headers_on_success);
  const start = source.indexOf("def _add_notes_create(");
  const route = source.slice(start, source.indexOf("\n\n\n", start));
  assertEquals(
    route.includes(
      [
        "            201: {",
        '                "model": NotesCreateResponse,',
        '                "headers": {',
        '                    "location": {',
        '                        "schema": {"type": "string", "pattern": "^/notes/"},',
        '                        "required": True,',
        "                    }",
        "                },",
        "            },",
      ].join("\n"),
    ),
    true,
    route,
  );
  // What the route answers with is one value, the headers in it.
  assertEquals(
    route.includes(
      '"POST /notes", handlers.notes_create(body=body), _NOTES_CREATE_ANSWERS',
    ),
    true,
    route,
  );
});

Deno.test("fastapi module: a SafeInt alone imports Annotated, which it is written with", () => {
  const source = renderFastApi(PARTIAL_APIS.safe_int_only);
  assertEquals(source.includes("SafeInt = Annotated[int, Field("), true);
  assertEquals(
    /^from typing import .*\bAnnotated\b/m.test(source),
    true,
  );
});
