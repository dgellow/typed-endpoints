/**
 * A FastAPI module from a contract.
 *
 * The generated module holds:
 *
 * - a Pydantic model for every request part, response and declared error
 *   body of every operation, and for the headers an answer declares
 * - `Handlers`: a protocol with one method per operation, typed by those
 *   models. The application implements it in a file of its own, so
 *   generating again never overwrites application code, and a type
 *   checker reports a handler that no longer fits the routes
 * - the contract's schema of every request part, as Python data, and
 *   the checker for them (`fastapi_runtime.ts`)
 * - `create_router(handlers)`: an `APIRouter` whose routes check each
 *   request against the contract, call the handler and check what it
 *   returns, as the TypeScript handlers do: a request the contract
 *   refuses is a 400 with `{ error, in, issues }`, in Zod's words; a
 *   value the response model rejects is a 500 and is logged, never sent.
 *   So are headers the answer does not declare or their model rejects; a
 *   handler gives the declared ones with a body, in a `Reply`
 * - `create_app(handlers)`: an application with that router
 *
 * A route function takes the request as it is. FastAPI would validate
 * typed arguments with Pydantic, by other rules than the contract's.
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
import {
  assignment,
  docstring,
  dunderAll,
  fit,
  imports,
  type ImportTable,
  signature,
} from "./format.ts";
import {
  BODY,
  CHECKING,
  CONTRACT,
  DESCRIBED,
  PARAMS,
  QUERY,
  REFUSING,
  REQUEST_HEADERS,
  TEXT,
} from "./fastapi_runtime.ts";
import { JAVASCRIPT_NUMBER } from "./javascript_number.ts";
import {
  importedNames,
  ownStatus,
  pascalCase,
  PythonModels,
  RESERVED_NAMES,
  snakeCase,
} from "./models.ts";
import { CheckLists, schemaLiteral } from "./schema.ts";

/** The names a route function reads, which it cannot be named. */
const LOCAL_NAMES: ReadonlySet<string> = new Set([
  "handlers",
  "request",
  "router",
]);

/** What the generated module needs to be told. */
export interface FastApiOptions {
  /** Where the routes came from, for the module's docstring. */
  readonly source?: string | undefined;
  /**
   * What to do with a check no generated server can run (`refine()`,
   * `z.url()`, `trim()`): refuse the contract (the default), or leave the
   * check out and accept what it would refuse.
   */
  readonly unportableChecks?: UnportableChecks | undefined;
}

/** What the module may import: the names its source uses are imported. */
const IMPORTS: readonly ImportTable[] = [
  [
    ["asyncio", []],
    ["functools", []],
    ["json", []],
    ["logging", []],
    ["math", []],
    ["operator", []],
    ["re", []],
    [
      "collections.abc",
      ["AsyncIterator", "Awaitable", "Callable", "Coroutine"],
    ],
    ["dataclasses", ["dataclass"]],
    ["decimal", ["Decimal"]],
    ["enum", ["Enum"]],
    ["http", ["HTTPStatus"]],
    [
      "typing",
      ["Annotated", "Any", "Final", "Literal", "Protocol", "cast", "override"],
    ],
    ["urllib.parse", ["unquote_to_bytes"]],
  ],
  [
    ["fastapi", ["APIRouter", "FastAPI", "Request"]],
    ["fastapi.responses", ["JSONResponse", "Response", "StreamingResponse"]],
    ["fastapi.routing", ["APIRoute"]],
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

/** Fixed part of the module: what the models and the handlers share. */
const PRELUDE = `
logger = logging.getLogger("typed_endpoints")


@dataclass(frozen=True)
class Fail[StatusT: int, BodyT]:
    """An error response the operation declares: its status and its body."""

    status: StatusT
    body: BodyT


class InvalidRequestIssue(BaseModel):
    """One thing a request got wrong."""

    path: list[str | int]
    message: str
    code: str


class InvalidRequest(BaseModel):
    """The answer to a request that is refused before it reaches its handler.

    A 400 for a part the contract does not accept, or for a body that is not
    JSON; a 415 for a body that does not claim to be.
    """

    model_config = ConfigDict(populate_by_name=True)

    error: str
    part: Literal["body", "query", "params", "headers", "json", "content-type"] = Field(
        validation_alias="in", serialization_alias="in"
    )
    issues: list[InvalidRequestIssue]
`.trim();

/** Fixed part of the module: the 500 that says nothing about its cause. */
const INTERNAL_ERROR = `
def _internal_error() -> JSONResponse:
    return JSONResponse({"error": "Internal Server Error"}, status_code=500)
`.trim();

/** Fixed part of the module: a value as JSON, after its model checked it. */
const DUMP = `
def _dump(adapter: TypeAdapter[Any], value: object) -> object:
    """Write a value as JSON, after its model checked it.

    Pydantic does not validate a model instance again, so one that was
    built unchecked or changed after it was built would be sent as it is.
    The value is taken apart first and validated as plain data. Fields
    that were not set stay absent: absent and null are different.
    """
    plain = adapter.dump_python(
        value, by_alias=True, exclude_unset=True, warnings=False
    )
    return adapter.dump_python(
        adapter.validate_python(plain),
        mode="json",
        by_alias=True,
        exclude_unset=True,
    )
`.trim();

/**
 * Fixed part of a module whose operations declare successes besides their
 * response: what a handler answers them with.
 */
const OK = `
@dataclass(frozen=True)
class Ok[StatusT: int, BodyT]:
    """A success the operation declares besides its response.

    Its status, and its body.
    """

    status: StatusT
    body: BodyT
`.trim();

/**
 * Fixed part of a module whose operations declare successes besides their
 * response: what a handler returned, as the response.
 */
const RESPONSES_WITH_SUCCESSES = `
def _declared(
    where: str,
    answer: Ok[int, object] | Fail[int, object],
    declared: dict[int, TypeAdapter[Any]],
) -> Response:
    """Turn a declared success or failure into the response of its status.

    A success has a status from 200 to 299, a failure one from 400 up: an
    answer of the other kind is not declared, whatever its status.
    """
    if isinstance(answer, Ok):
        kind = "answered"
        fits = HTTPStatus.OK <= answer.status < HTTPStatus.MULTIPLE_CHOICES
    else:
        kind = "failed"
        fits = answer.status >= HTTPStatus.BAD_REQUEST
    adapter = declared.get(answer.status) if fits else None
    if adapter is None:
        logger.error(
            "%s: the handler %s with status %s, which the operation does not declare",
            where,
            kind,
            answer.status,
        )
        return _internal_error()
    try:
        return JSONResponse(_dump(adapter, answer.body), status_code=answer.status)
    except ValidationError:
        logger.exception(
            "%s: the body of the %s answer does not match its schema",
            where,
            answer.status,
        )
        return _internal_error()


async def _respond(
    where: str,
    pending: Awaitable[object],
    response: TypeAdapter[Any] | None,
    declared: dict[int, TypeAdapter[Any]],
    status: int | None = None,
) -> Response:
    """Turn what a handler returned into the response of the operation.

    The status of a success is the one the operation sets, if it sets one.
    The other successes and the failures it declares are by status in
    declared.
    """
    result = await pending
    if isinstance(result, Response):
        return result
    if isinstance(result, Ok | Fail):
        answer = cast("Ok[int, object] | Fail[int, object]", result)
        return _declared(where, answer, declared)
    if response is None and result is None:
        return Response(status_code=status or HTTPStatus.NO_CONTENT)
    if status == HTTPStatus.NO_CONTENT:
        logger.error("%s: the handler returned a value, and a 204 has no body", where)
        return _internal_error()
    try:
        body = result if response is None else _dump(response, result)
    except ValidationError:
        logger.exception(
            "%s: the returned value does not match the response schema", where
        )
        return _internal_error()
    return JSONResponse(body, status_code=status or HTTPStatus.OK)
`.trim();

/**
 * Fixed part of a module whose operations declare headers: what a handler
 * gives a body with its headers in.
 */
const REPLY = `
@dataclass(frozen=True)
class Reply[BodyT, HeadersT]:
    """A body, and the headers the operation declares for its answer."""

    body: BodyT
    headers: HeadersT
`.trim();

/**
 * Fixed part of a module whose operations declare headers: what the
 * router checks an answer with. A function that took each of these would
 * take more arguments than a reader keeps track of.
 */
const ANSWERS = `
@dataclass(frozen=True)
class _Answers:
    """What an operation answers with, by the models that check it.

    The model of the response, and the status the operation sets for it if
    it sets one. The models of the other answers it declares, and of the
    headers of each answer that has some, by status.
    """

    response: TypeAdapter[Any] | None
    declared: dict[int, TypeAdapter[Any]]
    headers: dict[int, TypeAdapter[Any]]
    status: int | None = None
`.trim();

/**
 * Fixed part of a module that reads a JSON body or writes declared
 * headers: what a JSON media type is.
 */
const JSON_MEDIA_TYPE = `
# A JSON media type: application/json, or a subtype with the +json suffix
# (RFC 6839, 3.1), parameters after it. A body is read as JSON under one, and
# a content-type a handler gives says which JSON its body is.
_JSON_MEDIA_TYPE = re.compile(
    r"application/(?:[!#$%&'*+.^_\`|~0-9a-z-]*\\+)?json[\\t ]*(?:;.*)?", re.IGNORECASE
)
`.trim();

/**
 * Fixed part of a module whose operations declare headers: the headers of
 * an answer, as they are sent.
 */
const HEADERS = `
def _unpack(value: object) -> tuple[object, object]:
    """Take a body and its headers apart; a body by itself has none."""
    if isinstance(value, Reply):
        reply = cast("Reply[object, object]", value)
        return reply.body, reply.headers
    return value, None


def _headers(
    where: str, status: int, given: object, declared: TypeAdapter[Any] | None
) -> dict[str, str] | None:
    """Write the headers of an answer as text, after their model checked them.

    Headers the operation does not declare for the status, and headers their
    model rejects, are logged, and there are none to send: the answer is a
    500. So are a value that is not a string, a number or a boolean, text a
    header cannot carry (see _header_text), and a content-type that is not
    JSON. A content-type given replaces application/json.
    """
    if declared is None:
        if given is None:
            return {}
        logger.error(
            "%s: the handler answered %s with headers, which the operation "
            "does not declare for it",
            where,
            status,
        )
        return None
    try:
        values = _dump(declared, {} if given is None else given)
    except ValidationError:
        logger.exception(
            "%s: the headers of the %s answer do not match their schema", where, status
        )
        return None
    written: dict[str, str] = {}
    for name, value in cast("dict[str, object]", values).items():
        text = _header_text(value)
        if text is None:
            logger.error(
                "%s: the header %s of the %s answer cannot be sent: %r",
                where,
                name,
                status,
                value,
            )
            return None
        written[name] = text
    content_type = written.get("content-type")
    if content_type is not None and not _JSON_MEDIA_TYPE.fullmatch(content_type):
        logger.error(
            "%s: the %s answer has a JSON body, and its content-type is %s",
            where,
            status,
            content_type,
        )
        return None
    return written


# What a header value carries as text: visible ASCII, with tab and space
# between, or nothing. RFC 9110 (5.5): a field value has no leading or
# trailing whitespace, and the bytes 0x80 to 0xFF it lets through are opaque
# data with no charset, which a client cannot read as text.
_HEADER_TEXT = re.compile(r"(?:[\\x21-\\x7e](?:[\\t\\x20-\\x7e]*[\\x21-\\x7e])?)?")


def _header_text(value: object) -> str | None:
    """Write a header's value as the TypeScript handlers do, or give None.

    A string as it is, a number or a boolean as JavaScript writes it; None
    for any other value, and for text a header cannot carry.
    """
    if isinstance(value, bool):
        text = "true" if value else "false"
    elif isinstance(value, int):
        text = str(value)
    elif isinstance(value, float):
        text = _javascript_number(value)
    elif isinstance(value, str):
        text = value
    else:
        return None
    return text if _HEADER_TEXT.fullmatch(text) else None
`.trim();

/**
 * Fixed part of a module whose operations declare headers and successes
 * besides their response: what a handler returned, as the response.
 */
const DECLARED_WITH_HEADERS = `
def _declared(
    where: str, answer: Ok[int, object] | Fail[int, object], answers: _Answers
) -> Response:
    """Turn a declared success or failure into the response of its status.

    A success has a status from 200 to 299, a failure one from 400 up: an
    answer of the other kind is not declared, whatever its status.
    """
    if isinstance(answer, Ok):
        kind = "answered"
        fits = HTTPStatus.OK <= answer.status < HTTPStatus.MULTIPLE_CHOICES
    else:
        kind = "failed"
        fits = answer.status >= HTTPStatus.BAD_REQUEST
    adapter = answers.declared.get(answer.status) if fits else None
    if adapter is None:
        logger.error(
            "%s: the handler %s with status %s, which the operation does not declare",
            where,
            kind,
            answer.status,
        )
        return _internal_error()
    body, given = _unpack(answer.body)
    headers = _headers(where, answer.status, given, answers.headers.get(answer.status))
    if headers is None:
        return _internal_error()
    try:
        content = _dump(adapter, body)
    except ValidationError:
        logger.exception(
            "%s: the body of the %s answer does not match its schema",
            where,
            answer.status,
        )
        return _internal_error()
    return JSONResponse(content, status_code=answer.status, headers=headers)
`.trim();

/**
 * Fixed part of a module whose operations declare headers and no success
 * besides their response: what a handler returned, as the response.
 */
const FAILURE_WITH_HEADERS = `
def _failure(where: str, failure: Fail[int, object], answers: _Answers) -> Response:
    """Turn a failure a handler returned into the response of its status."""
    declared = answers.declared.get(failure.status)
    if declared is None:
        logger.error(
            "%s: the handler failed with status %s, which the operation "
            "does not declare",
            where,
            failure.status,
        )
        return _internal_error()
    body, given = _unpack(failure.body)
    headers = _headers(
        where, failure.status, given, answers.headers.get(failure.status)
    )
    if headers is None:
        return _internal_error()
    try:
        content = _dump(declared, body)
    except ValidationError:
        logger.exception(
            "%s: the body of the %s failure does not match its schema",
            where,
            failure.status,
        )
        return _internal_error()
    return JSONResponse(content, status_code=failure.status, headers=headers)
`.trim();

/**
 * Fixed part of a module whose operations declare headers: the success of
 * the response, and what a handler returned as the response.
 */
function respondWithHeaders(succeeds: boolean): string {
  const declared = succeeds
    ? `
    if isinstance(result, Ok | Fail):
        answer = cast("Ok[int, object] | Fail[int, object]", result)
        return _declared(where, answer, answers)`
    : `
    if isinstance(result, Fail):
        return _failure(where, cast("Fail[int, object]", result), answers)`;
  return `
def _success(where: str, result: object, answers: _Answers) -> Response:
    """Turn the success a handler returned into the response of the operation.

    Its status is the one the operation sets, if it sets one.
    """
    value, given = _unpack(result)
    response, status = answers.response, answers.status
    own = status or (HTTPStatus.NO_CONTENT if response is None else HTTPStatus.OK)
    headers = _headers(where, own, given, answers.headers.get(own))
    if headers is None:
        return _internal_error()
    if response is None and value is None:
        return Response(status_code=own, headers=headers)
    if status == HTTPStatus.NO_CONTENT:
        logger.error("%s: the handler returned a value, and a 204 has no body", where)
        return _internal_error()
    try:
        body = value if response is None else _dump(response, value)
    except ValidationError:
        logger.exception(
            "%s: the returned value does not match the response schema", where
        )
        return _internal_error()
    return JSONResponse(body, status_code=status or HTTPStatus.OK, headers=headers)


async def _respond(
    where: str, pending: Awaitable[object], answers: _Answers
) -> Response:
    """Turn what a handler returned into the response of the operation."""
    result = await pending
    if isinstance(result, Response):
        return result${declared}
    return _success(where, result, answers)
`.trim();
}

/** Fixed part of the module: what a handler returned, as the response. */
const RESPONSES = `
def _failure(
    where: str, failure: Fail[int, object], errors: dict[int, TypeAdapter[Any]]
) -> Response:
    """Turn a failure a handler returned into the response of its status."""
    declared = errors.get(failure.status)
    if declared is None:
        logger.error(
            "%s: the handler failed with status %s, which the operation "
            "does not declare",
            where,
            failure.status,
        )
        return _internal_error()
    try:
        return JSONResponse(_dump(declared, failure.body), status_code=failure.status)
    except ValidationError:
        logger.exception(
            "%s: the body of the %s failure does not match its schema",
            where,
            failure.status,
        )
        return _internal_error()


async def _respond(
    where: str,
    pending: Awaitable[object],
    response: TypeAdapter[Any] | None,
    errors: dict[int, TypeAdapter[Any]],
    status: int | None = None,
) -> Response:
    """Turn what a handler returned into the response of the operation.

    The status of a success is the one the operation sets, if it sets one.
    """
    result = await pending
    if isinstance(result, Response):
        return result
    if isinstance(result, Fail):
        return _failure(where, cast("Fail[int, object]", result), errors)
    if response is None and result is None:
        return Response(status_code=status or HTTPStatus.NO_CONTENT)
    if status == HTTPStatus.NO_CONTENT:
        logger.error("%s: the handler returned a value, and a 204 has no body", where)
        return _internal_error()
    try:
        body = result if response is None else _dump(response, result)
    except ValidationError:
        logger.exception(
            "%s: the returned value does not match the response schema", where
        )
        return _internal_error()
    return JSONResponse(body, status_code=status or HTTPStatus.OK)
`.trim();

/** Fixed part of the module: what the handler of a stream yields, as frames. */
const STREAMS = `
class EventError(ValueError):
    """A handler yielded an event that cannot be written to its stream."""


class _Event(Protocol):
    """What the event classes of every stream have."""

    @property
    def event(self) -> str: ...

    @property
    def data(self) -> object: ...

    @property
    def id(self) -> str | None: ...

    @property
    def retry(self) -> int | None: ...


class _Ending(Enum):
    """What the task that runs a handler's generator puts after its last event."""

    DONE = "done"
    FAILED = "failed"


def _frame(event: _Event, events: dict[str, TypeAdapter[Any]]) -> str:
    """Write one event in text/event-stream framing, after its model checked it."""
    name = event.event
    data = events.get(name)
    if data is None:
        message = f"the handler yielded an event the stream does not declare: {name!r}"
        raise EventError(message)
    lines = [f"event: {name}"]
    # An empty id is meaningful: it resets the client's last event id.
    identifier = event.id
    if identifier is not None:
        # A line break would end the field, and the frame with it.
        if any(character in str(identifier) for character in "\\r\\n\\0"):
            message = f"the id of the event {name!r} has a line break: {identifier!r}"
            raise EventError(message)
        lines.append(f"id: {identifier}")
    retry = event.retry
    if retry is not None:
        if retry < 0:
            message = f"the retry of the event {name!r} is negative: {retry!r}"
            raise EventError(message)
        lines.append(f"retry: {retry}")
    payload = json.dumps(
        _dump(data, event.data),
        separators=(",", ":"),
        ensure_ascii=False,
    )
    lines.append(f"data: {payload}")
    return "\\n".join(lines) + "\\n\\n"


async def _produce(
    where: str, source: AsyncIterator[_Event], queue: asyncio.Queue[_Event | _Ending]
) -> None:
    """Run a handler's generator from its start to its end, in one task.

    What the handler holds across a \`yield\` (a timeout, a context variable)
    stays in the task that entered it, and the generator is closed here, not
    when the garbage collector finds it.
    """
    try:
        try:
            async for event in source:
                await queue.put(event)
        finally:
            # An async iterator is not always a generator, which closes.
            close = getattr(source, "aclose", None)
            if close is not None:
                await close()
    except Exception:
        logger.exception("%s: SSE stream error", where)
        await queue.put(_Ending.FAILED)
    else:
        await queue.put(_Ending.DONE)


async def _frames(
    where: str,
    source: AsyncIterator[_Event],
    events: dict[str, TypeAdapter[Any]],
    keep_alive: float | None,
) -> AsyncIterator[str]:
    # One event at a time: the handler is not asked for the next one before
    # this one is written.
    queue: asyncio.Queue[_Event | _Ending] = asyncio.Queue(maxsize=1)
    producer = asyncio.create_task(_produce(where, source, queue))
    try:
        while True:
            try:
                event = await asyncio.wait_for(queue.get(), keep_alive)
            except TimeoutError:
                # A comment: ignored by clients, seen by intermediaries.
                yield ": keep-alive\\n\\n"
                continue
            if event is _Ending.DONE:
                return
            frame = None
            if event is not _Ending.FAILED:
                try:
                    frame = _frame(event, events)
                except (AttributeError, ValidationError, ValueError):
                    # A value that is not an event has no name to write.
                    logger.exception("%s: SSE stream error", where)
            if frame is None:
                # A stream has no status once it has begun. The stream ends
                # here, after a comment: the handler failed, or yielded an
                # event that cannot be written, which is never sent. A client
                # that reconnects asks for what follows the last event it has.
                yield ": error\\n\\n"
                return
            yield frame
    finally:
        producer.cancel()
        await asyncio.gather(producer, return_exceptions=True)


class _EventStream(StreamingResponse):
    """A stream of server-sent events.

    As the response class of a route, it is also what the description
    FastAPI serves says the route answers.
    """

    media_type = "text/event-stream"


def _stream(
    where: str,
    source: AsyncIterator[_Event],
    events: dict[str, TypeAdapter[Any]],
    keep_alive: float | None,
) -> _EventStream:
    """Send the events a handler yields as a text/event-stream response."""
    return _EventStream(
        _frames(where, source, events, keep_alive),
        headers={"Cache-Control": "no-cache"},
    )
`.trim();

/** Fixed part of the module: the application. */
const APP = `
def create_app(handlers: Handlers) -> FastAPI:
    """Make an application that serves the operations with the given handlers.

    An application with a title, middleware or routes of its own includes
    \`create_router()\`, which is all this one has.
    """
    app = FastAPI()
    app.include_router(create_router(handlers))
    return app
`.trim();

/** One operation, with the Python names the module gives its parts. */
interface Rendered {
  readonly operation: ContractOperation;
  /** `GET /notes/{id}`. */
  readonly label: string;
  /** Name of the handler method and of the route function. */
  readonly method: string;
  readonly params?: string | undefined;
  readonly query?: string | undefined;
  readonly body?: string | undefined;
  /** The headers of the request, as the handler receives them. */
  readonly requestHeaders?: string | undefined;
  /**
   * The constant that holds each request part: the contract's schema of
   * it and its type.
   */
  readonly parts: { readonly [part in Part]?: string | undefined };
  readonly response?: string | undefined;
  /**
   * Successes declared besides the response, by status: their type
   * expressions.
   */
  readonly successes: ReadonlyMap<string, string>;
  /** Declared error bodies by status: their type expressions. */
  readonly errors: ReadonlyMap<string, string>;
  /** The headers each answer declares, by status. */
  readonly headers: ReadonlyMap<string, DeclaredHeaders>;
  /** What the handler returns: the name of that type. */
  readonly result: string;
  /** For an event stream: the type of its events. */
  readonly stream?: {
    /** Name of the union of the event classes. */
    readonly events: string;
    /** The type of each event's data, by event name. */
    readonly data: ReadonlyMap<string, string>;
    /** Seconds of silence before a keep-alive comment. */
    readonly keepAlive?: number | undefined;
  } | undefined;
}

/**
 * A part of a request, in the order the TypeScript handlers check them:
 * the first that is refused is the answer.
 */
type Part = "body" | "query" | "params" | "headers";

/** The parts, in that order. */
const PARTS: readonly Part[] = ["body", "query", "params", "headers"];

/** The parts in the order a handler takes them. */
const TAKEN: readonly Part[] = ["params", "query", "body", "headers"];

/** The headers an answer declares, as the module has them. */
interface DeclaredHeaders {
  /** The model of the headers. */
  readonly type: string;
  /** Whether a header is required: then a body has to be given with them. */
  readonly required: boolean;
  /** The headers as FastAPI's description lists them: a dict display. */
  readonly described: string;
}

/**
 * The type of a body a handler answers with, given the headers its
 * answer declares: in a `Reply` with them, or also by itself when no
 * header is required.
 */
function withHeaders(
  body: string,
  headers: DeclaredHeaders | undefined,
): string[] {
  if (!headers) return [body];
  const reply = `Reply[${body}, ${headers.type}]`;
  return headers.required ? [reply] : [body, reply];
}

/**
 * The headers of an answer, as FastAPI's description lists them: by name,
 * the schema of each, and whether it is required.
 */
function describedHeaders(
  schema: JsonSchema,
  models: PythonModels,
): string {
  const { properties, required } = schema as {
    properties?: Readonly<Record<string, JsonSchema>> | undefined;
    required?: readonly string[] | undefined;
  };
  const entries = Object.entries(properties ?? {}).map(([name, member]) =>
    `${JSON.stringify(name)}: {${
      [
        `"schema": ${schemaLiteral(member, models, { checks: false })}`,
        ...(required?.includes(name) ? ['"required": True'] : []),
      ].join(", ")
    }}`
  );
  return `{${entries.join(", ")}}`;
}

/** `/files/{+path}` as FastAPI writes it: `/files/{path:path}`. */
function fastApiPath(path: string): string {
  return path.replace(/\{\+(\w+)\}/g, "{$1:path}");
}

/** A banner between the parts of the module. */
function banner(title: string): string[] {
  const rule = `# ${"=".repeat(77)}`;
  return [rule, `# ${title}`, rule, "", ""];
}

/**
 * Render a contract as the source of a Python module.
 *
 * An operation that streams server-sent events has a handler that is an
 * async iterator of typed events.
 */
export function renderFastApi(
  contract: Contract,
  options: FastApiOptions = {},
): string {
  checkOperationIds(contract);
  refuseUnportableChecks(contract, options.unportableChecks);
  const models = new PythonModels();
  // Names the module has a use for, which no class may have; then the ids
  // of the schemas, kept for them: a name the module makes up yields to
  // both. An id on both sides of the contract may be two classes.
  models.forbid([...RESERVED_NAMES, ...importedNames(IMPORTS)]);
  models.reserve(schemaIds(contract).map(pascalCase));
  models.split(contract);
  const rendered: Rendered[] = [];
  /** The event classes of the streams: defined after the models. */
  const eventClasses: string[] = [];
  /** What each handler returns: defined after the models. */
  const results: string[] = [];
  /** The request parts as the contract has them: defined after the models. */
  const parts: string[] = [];
  const lists = new CheckLists();
  /** The constant of each part already written, by its schema. */
  const written = new Map<string, string>();

  for (const operation of contract.operations) {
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

    // An event stream: one class per event, typed by the event's data.
    let stream: Rendered["stream"];
    if (operation.events) {
      const classes: string[] = [];
      const dataTypes = new Map<string, string>();
      for (const [name, schema] of Object.entries(operation.events)) {
        const data = part(
          `${pascalCase(name)}Data`,
          `data of the event \`${name}\``,
          schema,
          true,
        )!;
        dataTypes.set(name, data);
        const className = models.claim(`${base}${pascalCase(name)}Event`);
        classes.push(className);
        eventClasses.push(
          `class ${className}(${models.base(true)}):`,
          ...docstring(4, `The event \`${name}\` of \`${label}\`.`),
          "",
          ...assignment(4, "data", data, undefined),
          ...assignment(
            4,
            "event",
            `Literal[${JSON.stringify(name)}]`,
            JSON.stringify(name),
          ),
          "    id: str | None = None",
          "    retry: int | None = None",
          "",
          "",
        );
      }
      const events = models.claim(`${base}Event`);
      eventClasses.push(
        ...assignment(0, `type ${events}`, undefined, classes.join(" | ")),
        "",
        "",
      );
      stream = {
        events,
        data: dataTypes,
        ...(operation.keepAlive !== undefined &&
          { keepAlive: operation.keepAlive / 1000 }),
      };
    }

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

    // Path, query and header values arrive as text and are coerced; a
    // body keeps its JSON types, as Zod requires.
    const params = part("Params", "path parameters", paramsSchema, false);
    const query = part("Query", "query", operation.query, false);
    const body = part("Body", "body", operation.body, true);
    const requestHeaders = part(
      "RequestHeaders",
      "request headers",
      operation.requestHeaders,
      false,
    );

    // What the contract says each part is, beside its type. Operations
    // that take the same part share it, as they share the type.
    const constant = (
      suffix: string,
      type: string | undefined,
      schema: JsonSchema | undefined,
    ): string | undefined => {
      if (!type || !schema) return undefined;
      // A body keeps its JSON types and the other parts are coerced: the
      // same schema is two types.
      const key = `${suffix === "BODY"}:${JSON.stringify(schema)}`;
      const name = `_${
        snakeCase(operation.operationId).toUpperCase()
      }_${suffix}`;
      const known = written.get(key);
      if (known !== undefined) {
        // The same part under this operation's name, as the models have
        // the same class under a name per operation.
        parts.push(`${name} = ${known}`);
        return name;
      }
      written.set(key, name);
      parts.push(
        ...assignment(
          0,
          name,
          `_Part[${type}]`,
          `_Part(${
            schemaLiteral(schema, models, { checks: lists })
          }, TypeAdapter(${type}))`,
        ),
      );
      return name;
    };
    const constants = {
      params: constant("PARAMS", params, paramsSchema),
      query: constant("QUERY", query, operation.query),
      body: constant("BODY", body, operation.body),
      headers: constant(
        "REQUEST_HEADERS",
        requestHeaders,
        operation.requestHeaders,
      ),
    };
    const response = part("Response", "response", operation.response, true);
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
    // The headers of each answer that declares some: the success of the
    // response under its status, the other answers under theirs. A
    // handler gives them as a value of their model, which checks it as a
    // response's checks a body. (A stream has begun before it has an
    // answer to give.)
    const own = String(ownStatus(operation));
    const headers = new Map<string, DeclaredHeaders>();
    for (
      const [status, schema] of Object.entries(
        stream ? {} : operation.headers ?? {},
      )
    ) {
      const [suffix, role] = status === own
        ? ["Headers", "headers"]
        : [`Headers${status}`, `${status} headers`];
      const { required } = schema as { required?: readonly string[] };
      headers.set(status, {
        type: part(suffix, role, schema, true)!,
        required: (required ?? []).length > 0,
        described: describedHeaders(schema, models),
      });
    }

    // What a handler returns has a name: its annotation stays short.
    const result = models.claim(`${base}Result`);
    if (!stream) {
      const success = withHeaders(response ?? "None", headers.get(own));
      results.push(
        ...assignment(
          0,
          `type ${result}`,
          undefined,
          [
            // No body is None, which is last, as ruff orders a union.
            ...success.filter((type) => type !== "None"),
            ...[...successes].map(([status, type]) =>
              `Ok[Literal[${status}], ${
                withHeaders(type, headers.get(status)).join(" | ")
              }]`
            ),
            ...[...errors].map(([status, type]) =>
              `Fail[Literal[${status}], ${
                withHeaders(type, headers.get(status)).join(" | ")
              }]`
            ),
            "Response",
            ...(success.includes("None") ? ["None"] : []),
          ].join(" | "),
        ),
      );
    }

    rendered.push({
      operation,
      label,
      method: snakeCase(operation.operationId),
      ...(params && { params }),
      ...(query && { query }),
      ...(body && { body }),
      ...(requestHeaders && { requestHeaders }),
      parts: Object.fromEntries(
        PARTS.filter((part) => constants[part]).map((
          part,
        ) => [part, constants[part]]),
      ),
      ...(response && { response }),
      successes,
      errors,
      headers,
      result,
      ...(stream && { stream }),
    });
  }

  // What the module needs of its fixed part: a block that nothing uses
  // is not written.
  const takes = (part: Part) =>
    rendered.some((item) => item.parts[part] !== undefined);
  const reads = PARTS.some(takes);
  const streams = rendered.some((item) => item.stream);
  const answers = rendered.some((item) => !item.stream);
  const succeeds = rendered.some((item) => item.successes.size > 0);
  const headed = rendered.some((item) => item.headers.size > 0);

  // The checker compiles the patterns of the contract, with what the
  // models compile theirs with.
  if (reads) models.compilesPatterns();

  const body: string[] = [
    PRELUDE,
    ...(succeeds ? ["", "", OK] : []),
    ...(headed ? ["", "", REPLY] : []),
    "",
    "",
    ...banner("Models"),
    ...models.render(),
    ...eventClasses,
    ...banner("Handlers"),
    "# What a handler returns: the response, a failure the operation declares,",
    "# or a response written by hand, which is sent as it is.",
    ...results,
    "",
    "",
    "class Handlers(Protocol):",
    '    """The operations of the API, one method each.',
    "",
    "    A method returns the response value, a `Fail` with a status the",
    "    operation declares, or a `Response`, which is sent as it is. The method",
    "    of an event stream is an async iterator of its events.",
    ...(headed
      ? [
        "",
        "    A body is given with the headers its answer declares in a `Reply`,",
        "    and has to be where one of them is required.",
      ]
      : []),
    '    """',
  ];

  for (const item of rendered) {
    body.push("", ...handlerSignature(item));
  }

  if (reads) {
    body.push(
      "",
      "",
      ...banner("Contract"),
      CONTRACT,
      ...(lists.size === 0 ? [] : [
        "",
        "",
        "# The checks of the schemas below: a list that many have is written once.",
        lists.definitions().join("\n"),
      ]),
      "",
      "",
      "# What the contract says each part of a request is, and the type the part",
      "# has once the contract accepts it.",
      // One text: a spread of every line is an argument per line.
      parts.join("\n"),
    );
  }

  body.push("", "", ...banner("Router"));
  if (headed) body.push(ANSWERS, "", "");
  for (const item of rendered) body.push(...adapters(item, headed));
  // A function per operation adds its route: one function with every
  // route in it grows with the API.
  for (const item of rendered) {
    body.push(
      "",
      "",
      ...signature(
        0,
        `def _add_${item.method}`,
        ["router: APIRouter", "handlers: Handlers"],
        "None",
      ),
      ...route(item, headed),
    );
  }
  body.push(
    "",
    "",
    "def create_router(handlers: Handlers) -> APIRouter:",
    ...docstring(
      4,
      reads
        ? [
          "Make a router whose routes call the given handlers.",
          "",
          "It needs nothing of the application it is included in: a request " +
          "the contract refuses is answered by the router itself.",
        ].join("\n")
        : "Make a router whose routes call the given handlers.",
    ),
    `    router = APIRouter(${reads ? "route_class=_Route" : ""})`,
    ...rendered.map((item) => `    _add_${item.method}(router, handlers)`),
    "    return router",
    "",
    "",
    APP,
  );

  const requests = [
    ...(reads ? [CHECKING, REFUSING] : []),
    ...(takes("params") || takes("query") || takes("headers") ? [TEXT] : []),
    ...(takes("body") ? [JSON_MEDIA_TYPE, BODY] : []),
    ...(takes("query") ? [QUERY] : []),
    ...(takes("params") ? [PARAMS] : []),
    ...(takes("headers") ? [REQUEST_HEADERS] : []),
    ...(reads ? [DESCRIBED] : []),
  ];
  if (requests.length > 0) {
    body.push("", "", ...banner("Requests"), requests.join("\n\n\n"));
  }
  const responses = [
    ...(reads || answers ? [INTERNAL_ERROR] : []),
    DUMP,
    ...(answers && headed
      ? [
        ...(takes("body") ? [] : [JSON_MEDIA_TYPE]),
        HEADERS,
        JAVASCRIPT_NUMBER,
        succeeds ? DECLARED_WITH_HEADERS : FAILURE_WITH_HEADERS,
        respondWithHeaders(succeeds),
      ]
      : answers
      ? [succeeds ? RESPONSES_WITH_SUCCESSES : RESPONSES]
      : []),
    ...(streams ? [STREAMS] : []),
  ];
  body.push("", "", ...banner("Responses"), responses.join("\n\n\n"));

  const source = body.join("\n");
  const withSafeInt = models.usesSafeInt ? `${SAFE_INT}\n${source}` : source;
  const lines: string[] = [
    ...docstring(
      0,
      [
        `API models, handlers and router${
          options.source ? ` for ${options.source}` : ""
        }.`,
        "",
        "Generated by typed-endpoints. Do not edit: implement `Handlers` in a " +
        "module of your own and pass it to `create_app()` or `create_router()`.",
        "",
        "Needs Python 3.12 and Pydantic 2.12.",
      ].join("\n"),
    ),
    "",
    // What the module names, `SafeInt` included: an API whose only
    // integers are in it imports `Annotated` for it alone.
    ...imports(withSafeInt, IMPORTS),
    "",
    // The logger is reached by its name in `logging`.
    ...offered(withSafeInt, [
      "logger",
    ]),
    ...(models.usesSafeInt ? [SAFE_INT, ""] : []),
    source,
    "",
  ];
  return lines.join("\n");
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

function handlerSignature(item: Rendered): string[] {
  const { operation } = item;
  if (item.stream) {
    // Not `async def`: an async generator function, called, is the
    // iterator.
    return [
      ...signature(
        4,
        `def ${item.method}`,
        ["self", ...handlerArguments(item), "last_event_id: str | None"],
        `AsyncIterator[${item.stream.events}]`,
      ),
      ...docstring(
        8,
        [
          `Answer \`${item.label}\` with a stream of events.`,
          "",
          "`last_event_id` is the id of the last event a client that " +
          "reconnects received; None on a first connection.",
        ].join("\n"),
      ),
      "        ...",
    ];
  }
  const summary = (operation.summary ?? operation.description)?.trim();
  return [
    ...signature(
      4,
      `async def ${item.method}`,
      ["self", ...handlerArguments(item)],
      item.result,
    ),
    ...docstring(
      8,
      `Answer \`${item.label}\`.${summary ? `\n\n${summary}` : ""}`,
    ),
    "        ...",
  ];
}

/** `{201: TypeAdapter(Note)}`: an adapter for each type, by status. */
function byStatus(types: Iterable<readonly [string, string]>): string {
  return `{${
    [...types].map(([status, type]) => `${status}: TypeAdapter(${type})`)
      .join(", ")
  }}`;
}

/**
 * Module-level adapters: what checks and writes each response.
 *
 * @param headed Whether the module's operations declare headers: then
 * what an operation answers with is one value.
 */
function adapters(item: Rendered, headed: boolean): string[] {
  const name = item.method.toUpperCase();
  if (headed && !item.stream) {
    return assignment(
      0,
      `_${name}_ANSWERS`,
      undefined,
      `_Answers(${
        [
          `response=${
            item.response ? `TypeAdapter(${item.response})` : "None"
          }`,
          `declared=${byStatus([...item.successes, ...item.errors])}`,
          `headers=${
            byStatus([...item.headers].map(([status, { type }]) =>
              [status, type] as const
            ))
          }`,
          ...(item.operation.status === undefined
            ? []
            : [`status=${item.operation.status}`]),
        ].join(", ")
      })`,
    );
  }
  if (item.stream) {
    return assignment(
      0,
      `_${name}_EVENTS`,
      "dict[str, TypeAdapter[Any]]",
      `{${
        [...item.stream.data].map(([event, type]) =>
          `${JSON.stringify(event)}: TypeAdapter(${type})`
        ).join(", ")
      }}`,
    );
  }
  return [
    ...(item.response
      ? assignment(
        0,
        `_${name}_RESPONSE`,
        "TypeAdapter[Any]",
        `TypeAdapter(${item.response})`,
      )
      : []),
    ...(item.successes.size > 0
      ? assignment(
        0,
        `_${name}_SUCCESSES`,
        "dict[int, TypeAdapter[Any]]",
        `{${
          [...item.successes].map(([status, type]) =>
            `${status}: TypeAdapter(${type})`
          ).join(", ")
        }}`,
      )
      : []),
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
  ];
}

function route(item: Rendered, headed: boolean): string[] {
  const { operation } = item;
  const name = item.method.toUpperCase();
  const decorator = operation.method.toLowerCase();

  // Read in the order the TypeScript handlers check a request: the body,
  // the query, the path, the headers. The first part that is refused is
  // the answer.
  const readers: Record<Part, string> = {
    body: "await _body",
    query: "_query",
    params: "_params",
    headers: "_request_headers",
  };
  const read = PARTS.filter((part) => item.parts[part]);
  const before = read.flatMap((part) =>
    fit(8, `${part} = `, `${readers[part]}(request, ${item.parts[part]})`)
  );
  const passed = TAKEN.filter((part) => item.parts[part])
    .map((part) => `${part}=${part}`);

  // What the operation answers, for the description FastAPI serves: the
  // success, the declared errors, and the refusals of a request; and the
  // headers of each answer that declares some.
  const documented = new Map<number, string>([
    ...(item.response && !item.stream
      ? [[operation.status ?? 200, item.response] as [number, string]]
      : []),
    ...[...item.successes, ...item.errors].map(([status, type]) =>
      [Number(status), type] as [number, string]
    ),
    ...(read.length > 0 ? [[400, "InvalidRequest"] as [number, string]] : []),
    ...(item.parts.body ? [[415, "InvalidRequest"] as [number, string]] : []),
  ]);
  const statuses = new Set([
    ...documented.keys(),
    ...[...item.headers.keys()].map(Number),
  ]);
  const responses = [...statuses]
    .sort((a, b) => a - b)
    .map((status) => {
      const model = documented.get(status);
      const headers = item.headers.get(String(status));
      return `${status}: {${
        [
          ...(model ? [`"model": ${model}`] : []),
          ...(headers ? [`"headers": ${headers.described}`] : []),
        ].join(", ")
      }}`;
    });

  const options = [
    JSON.stringify(fastApiPath(operation.path)),
    `operation_id=${JSON.stringify(operation.operationId)}`,
    item.stream ? "response_class=_EventStream" : "response_model=None",
    // The status of a success, as FastAPI describes it: the one the
    // operation sets, or 204 for an operation without a response.
    ...(item.stream || operation.status === undefined && item.response
      ? []
      : [`status_code=${operation.status ?? 204}`]),
    ...(operation.summary
      ? [`summary=${JSON.stringify(operation.summary)}`]
      : []),
    ...(operation.tags && operation.tags.length > 0
      ? [`tags=${JSON.stringify(operation.tags).replaceAll('","', '", "')}`]
      : []),
    ...(item.stream && responses.length === 0
      ? []
      : [`responses={${responses.join(", ")}}`]),
    // FastAPI describes a request from the arguments of the route
    // function, which takes the request as it is: the contract says what
    // it has to be.
    ...(read.length > 0
      ? [`openapi_extra=_described(${
        TAKEN.filter((part) => item.parts[part])
          .map((part) => `${part}=${item.parts[part]}`)
          .join(", ")
      })`]
      : []),
  ];
  const where = JSON.stringify(item.label);
  const taken = read.length > 0 || item.stream ? ["request: Request"] : [];
  // The route function is named after the operation, unless that is a
  // name it reads (the router, the handlers, the request): then with an
  // underscore after it, as Python spells a name that is taken. FastAPI is
  // given the operation id, so the function's name says nothing to it.
  const route = LOCAL_NAMES.has(item.method) ? `${item.method}_` : item.method;

  if (item.stream) {
    return [
      ...fit(4, "@", `router.${decorator}(${options.join(", ")})`),
      ...signature(4, `async def ${route}`, taken, "Response"),
      ...before,
      ...fit(
        8,
        "return ",
        `_stream(${where}, handlers.${item.method}(${
          [...passed, 'last_event_id=request.headers.get("Last-Event-ID")']
            .join(", ")
        }), _${name}_EVENTS, ${item.stream.keepAlive ?? "None"})`,
      ),
    ];
  }

  const call = `handlers.${item.method}(${passed.join(", ")})`;
  if (headed) {
    return [
      ...fit(4, "@", `router.${decorator}(${options.join(", ")})`),
      ...signature(4, `async def ${route}`, taken, "Response"),
      ...before,
      ...fit(
        8,
        "return ",
        `await _respond(${where}, ${call}, _${name}_ANSWERS)`,
      ),
    ];
  }
  return [
    ...fit(4, "@", `router.${decorator}(${options.join(", ")})`),
    ...signature(4, `async def ${route}`, taken, "Response"),
    ...before,
    ...fit(
      8,
      "return ",
      `await _respond(${where}, ${call}, ${
        item.response ? `_${name}_RESPONSE` : "None"
      }, ${
        item.successes.size > 0
          ? `_${name}_SUCCESSES | _${name}_ERRORS`
          : `_${name}_ERRORS`
      }${
        operation.status === undefined ? "" : `, status=${operation.status}`
      })`,
    ),
  ];
}

/** `__all__` and the empty line after it; nothing without a public name. */
function offered(source: string, left: readonly string[] = []): string[] {
  const all = dunderAll(source, left);
  return all.length > 0 ? [...all, ""] : [];
}
