/**
 * A Python client from a contract.
 *
 * The generated module holds a Pydantic model for every request part,
 * response and declared error body, and two classes, `Client` and
 * `AsyncClient` (httpx), with for every operation:
 *
 * - `<operation>(...)`: the response, parsed by its model. Any status
 *   outside 200-299 raises `ApiError`
 * - `<operation>_result(...)`, when the operation declares error
 *   responses, successes besides its response, or headers: the response,
 *   an `Ok` with the status and the parsed body of a declared success, or
 *   a `Fail` with those of a declared error. A status the operation does
 *   not declare still raises. The body of an answer that declares headers
 *   is a `Reply` with them, read by their model
 * - `<operation>_pages(...)` and `<operation>_items(...)`, when the
 *   operation is paginated: every page, or every item, asking for the next
 *   page the way the endpoint's pagination style says
 *
 * The same three things the TypeScript client has (`method()`,
 * `method.result()`, `list.pages()` / `list.items()`), with the names a
 * language without callable objects with members gives them.
 *
 * @module
 */

import {
  checkOperationIds,
  type Contract,
  type ContractOperation,
  itemsSchema,
  type JsonSchema,
  schemaIds,
} from "../contract/index.ts";
import {
  assignment,
  docstring,
  dunderAll,
  fit,
  imports,
  type ImportTable,
  quoted,
  signature,
} from "./format.ts";
import { JAVASCRIPT_NUMBER } from "./javascript_number.ts";
import {
  argumentName,
  importedNames,
  ownStatus,
  pascalCase,
  PythonModels,
  RESERVED_NAMES,
  snakeCase,
} from "./models.ts";

/** What the generated module needs to be told. */
export interface PythonClientOptions {
  /** Where the routes came from, for the module's docstring. */
  readonly source?: string | undefined;
}

/** What the module may import: the names its source uses are imported. */
const IMPORTS: readonly ImportTable[] = [
  [
    ["functools", []],
    ["re", []],
    ["collections.abc", ["AsyncIterator", "Iterator", "Mapping"]],
    ["dataclasses", ["dataclass"]],
    ["decimal", ["Decimal"]],
    ["types", ["TracebackType"]],
    ["typing", ["Annotated", "Any", "Literal", "Self", "cast"]],
    ["urllib.parse", ["quote"]],
  ],
  [
    ["httpx", []],
    [
      "pydantic",
      ["BaseModel", "ConfigDict", "Field", "TypeAdapter", "ValidationError"],
    ],
    ["pydantic.alias_generators", ["to_camel"]],
  ],
];

/** `SafeInt`, written when a model uses it. */
const SAFE_INT = `
# An integer a JavaScript number holds exactly: at most 2**53 - 1 either way.
SafeInt = Annotated[int, Field(ge=-9007199254740991, le=9007199254740991)]
`.trim();

/**
 * What every module has: `Fail`, and the errors a call raises.
 *
 * @param headed Whether an operation declares headers, which a response
 * can also get wrong.
 */
function prelude(headed: boolean): string {
  return `
@dataclass(frozen=True)
class Fail[StatusT: int, BodyT]:
    """An error response the operation declares: its status and its body."""

    status: StatusT
    body: BodyT


class ApiError(Exception):
    """A response outside 200-299 that was not asked for as a value.

    Any such status for a plain call; a status the operation does not
    declare for a \`_result\` call.
    """

    def __init__(self, status: int, body: object) -> None:
        """Keep the status and the parsed body of the response."""
        super().__init__(f"HTTP {status}")
        self.status = status
        self.body = body


class ResponseError(ApiError):
    """A response whose ${
    headed ? "body or headers are" : "body is"
  } not what its operation declares."""


class PaginationError(RuntimeError):
    """A paginated list cannot be followed to its next page."""


class PathError(ValueError):
    """A path parameter that would make the request go to another path."""
`.trim();
}

/**
 * The fixed part of the module, in blocks. A module gets the blocks it
 * uses: a type checker in strict mode reports a private function that
 * nothing calls.
 */

/** Encoding a path parameter. */
const SEGMENT = `
def _segment(value: str) -> str:
    """Encode a path parameter.

    Empty, \`.\` and \`..\` are refused: a URL with such a segment is the URL
    of another path, whatever the encoding.
    """
    if value in {"", ".", ".."}:
        message = f"{value!r} cannot be a segment of a path"
        raise PathError(message)
    return quote(value, safe="")
`.trim();

/** Encoding a catch-all path parameter. */
const REST = `
def _rest(value: str) -> str:
    """Encode a catch-all path parameter: it keeps its slashes."""
    if any(segment in {".", ".."} for segment in value.split("/")):
        message = f"{value!r} has a segment that is \`.\` or \`..\`"
        raise PathError(message)
    return quote(value, safe="/")
`.trim();

/** Writing a query. */
const QUERY = `
def _query(query: BaseModel | None) -> dict[str, Any]:
    """Write query parameters as httpx takes them; a list repeats its key."""
    if query is None:
        return {}
    values: dict[str, Any] = query.model_dump(
        mode="json", by_alias=True, exclude_unset=True
    )
    return {key: value for key, value in values.items() if value is not None}
`.trim();

/** Writing the headers of a request. */
const REQUEST_HEADERS = `
def _request_headers(headers: BaseModel | None) -> dict[str, str]:
    """Write the headers of a request as text, as JavaScript writes a value."""
    if headers is None:
        return {}
    values: dict[str, object] = headers.model_dump(
        mode="json", by_alias=True, exclude_unset=True
    )
    return {
        name: _header_text(value) for name, value in values.items() if value is not None
    }


def _header_text(value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float):
        return _javascript_number(value)
    return str(value)
`.trim();

/** Writing a body. */
const BODY = `
def _body[T](adapter: TypeAdapter[T], body: T) -> object:
    # Fields that were not set stay absent: absent and null are different.
    return adapter.dump_python(body, mode="json", by_alias=True, exclude_unset=True)
`.trim();

/** Reading a response. */
const RESPONSES = `
def _content(response: httpx.Response) -> object:
    """Read the body of a response: parsed JSON, the text, or None when empty."""
    if not response.content:
        return None
    try:
        return response.json()
    except ValueError:
        return response.text


def _parse[T](status: int, content: object, adapter: TypeAdapter[T]) -> T:
    """Read a body as its type; one that is something else raises."""
    try:
        return adapter.validate_python(content)
    except ValidationError as error:
        raise ResponseError(status, content) from error


def _expect[T](response: httpx.Response, adapter: TypeAdapter[T]) -> T:
    """Parse the body of a success; any other status raises."""
    if not response.is_success:
        raise ApiError(response.status_code, _content(response))
    return _parse(response.status_code, _content(response), adapter)
`.trim();

/** What a declared success other than the response is, in a module with one. */
const OK = `
@dataclass(frozen=True)
class Ok[StatusT: int, BodyT]:
    """A success the operation declares besides its response.

    Its status, and its body.
    """

    status: StatusT
    body: BodyT
`.trim();

/** Reading a response of an operation that declares successes. */
const ANSWER = `
def _answer[T](
    response: httpx.Response,
    adapter: TypeAdapter[T],
    successes: Mapping[int, TypeAdapter[Any]],
) -> T | Ok[Any, Any]:
    """Parse the body of a success, a declared one by the model of its status."""
    declared = successes.get(response.status_code)
    if declared is None:
        return _expect(response, adapter)
    status = response.status_code
    return Ok(status, _parse(status, _content(response), declared))
`.trim();

/** Reading a response of an operation that declares successes and errors. */
const OUTCOME = `
def _outcome[T](
    response: httpx.Response,
    adapter: TypeAdapter[T],
    successes: Mapping[int, TypeAdapter[Any]],
    errors: Mapping[int, TypeAdapter[Any]],
) -> T | Ok[Any, Any] | Fail[Any, Any]:
    """Parse the body of a success, or a declared success or error as a value."""
    if response.status_code in errors:
        return _result(response, adapter, errors)
    return _answer(response, adapter, successes)
`.trim();

/** What a body with the headers its status declares is, in a module with one. */
const REPLY = `
@dataclass(frozen=True)
class Reply[BodyT, HeadersT]:
    """A body, and the headers the operation declares for its answer."""

    body: BodyT
    headers: HeadersT
`.trim();

/** Reading the headers of a response, in a module that declares some. */
const HEADERS = `
def _read_headers[T](response: httpx.Response, adapter: TypeAdapter[T]) -> T:
    """Read the headers of a response as their model; ones that are not raise."""
    try:
        return adapter.validate_python(dict(response.headers))
    except ValidationError as error:
        raise ResponseError(response.status_code, _content(response)) from error
`.trim();

/**
 * Giving a declared success or error its headers, in a module where one
 * declares some.
 *
 * @param succeeds Whether the module has `Ok`.
 */
function replied(succeeds: boolean): string {
  const answers = succeeds ? "Ok[Any, Any] | Fail[Any, Any]" : "Fail[Any, Any]";
  return `
def _replied[A: ${answers}](
    response: httpx.Response, answer: A, headers: Mapping[int, TypeAdapter[Any]]
) -> A:
    """Give a declared answer the headers of its status, if it declares some."""
    declared = headers.get(answer.status)
    if declared is None:
        return answer
    body = Reply(answer.body, _read_headers(response, declared))
    return type(answer)(answer.status, body)
`.trim();
}

/** Reading a response of an operation that declares errors. */
const RESULT = `
def _result[T](
    response: httpx.Response,
    adapter: TypeAdapter[T],
    errors: Mapping[int, TypeAdapter[Any]],
) -> T | Fail[Any, Any]:
    """Parse the body of a success, or a declared error as a value."""
    declared = errors.get(response.status_code)
    if declared is None:
        return _expect(response, adapter)
    content = _content(response)
    try:
        return Fail(response.status_code, declared.validate_python(content))
    except ValidationError:
        # The status, from something that is not this API: a proxy, a
        # framework's own answer.
        raise ApiError(response.status_code, content) from None
`.trim();

/**
 * The pagination styles, a class each: written before the constants that
 * hold a value of one.
 */
const PAGINATION_STYLES = `
@dataclass(frozen=True)
class _Cursor:
    """The page names the cursor of the next one."""

    items: str
    cursor: str
    cursor_param: str


@dataclass(frozen=True)
class _CursorId:
    """The id of the last item is where the next page starts."""

    items: str
    id_field: str
    cursor_id_param: str
    limit_param: str | None = None


@dataclass(frozen=True)
class _Offset:
    """The next page starts after the items given so far."""

    items: str
    total: str
    offset_param: str


@dataclass(frozen=True)
class _Page:
    """The pages are numbered."""

    items: str
    page_param: str
    per_page_param: str | None = None
    total: str | None = None
    total_pages: str | None = None


@dataclass(frozen=True)
class _Url:
    """The page names the URL of the next one."""

    items: str
    next_url: str


# How a list is paginated: where its items are, and how the page after a page
# is asked for.
type _Pagination = _Cursor | _CursorId | _Offset | _Page | _Url
`.trim();

/** Finding the next page of a list. */
const PAGINATION = `
# Where the next page is: a query to ask with, a URL to ask, or nowhere.
type _Step = tuple[Literal["query"], dict[str, Any]] | tuple[Literal["url"], str] | None


def _at(value: object, path: str | None) -> object:
    """Find the value at a dot-notation path of a response."""
    if path is None:
        return None
    for key in path.split("."):
        if not isinstance(value, dict):
            return None
        value = cast("dict[str, Any]", value).get(key)
    return value


def _page_items(page: object, meta: _Pagination) -> list[Any]:
    found = _at(page, meta.items)
    return cast("list[Any]", found) if isinstance(found, list) else []


def _stuck(call: str, what: str) -> PaginationError:
    return PaginationError(
        f"{call}: the server answered with the {what} it was asked for; "
        "there is no next page to ask for"
    )


def _after_cursor(
    call: str, meta: _Cursor, page: object, query: Mapping[str, Any]
) -> _Step:
    cursor = _at(page, meta.cursor)
    if cursor is None or cursor == "":
        return None
    if cursor == query.get(meta.cursor_param):
        raise _stuck(call, "cursor")
    return "query", {**query, meta.cursor_param: cursor}


def _after_item(
    call: str, meta: _CursorId, page: object, query: Mapping[str, Any]
) -> _Step:
    items = _page_items(page, meta)
    if not items:
        return None
    # A page shorter than the size asked for is the last one.
    limit = query.get(meta.limit_param) if meta.limit_param else None
    if isinstance(limit, int) and len(items) < limit:
        return None
    last = _at(items[-1], meta.id_field)
    if last is None:
        field = meta.id_field
        message = f'{call}: the last item of the page has no "{field}" to continue from'
        raise PaginationError(message)
    if str(last) == query.get(meta.cursor_id_param):
        raise _stuck(call, "item")
    return "query", {**query, meta.cursor_id_param: str(last)}


def _after_offset(meta: _Offset, page: object, query: Mapping[str, Any]) -> _Step:
    count = len(_page_items(page, meta))
    if count == 0:
        return None
    offset = int(query.get(meta.offset_param, 0)) + count
    total = _at(page, meta.total)
    if isinstance(total, int) and offset >= total:
        return None
    return "query", {**query, meta.offset_param: offset}


def _after_page(
    meta: _Page, page: object, query: Mapping[str, Any], page_size: int
) -> _Step:
    count = len(_page_items(page, meta))
    current = int(query.get(meta.page_param, 1))
    per_page = query.get(meta.per_page_param, 0) if meta.per_page_param else 0
    size = int(per_page) or page_size
    total_pages = _at(page, meta.total_pages)
    total = _at(page, meta.total)
    last = (
        count == 0
        or count < size
        or (isinstance(total_pages, int) and current >= total_pages)
        or (isinstance(total, int) and (current - 1) * size + count >= total)
    )
    return None if last else ("query", {**query, meta.page_param: current + 1})


def _after_url(meta: _Url, page: object) -> _Step:
    url = _at(page, meta.next_url)
    return ("url", url) if isinstance(url, str) and url != "" else None


def _next_page(
    call: str,
    meta: _Pagination,
    page: object,
    query: Mapping[str, Any],
    page_size: int,
) -> _Step:
    """Find where the page after \`page\` is, by pagination style."""
    match meta:
        case _Cursor():
            return _after_cursor(call, meta, page, query)
        case _CursorId():
            return _after_item(call, meta, page, query)
        case _Offset():
            return _after_offset(meta, page, query)
        case _Page():
            return _after_page(meta, page, query, page_size)
        case _Url():
            return _after_url(meta, page)


def _same_origin(call: str, page: httpx.URL, url: str) -> httpx.URL:
    """Resolve the URL of a next page against the page that names it.

    It has to be on the same origin: the client's headers are sent with it.
    """
    resolved = page.join(url)
    # A port that is the scheme's own is no port: \`http://h:80\` is \`http://h\`.
    origins = [(at.scheme, at.host, at.port) for at in (page, resolved)]
    if origins[0] != origins[1]:
        message = (
            f"{call}: the next page is on another origin ({resolved}); "
            "it is not followed"
        )
        raise PaginationError(message)
    return resolved
`.trim();

/** One operation, with the Python names the module gives its parts. */
interface Rendered {
  readonly operation: ContractOperation;
  /** `GET /notes/{id}`. */
  readonly label: string;
  readonly method: string;
  readonly query?: string | undefined;
  readonly body?: string | undefined;
  /** The headers of the request: their model, and whether one is required. */
  readonly requestHeaders?: {
    readonly type: string;
    readonly required: boolean;
  } | undefined;
  readonly response?: string | undefined;
  readonly errors: ReadonlyMap<string, string>;
  /** Successes declared besides the response, by status: their types. */
  readonly successes: ReadonlyMap<string, string>;
  /** The headers each answer declares, by status: their models. */
  readonly headers: ReadonlyMap<string, string>;
  /** What `_result` returns, when the operation declares errors. */
  readonly result?: string | undefined;
  /** Type of one item of a paginated list. */
  readonly item?: string | undefined;
}

/** A banner between the parts of the module. */
function banner(title: string): string[] {
  const rule = `# ${"=".repeat(77)}`;
  return [rule, `# ${title}`, rule, "", ""];
}

/**
 * Render a contract as the source of a Python client module.
 *
 * Operations that stream server-sent events are listed in the module's
 * docstring and left out.
 */
export function renderPythonClient(
  contract: Contract,
  options: PythonClientOptions = {},
): string {
  checkOperationIds(contract);
  const models = new PythonModels();
  // Names the module has a use for, which no class may have; then the ids
  // of the schemas, kept for them: a name the module makes up yields to
  // both. An id on both sides of the contract may be two classes.
  models.forbid([...RESERVED_NAMES, ...importedNames(IMPORTS)]);
  models.reserve(schemaIds(contract).map(pascalCase));
  models.split(contract);
  const rendered: Rendered[] = [];
  const skipped: ContractOperation[] = [];
  /** What each `_result` returns: defined after the models. */
  const results: string[] = [];

  for (const operation of contract.operations) {
    if (operation.events) {
      skipped.push(operation);
      continue;
    }
    const base = pascalCase(operation.operationId);
    const label = `${operation.method} ${operation.path}`;
    const part = (
      suffix: string,
      role: string,
      schema: JsonSchema | undefined,
      strict: boolean,
    ): string | undefined => {
      if (!schema) return undefined;
      const type = models.define(`${base}${suffix}`, schema, strict);
      models.describe(type, role, label);
      return type;
    };

    // What a caller writes comes first: an object that is on both sides of
    // a schema is one class, named after where it is first.
    const query = part("Query", "query", operation.query, false);
    const body = part("Body", "body", operation.body, true);
    const requestHeaders = part(
      "RequestHeaders",
      "request headers",
      operation.requestHeaders,
      false,
    );
    const response = part("Response", "response", operation.response, true);
    const itemSchema = operation.pagination && operation.response
      ? itemsSchema(operation.response, operation.pagination.items)
      : undefined;
    const successes = new Map(
      Object.entries(operation.successes ?? {}).map(([status, schema]) => [
        status,
        part(`Response${status}`, `${status} body`, schema, true)!,
      ]),
    );
    const errors = new Map(
      Object.entries(operation.errors ?? {}).map(([status, schema]) => [
        status,
        part(`Error${status}`, `${status} body`, schema, true)!,
      ]),
    );
    const item = part("Item", "items", itemSchema, true);
    // Headers arrive as text, and are coerced as query parameters are.
    const own = String(ownStatus(operation));
    const headers = new Map(
      Object.entries(operation.headers ?? {}).map(([status, schema]) => [
        status,
        status === own
          ? part("Headers", "headers", schema, false)!
          : part(`Headers${status}`, `${status} headers`, schema, false)!,
      ]),
    );
    // A body with the headers of its answer.
    const replied = (status: string, type: string) => {
      const declared = headers.get(status);
      return declared ? `Reply[${type}, ${declared}]` : type;
    };

    // What a call that takes the declared answers as values returns has a
    // name.
    const result = errors.size > 0 || successes.size > 0 || headers.size > 0
      ? models.claim(`${base}Result`)
      : undefined;
    if (result) {
      results.push(
        ...assignment(
          0,
          `type ${result}`,
          undefined,
          [
            replied(own, response ?? "object"),
            ...[...successes].map(([status, type]) =>
              `Ok[Literal[${status}], ${replied(status, type)}]`
            ),
            ...[...errors].map(([status, type]) =>
              `Fail[Literal[${status}], ${replied(status, type)}]`
            ),
          ].join(" | "),
        ),
      );
    }

    rendered.push({
      operation,
      label,
      method: snakeCase(operation.operationId),
      ...(query && { query }),
      ...(body && { body }),
      ...(requestHeaders && {
        requestHeaders: {
          type: requestHeaders,
          required: ((operation.requestHeaders as { required?: unknown[] })
            .required ?? []).length > 0,
        },
      }),
      ...(response && { response }),
      errors,
      successes,
      headers,
      ...(result && { result }),
      ...(item && { item }),
    });
  }

  // What the module needs of its fixed part.
  const paginated = rendered.some((item) =>
    item.operation.pagination && item.response
  );
  const params = rendered.flatMap((item) => item.operation.pathParams);
  const succeeds = rendered.some((item) => item.successes.size > 0);
  const headed = rendered.some((item) => item.headers.size > 0);
  const asks = rendered.some((item) => item.requestHeaders);
  const fixed = [
    ...(params.some((param) => !param.catchAll) ? [SEGMENT] : []),
    ...(params.some((param) => param.catchAll) ? [REST] : []),
    ...(rendered.some((item) => item.query) ? [QUERY] : []),
    ...(rendered.some((item) => item.body) ? [BODY] : []),
    ...(asks ? [REQUEST_HEADERS, JAVASCRIPT_NUMBER] : []),
    ...(rendered.length > 0 ? [RESPONSES] : []),
    ...(rendered.some((item) => item.errors.size > 0) ? [RESULT] : []),
    ...(rendered.some((item) => item.successes.size > 0) ? [ANSWER] : []),
    ...(rendered.some((item) => item.successes.size > 0 && item.errors.size > 0)
      ? [OUTCOME]
      : []),
    ...(headed ? [HEADERS] : []),
    ...(rendered.some((item) => declaresHeaders(item))
      ? [replied(succeeds)]
      : []),
    ...(paginated ? [PAGINATION] : []),
  ];

  // What comes first under the banner: the types of the results and the
  // adapters, if the module has any.
  const adapterLines = rendered.flatMap(adapters);
  const head = [
    ...(paginated ? [PAGINATION_STYLES, "", ""] : []),
    ...(results.length > 0
      ? [
        "# What a call returns that takes the declared answers as values.",
        ...results,
        ...(adapterLines.length > 0 ? [""] : []),
      ]
      : []),
    ...adapterLines,
  ];
  const features = {
    declares: rendered.some((item) =>
      item.successes.size > 0 || item.errors.size > 0
    ),
    succeeds,
    headed,
    paginated,
    asks,
  };
  const modelLines = models.render();
  const body: string[] = [
    prelude(headed),
    ...(succeeds ? ["", "", OK] : []),
    ...(headed ? ["", "", REPLY] : []),
    "",
    "",
    ...(modelLines.length > 0 ? [...banner("Models"), ...modelLines] : []),
    ...banner("Client"),
    // Two empty lines between what is defined at the top level.
    [
      ...(head.length > 0 ? [head.join("\n")] : []),
      ...fixed,
      clientClass(rendered, false, features).join("\n"),
      clientClass(rendered, true, features).join("\n"),
    ].join("\n\n\n"),
  ];

  const source = body.join("\n");
  const withSafeInt = models.usesSafeInt ? `${SAFE_INT}\n${source}` : source;
  return [
    ...docstring(
      0,
      [
        `API models and client${
          options.source ? ` for ${options.source}` : ""
        }.`,
        "",
        "Generated by typed-endpoints. Do not edit.",
        "",
        "Needs Python 3.12 and Pydantic 2.12.",
        ...(skipped.length > 0
          ? [
            "",
            "Not in this module: server-sent event streams (" +
            skipped.map((operation) =>
              `\`${operation.method} ${operation.path}\``
            ).join(", ") + ").",
          ]
          : []),
      ].join("\n"),
    ),
    "",
    // What the module names, `SafeInt` included: an API whose only
    // integers are in it imports `Annotated` for it alone.
    ...imports(withSafeInt, IMPORTS),
    "",
    ...offered(withSafeInt),
    // Two empty lines before a class.
    ...(models.usesSafeInt ? [SAFE_INT, "", ""] : [""]),
    source,
    "",
  ].join("\n");
}

/**
 * The end of a `_result` method of an operation that declares headers:
 * the answer, its body given the headers of its status.
 *
 * @param answer The call that reads the answer.
 */
function withHeaders(item: Rendered, answer: string): string[] {
  const constant = item.method.toUpperCase();
  const own = String(ownStatus(item.operation));
  const kinds = [
    ...(item.successes.size > 0 ? ["Ok"] : []),
    ...(item.errors.size > 0 ? ["Fail"] : []),
  ];
  return [
    ...fit(8, "answer = ", answer),
    ...(kinds.length > 0
      ? [
        `        if isinstance(answer, ${kinds.join(" | ")}):`,
        ...(declaresHeaders(item)
          ? fit(
            12,
            "return ",
            `_replied(response, answer, _${constant}_HEADERS)`,
          )
          : ["            return answer"]),
      ]
      : []),
    ...(item.headers.has(own)
      ? fit(
        8,
        "return ",
        `Reply(answer, _read_headers(response, _${constant}_HEADERS[${own}]))`,
      )
      : ["        return answer"]),
  ];
}

/** Whether an answer other than the success of the response has headers. */
function declaresHeaders(item: Rendered): boolean {
  return [...item.successes.keys(), ...item.errors.keys()].some((status) =>
    item.headers.has(status)
  );
}

function adapters(item: Rendered): string[] {
  const name = item.method.toUpperCase();
  const lines: string[] = [];
  if (item.body) {
    lines.push(
      ...assignment(
        0,
        `_${name}_BODY`,
        `TypeAdapter[${item.body}]`,
        `TypeAdapter(${item.body})`,
      ),
    );
  }
  // Without a response schema the body is returned as it was parsed, of
  // a type the caller narrows.
  lines.push(
    ...assignment(
      0,
      `_${name}_RESPONSE`,
      `TypeAdapter[${item.response ?? "object"}]`,
      `TypeAdapter(${item.response ?? "object"})`,
    ),
  );
  if (item.successes.size > 0) {
    lines.push(
      ...assignment(
        0,
        `_${name}_SUCCESSES`,
        "dict[int, TypeAdapter[Any]]",
        `{${
          [...item.successes].map(([status, type]) =>
            `${status}: TypeAdapter(${type})`
          ).join(", ")
        }}`,
      ),
    );
  }
  if (item.errors.size > 0) {
    lines.push(
      ...assignment(
        0,
        `_${name}_ERRORS`,
        "dict[int, TypeAdapter[Any]]",
        `{${
          [...item.errors].map(([status, type]) =>
            `${status}: TypeAdapter(${type})`
          ).join(", ")
        }}`,
      ),
    );
  }
  if (item.headers.size > 0) {
    lines.push(
      ...assignment(
        0,
        `_${name}_HEADERS`,
        "dict[int, TypeAdapter[Any]]",
        `{${
          [...item.headers].map(([status, type]) =>
            `${status}: TypeAdapter(${type})`
          ).join(", ")
        }}`,
      ),
    );
  }
  if (item.operation.pagination) {
    lines.push(
      ...fit(
        0,
        `_${name}_PAGINATION = `,
        pagination(item.operation.pagination),
      ),
    );
    if (item.item) {
      lines.push(
        ...assignment(
          0,
          `_${name}_ITEM`,
          `TypeAdapter[${item.item}]`,
          `TypeAdapter(${item.item})`,
        ),
      );
    }
  }
  return lines;
}

/** The path of an operation as a Python f-string. */
function pathExpression(operation: ContractOperation): string {
  const path = operation.path.replace(
    /\{(\+?)(\w+)\}/g,
    (_, rest: string, name: string) =>
      `{${rest ? "_rest" : "_segment"}(${argumentName(name)})}`,
  );
  return `${operation.pathParams.length > 0 ? "f" : ""}${JSON.stringify(path)}`;
}

function clientClass(
  rendered: readonly Rendered[],
  isAsync: boolean,
  features: {
    /** Whether an operation declares successes or errors. */
    readonly declares: boolean;
    readonly succeeds: boolean;
    readonly headed: boolean;
    readonly paginated: boolean;
    /** Whether an operation takes request headers. */
    readonly asks: boolean;
  },
): string[] {
  const name = isAsync ? "AsyncClient" : "Client";
  const http = isAsync ? "httpx.AsyncClient" : "httpx.Client";
  const def = isAsync ? "async def" : "def";
  const wait = isAsync ? "await " : "";
  const iterator = isAsync ? "AsyncIterator" : "Iterator";
  const loop = isAsync ? "async for" : "for";

  const lines: string[] = [
    `class ${name}:`,
    ...docstring(
      4,
      [
        `The operations as ${isAsync ? "coroutines" : "methods"}.`,
        "",
        [
          "A plain call returns the parsed response and raises `ApiError` " +
          "for a status outside 200-299.",
          ...(features.declares
            ? [
              features.succeeds
                ? "`_result` returns a declared success as an `Ok` and a declared error as a `Fail`."
                : "`_result` returns a declared error as a `Fail`.",
            ]
            : []),
          ...(features.headed
            ? [
              features.declares
                ? "A body with the headers its answer declares is a `Reply`."
                : "`_result` returns a body with the headers its answer declares as a `Reply`.",
            ]
            : []),
          ...(features.paginated
            ? ["`_pages` and `_items` follow a paginated list to its end."]
            : []),
        ].join(" "),
      ].join("\n"),
    ),
    "",
    "    def __init__(",
    "        self,",
    "        base_url: str,",
    "        *,",
    `        http: ${http} | None = None,`,
    "        headers: Mapping[str, str] | None = None,",
    "    ) -> None:",
    '        """Send requests to `base_url`, with `http` if it is given.',
    "",
    "        A client that is given its `http` leaves it open when it is closed:",
    "        it belongs to whoever made it.",
    '        """',
    '        self._base_url = base_url.rstrip("/")',
    "        self._owns_http = http is None",
    `        self._http = http if http is not None else ${http}()`,
    "        self._headers = dict(headers or {})",
    "",
    `    ${def} ${isAsync ? "aclose" : "close"}(self) -> None:`,
    '        """Close the HTTP client, if this client made it."""',
    "        if self._owns_http:",
    `            ${wait}self._http.${isAsync ? "aclose" : "close"}()`,
    "",
    `    ${def} ${isAsync ? "__aenter__" : "__enter__"}(self) -> Self:`,
    '        """Use the client in a `with` statement, which closes it."""',
    "        return self",
    "",
    `    ${def} ${isAsync ? "__aexit__" : "__exit__"}(`,
    "        self,",
    "        kind: type[BaseException] | None,",
    "        error: BaseException | None,",
    "        traceback: TracebackType | None,",
    "    ) -> None:",
    '        """Close the client."""',
    `        ${wait}self.${isAsync ? "aclose" : "close"}()`,
    "",
    "    def _request(",
    "        self,",
    "        method: str,",
    "        path: str,",
    "        query: Mapping[str, Any] | None = None,",
    "        body: object = None,",
    ...(features.asks
      ? ["        headers: Mapping[str, str] | None = None,"]
      : []),
    "    ) -> httpx.Request:",
    ...(features.asks
      ? [
        '        """Build a request with the headers of the client and of the call.',
        "",
        "        A header of the call replaces the client's of the same name, whatever",
        "        its case.",
        '        """',
        "        sent = httpx.Headers(self._headers)",
        "        sent.update(headers or {})",
      ]
      : []),
    "        return self._http.build_request(",
    "            method,",
    "            self._base_url + path,",
    "            params=query or None,",
    "            json=body,",
    `            headers=${features.asks ? "sent" : "self._headers"},`,
    "        )",
    "",
    `    ${def} _send(`,
    "        self,",
    "        method: str,",
    "        path: str,",
    "        query: Mapping[str, Any] | None = None,",
    "        body: object = None,",
    ...(features.asks
      ? ["        headers: Mapping[str, str] | None = None,"]
      : []),
    "    ) -> httpx.Response:",
    ...fit(
      8,
      "return ",
      `${wait}self._http.send(self._request(method, path, query, body${
        features.asks ? ", headers" : ""
      }))`,
    ),
  ];
  if (features.paginated) {
    lines.push(
      "",
      `    ${def} _pages(`,
      "        self,",
      "        call: str,",
      "        first: httpx.Request,",
      "        query: dict[str, Any],",
      "        meta: _Pagination,",
      `    ) -> ${iterator}[object]:`,
      '        """Yield every page of a list, as parsed JSON.',
      "",
      "        A page after the first is asked for as the first was, with the next",
      "        query or at the next URL.",
      '        """',
      "        request = first",
      "        size: int | None = None",
      "        while True:",
      `            response = ${wait}self._http.send(request)`,
      "            if not response.is_success:",
      "                raise ApiError(response.status_code, _content(response))",
      "            page = _content(response)",
      "            yield page",
      "            if size is None:",
      "                size = len(_page_items(page, meta))",
      "            step = _next_page(call, meta, page, query, size)",
      "            if step is None:",
      "                return",
      '            if step[0] == "query":',
      "                query = step[1]",
      "                url = first.url.copy_with(params=query)",
      "            else:",
      "                url = _same_origin(call, response.url, step[1])",
      "            request = self._http.build_request(first.method, url, headers=first.headers)",
    );
  }

  for (const item of rendered) {
    lines.push("", ...operationMethods(item, { def, wait, iterator, loop }));
  }
  return lines;
}

function operationMethods(
  item: Rendered,
  words: { def: string; wait: string; iterator: string; loop: string },
): string[] {
  const { operation, label } = item;
  const { def, wait, iterator, loop } = words;
  const constant = item.method.toUpperCase();
  // A plain call resolves with the body of any success.
  const response = [
    ...new Set([item.response ?? "object", ...item.successes.values()]),
  ].join(" | ");

  // Headers by keyword: required when one of them is, wherever the
  // arguments with a default end.
  const { requestHeaders } = item;
  const parameters = [
    "self",
    ...operation.pathParams.map(({ name }) => `${argumentName(name)}: str`),
    ...(item.body ? [`body: ${item.body}`] : []),
    ...(item.query ? [`query: ${item.query} | None = None`] : []),
    ...(requestHeaders
      ? [
        "*",
        requestHeaders.required
          ? `headers: ${requestHeaders.type}`
          : `headers: ${requestHeaders.type} | None = None`,
      ]
      : []),
  ];
  const sent = requestHeaders ? ["headers=_request_headers(headers)"] : [];
  const send = `${wait}self._send(${
    [
      JSON.stringify(operation.method),
      pathExpression(operation),
      ...(item.query ? ["_query(query)"] : item.body ? ["None"] : []),
      ...(item.body ? [`_body(_${constant}_BODY, body)`] : []),
      ...sent,
    ].join(", ")
  })`;
  const summary = (operation.summary ?? operation.description)?.trim();

  const lines: string[] = [
    ...signature(4, `${def} ${item.method}`, parameters, response),
    ...docstring(8, `Call \`${label}\`.${summary ? `\n\n${summary}` : ""}`),
    ...fit(8, "response = ", send),
    ...(item.successes.size > 0
      ? [
        ...fit(
          8,
          "answer = ",
          `_answer(response, _${constant}_RESPONSE, _${constant}_SUCCESSES)`,
        ),
        "        return answer.body if isinstance(answer, Ok) else answer",
      ]
      : fit(8, "return ", `_expect(response, _${constant}_RESPONSE)`)),
  ];

  if (item.result) {
    const declared = item.successes.size > 0 && item.errors.size > 0
      ? "successes and errors"
      : item.successes.size > 0
      ? "successes"
      : item.errors.size > 0
      ? "errors"
      : undefined;
    const answer = item.successes.size > 0 && item.errors.size > 0
      ? `_outcome(response, _${constant}_RESPONSE, _${constant}_SUCCESSES, _${constant}_ERRORS)`
      : item.successes.size > 0
      ? `_answer(response, _${constant}_RESPONSE, _${constant}_SUCCESSES)`
      : item.errors.size > 0
      ? `_result(response, _${constant}_RESPONSE, _${constant}_ERRORS)`
      : `_expect(response, _${constant}_RESPONSE)`;
    lines.push(
      "",
      ...signature(4, `${def} ${item.method}_result`, parameters, item.result),
      ...docstring(
        8,
        [
          declared
            ? `Call \`${label}\`, with the declared ${declared} as values.`
            : `Call \`${label}\`, with the headers of its answer.`,
          ...(declared && item.headers.size > 0
            ? [
              "",
              "A body comes with the headers its answer declares, in a `Reply`.",
            ]
            : []),
        ].join("\n"),
      ),
      ...fit(8, "response = ", send),
      ...(item.headers.size > 0
        ? withHeaders(item, answer)
        : fit(8, "return ", answer)),
    );
  }

  if (operation.pagination && item.response) {
    // The query is given twice: in the first request, and as the values
    // the next page's query is made from.
    const pages = `self._pages(${
      [
        JSON.stringify(item.method),
        `self._request(${
          [
            JSON.stringify(operation.method),
            pathExpression(operation),
            item.query ? "_query(query)" : "None",
            ...sent,
          ].join(", ")
        })`,
        item.query ? "_query(query)" : "{}",
        `_${constant}_PAGINATION`,
      ].join(", ")
    })`;
    lines.push(
      "",
      ...signature(
        4,
        `${def} ${item.method}_pages`,
        parameters,
        `${iterator}[${item.response}]`,
      ),
      ...docstring(
        8,
        `Yield every page of \`${label}\`, from the one the query asks for.`,
      ),
      ...fit(8, `${loop} page in `, pages, ":"),
      `            yield _parse(200, page, _${constant}_RESPONSE)`,
    );
    if (item.item) {
      lines.push(
        "",
        ...signature(
          4,
          `${def} ${item.method}_items`,
          parameters,
          `${iterator}[${item.item}]`,
        ),
        ...docstring(8, `Yield every item of \`${label}\`, across its pages.`),
        ...fit(8, `${loop} page in `, pages, ":"),
        // The page is read as a page first: something else is not an
        // empty list.
        `            _parse(200, page, _${constant}_RESPONSE)`,
        `            for item in _page_items(page, _${constant}_PAGINATION):`,
        `                yield _parse(200, item, _${constant}_ITEM)`,
      );
    }
  }

  return lines;
}

/** `__all__` and the empty line after it; nothing without a public name. */
function offered(source: string, left: readonly string[] = []): string[] {
  const all = dunderAll(source, left);
  return all.length > 0 ? [...all, ""] : [];
}

/**
 * The fields of the class of each pagination style, by the name the
 * metadata gives them: what the client reads to find the next page.
 */
const PAGINATION_FIELDS: Readonly<
  Record<string, readonly [string, Readonly<Record<string, string>>]>
> = {
  cursor: ["_Cursor", {
    items: "items",
    cursor: "cursor",
    cursorParam: "cursor_param",
  }],
  cursorId: ["_CursorId", {
    items: "items",
    idField: "id_field",
    cursorIdParam: "cursor_id_param",
    limitParam: "limit_param",
  }],
  offset: ["_Offset", {
    items: "items",
    total: "total",
    offsetParam: "offset_param",
  }],
  page: ["_Page", {
    items: "items",
    pageParam: "page_param",
    perPageParam: "per_page_param",
    total: "total",
    totalPages: "total_pages",
  }],
  url: ["_Url", { items: "items", nextUrl: "next_url" }],
};

/** The pagination of an operation as a value of its style's class. */
function pagination(
  meta: NonNullable<ContractOperation["pagination"]>,
): string {
  const style = PAGINATION_FIELDS[meta.style];
  if (!style) throw new Error(`unknown pagination style "${meta.style}"`);
  const [type, fields] = style;
  const given = Object.entries(fields).flatMap(([key, field]) => {
    const value = (meta as unknown as Record<string, unknown>)[key];
    return typeof value === "string" ? [`${field}=${quoted(value)}`] : [];
  });
  return `${type}(${given.join(", ")})`;
}
