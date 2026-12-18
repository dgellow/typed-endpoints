# Project: typed-endpoints

Research project exploring how far TypeScript's type system can go for HTTP
APIs. We push boundaries — dependent types via Zod, protocol state machines,
container morphisms — but the implementation and design quality bar is high.
Experimental does not mean sloppy.

## Tech

- **Runtime**: Deno (development, primary), Bun (supported, tested)
- **Validation**: Zod v4
- **Frameworks**: Fresh v2, Bun.serve, Hono, Next.js, SvelteKit, Astro,
  Nitro/h3, plain fetch handlers
- **Package**: `@dgellow/typed-endpoints` on JSR

## Commands

Always use the scripts, not bare `deno` commands (they set required
permissions):

- `./scripts/test` — run all tests
- `./scripts/test --update` — update snapshots
- `./scripts/lint` — check formatting (`deno fmt --check`), lint (`deno lint`),
  and type-check (`deno check`)
- `./scripts/format` — auto-format
- `./scripts/test-bun` — run `e2e_tests/bun` under Bun, against the sources
  installed as a package in a throwaway project (needs `bun`). Runs the Hono and
  h3 integrations inside the real frameworks
- `./scripts/check-framework-types` — type-check the integrations against the
  real Next.js, SvelteKit, Astro, Hono and h3 packages at pinned versions
- `./scripts/test-python` — run `e2e_tests/python` through `uv` (needs `uv`):
  `ruff format --check` and `ruff check` with every rule selected, then pyright
  in strict mode, over the generated modules, the hand-written handlers and the
  tests, and over the modules generated for APIs that use only a part of the
  generators; the adversarial corpus (`e2e_tests/python/corpus.ts`); then the
  conformance tests against the generated FastAPI application. Python is always
  run through `uv`
- `./scripts/bench-codegen` — time code generation on routes shaped like a real
  API (`scripts/bench_routes.ts`; 120 and 400 resources by default, about 1,000
  and 3,500 operations): extraction, then each target rendered from one
  contract. Prints times, heap growth and the SHA-256 of every output, so that
  two runs show whether a change kept the output identical; asserts nothing
- `./scripts/bench-types` — what the protocol types cost the type checker:
  protocols of 10, 50 and 200 steps in five shapes (`scripts/bench_types.ts`),
  run through a session or a plan, checked by TypeScript 6.0.3 and 7.0.2 with
  `--extendedDiagnostics`. Prints instantiations, check time and the errors per
  file; `--limit N` prints the most steps each shape checks with. Asserts
  nothing
- `./scripts/test-rust` — run `e2e_tests/rust` (needs `cargo` and `rustup`):
  `cargo fmt --check` (the generated module under the 2021 and 2024 style
  editions) and `cargo clippy -- -D warnings -W clippy::pedantic` over the
  generated modules and the hand-written handlers, the adversarial corpus
  (`e2e_tests/rust/corpus.ts`, each module an example of the crate),
  `cargo test` (unit tests, and the samples in the generated modules'
  documentation), then the conformance tests against the generated axum server
  and the generated client's tests against that server and the TypeScript
  handlers. The toolchain is the one `e2e_tests/rust/rust-toolchain.toml` pins:
  pedantic lints are added with every Rust release, so a newer clippy is a
  change of its own

## Environment

Every tool is pinned: a file of the repository names its version, the tool or
its installer reads that file on every machine, and a script that depends on the
version stops on another one. CI installs what the files name. A check says
something about the tools it ran with, so a result from an unnamed version is
not a result.

| Tool                   | Pinned in                                                                                                                                                      | Enforced by                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Deno, Bun              | `.tool-versions` (read by mise and asdf)                                                                                                                       | `scripts/pinned`, sourced by every script                                                                           |
| Deno dependencies      | `deno.lock`                                                                                                                                                    | `deno install --frozen`                                                                                             |
| uv                     | `required-version` in `e2e_tests/python/pyproject.toml`                                                                                                        | uv                                                                                                                  |
| Python                 | `e2e_tests/python/.python-version`                                                                                                                             | uv, which installs its own build of it (`python-preference = "only-managed"`); a version the pinned uv can download |
| Python packages, ruff  | `e2e_tests/python/uv.lock` (ruff also as `ruff==0.17.5` in `pyproject.toml`: a newer one has more rules)                                                       | `uv run --frozen`                                                                                                   |
| Rust, clippy, rustfmt  | `e2e_tests/rust/rust-toolchain.toml`                                                                                                                           | rustup; `scripts/test-rust` checks                                                                                  |
| Rust crates            | `e2e_tests/rust/Cargo.lock`                                                                                                                                    | `cargo --locked`                                                                                                    |
| Frameworks             | exact versions in `scripts/check-framework-types` (Next.js, SvelteKit, Astro, TypeScript) and `scripts/bun-package.ts` (Hono, h3)                              | the scripts install them                                                                                            |
| TypeScript (benchmark) | exact versions in `scripts/bench-types` (6.0.3, 7.0.2)                                                                                                         | the script installs them                                                                                            |
| npm packages under Bun | `e2e_tests/bun/bun.lock`, `e2e_tests/framework-types/bun.lock`, `scripts/bench-types.bun.lock`; the library's own dependencies at the versions `deno.lock` has | `bun install --frozen-lockfile`; `UPDATE_LOCK=1` writes the lockfile again                                          |
| GitHub Actions         | a commit after `uses:` in `.github/workflows`, the tag as a comment                                                                                            | GitHub                                                                                                              |
| CI runner              | `runs-on: ubuntu-24.04`                                                                                                                                        | GitHub                                                                                                              |

Raising a version is a change of its own: change the file, run the checks, fix
what the new version finds. A new tool gets a row here before it gets a check.
Not pinned: the build of the runner image. `ubuntu-24.04` names the release, and
GitHub chooses the build (two builds were seen within one run); the checks take
from it the shell, `git`, `rustup` and Node for the actions.

## Project Structure

```
src/
├── core/           # Shared types, request validation, OpenAPI generation
│   ├── routes.ts   # Route discovery (routeSources()), path conversion, operationId derivation
│   ├── path_segment.ts # pathSegment(), pathRest(): a path parameter in a URL; refuses "", "." and ".."
│   ├── policy.ts   # EndpointPolicy, definePolicy(), scopePolicy(), evaluatePolicy(), createCapabilityMint()
│   ├── handlers.ts # buildHandlers(), defineIntegration(): validation + policies + SSE for any framework
│   ├── file_routes.ts # loadFileRoutes(), path formatting for routers
│   ├── generated_file.ts # writeGenerated(): a generated file replaced whole, written only when it changes
│   ├── module_api.ts # readModuleApi(): handler object, per-method exports, default export; importRouteApi(), the one importer of the generators
│   ├── runtime.ts  # The only place that knows the runtime (Deno subprocess for import maps; preloadModules(): route files as one module graph on Deno)
│   ├── zod_internals.ts # The only reader of schema._zod (def, type, checks, unwrap, optionality)
│   ├── arbitrary.ts # arbitrary(schema): a seeded, valid value of any schema
│   ├── laws.ts     # checkResourceLaws(): lens laws of a GET/PUT route, against a server
│   ├── dependent.ts # projection(), expansion(): response type depends on the request
│   ├── selection.ts # selection(), selectOf(), parseSelect(): ?select=id,author(name)
│   ├── selection_types.ts # Type-level select-string parser (ParseSelect, Selected, Selection)
│   └── dependent_types.ts # Type-level functions (ResponseFamily, Apply, Resolve); no imports
├── integrations/   # fresh, bun, hono, next, sveltekit, astro, nitro, fetch; vite (generated files, in build and dev)
├── client/         # Typed HTTP client
│   └── sse.ts      # Incremental text/event-stream parser
├── protocol/       # Multi-step protocol DSL (experimental)
│   ├── types.ts    # Step, DependentStep, MappedStep, composition types
│   ├── dsl.ts      # Builders: step(), dependentStep(), mappedStep(); validateProtocol()
│   ├── mapping.ts  # Declarative field mappings: fromStep()
│   ├── client.ts   # Type-safe session execution
│   ├── plan.ts     # PlanOf/ResultOf, runPlan(): runs sequence/repeat/choice/branch/parallel
│   ├── fuzz.ts     # fuzzProtocol(): forbidden probes, invariants, faults, YieldController interleaving
│   ├── server.ts   # serverProtocol(), createServerProtocolEngine(): concurrent, basis-fenced server state machines
│   ├── errors.ts   # ProtocolError hierarchy thrown by sessions
│   ├── introspect.ts # Zod schema path lookup used by validateProtocol()
│   ├── http.ts     # HTTP executor for real endpoints
│   ├── openapi.ts  # x-protocols OpenAPI extension
│   ├── compose.ts  # Endpoint composition (fromEndpoint, fromEndpointMapped)
│   ├── typegen.ts  # Branded type generation from protocols (+ subprocess helper)
│   └── oauth.ts    # OAuth 2.0 reference implementation
├── pagination/     # Cursor, offset, page, URL pagination helpers
├── tsgen/          # TypeScript type generation from routes
│   ├── ir.ts       # TsTypeGraph arena + Zod → IR lowering
│   ├── plan.ts     # Reachability, structural equivalence, SCC cycle breaking, hoisting, naming
│   ├── format.ts   # Line-width-aware AST pretty-printer for TypeScript types
│   ├── zod.ts      # Single-schema zodToTypeString() facade over ir/plan/format
│   ├── extract.ts  # Route import + IR/JSON Schema extraction (in-process and subprocess)
│   ├── check_program.ts # checkProgram(): a schema's checks as contract rows, in Zod's order and words
│   └── generate.ts # types / client / routes output formats
├── contract/       # generateContract(): the routes as data, JSON Schema per part
│   ├── checks.ts   # x-checks rows, checksOf() (rows of a node, or those its keywords state), the refusal of unportable checks
│   ├── caseless.ts # caseless(): a pattern under the i flag spelled out without it, as JavaScript folds case
│   └── types.ts    # TypeGraph: schemas as named, shared types; the cycles as strongly connected components
├── python/         # Pydantic models (models.ts), a FastAPI module (fastapi.ts), the contract as dicts (schema.ts), the runtime that checks requests against it (fastapi_runtime.ts), an httpx client (client.ts), numbers as JavaScript writes them (javascript_number.ts), layout as ruff formats (format.ts)
├── rust/           # serde types (models.ts), the contract as statics (contract.ts), the runtime that checks against it (runtime.ts), the axum module (axum.ts), a reqwest client (client.ts, client_runtime.ts)
├── cli.ts          # CLI entry point
└── mod.ts          # Main module exports
e2e_tests/          # End-to-end tests (protocol flows, Fresh server, CLI, Vite)
e2e_tests/bun/      # Tests run by Bun (`bun:test`); excluded from Deno's tools
e2e_tests/framework-types/ # Compile-only check against the frameworks' types
e2e_tests/conformance/ # The suite every server passes (suite.ts), the recorded refusals
e2e_tests/corpus/   # Adversarial corpus: small APIs that each break one assumption of a generator, and requests every server answers as Zod does (cases.ts)
e2e_tests/python/   # uv project: generated FastAPI module and client, handlers
e2e_tests/rust/     # cargo project: generated axum module, handlers; a hand-written protocol session (src/oauth_session.rs)
```

## Testing

- Deno native test runner (`Deno.test`)
- Assertions from `@std/assert` (`assertEquals`, `assertRejects`)
- Snapshots from `@std/testing/snapshot` (`assertSnapshot`)
- Test files use `_test.ts` suffix, colocated with source
- E2E tests in `e2e_tests/`

## Conventions

- Import map aliases: `@/` maps to `./src/`
- All interfaces use `readonly` properties
- An optional property accepts `undefined` (`readonly a?: T | undefined`), so
  that a caller under `exactOptionalPropertyTypes` can forward a value it may
  not have. `deno.json` turns that option on for every check;
  `src/exact_optional_test.ts` scans the published sources for the rule
- `deno.json` also sets `noImplicitReturns` and `noUncheckedIndexedAccess` (and
  `scripts/check-framework-types` enables `exactOptionalPropertyTypes` and
  `noUncheckedIndexedAccess` too). `ok()` and `fail()` return `Answer<…>`
  (`& void`) so that a handler may fall off its end after one; an endpoint
  without `response` then checks its answers through the rest parameter of
  `endpoint()` (`CheckAnswers`), since `void` would admit any
- Step types use `__kind` discriminant for tagged unions
- Type parameters preserve literal types (use `const` generic modifier)
- `// deno-lint-ignore no-explicit-any` where variance compatibility requires it
- Schema introspection goes through `src/core/zod_internals.ts`; no other file
  reads `schema._zod`
- Published sources run on Deno and Bun: file access through `node:` modules,
  the `Deno` API only in `src/core/runtime.ts`, imports by relative path (no
  `@/` alias, no `@std/`). `src/portability_test.ts` enforces it. On Deno, avoid
  `node:child_process` and `fs.access`: they need `--allow-env` and
  `--allow-sys`
- A handler returns a value (typed by `z.input` of the response schema, parsed
  at runtime, reduced by `projection()`/`expansion()` rules, sent as JSON), a
  `fail(status, body)` for an error the endpoint declares in `responses` (typed
  and parsed by the schema declared for that status), or a `Response` (sent
  unchecked). A value or failure body the schema rejects is a 500 and is logged,
  never sent
- A framework integration is a thin wrapper around `core/handlers.ts`
  (`defineIntegration()`). It describes the framework's handler argument by the
  members it reads (no dependency on the framework), offers a `with…<T>()`
  factory for the framework's real type, and exposes `.withPolicy()` (making
  `policy` required on every endpoint at compile time and checked at build time)
- Route modules expose definitions in one of three shapes
  (`core/module_api.ts`): a `handler` object with `__apiDef`, per-method exports
  carrying `__methodDef`, or a default export whose method is in the file name
- Route file layouts are `RouteConvention`s (`core/routes.ts`); generators take
  `convention`. A new integration needs: tests with the documented handler
  arguments, a fixture in the framework's layout, an entry in
  `e2e_tests/framework-types/check.ts`, and a real run if the framework is light
  enough to install in `scripts/test-bun`
- Protocol module: `dependentStep()` for dynamic schemas, `mappedStep()` for
  static literal forwarding. The fields a mapped step forwards are optional in
  its request (`Forwarded` in `StepInput`); `completeRequest()` fills them in
  for sessions and plans, and a value that is given is still checked
- A dependent step names its dependency by reference (`dependsOn: stepObject`)
  and states the responses it can follow with `when`, not with `z.never()`
- Type-level guarantees are tested with `@ts-expect-error`; an unused directive
  fails the type-check

## Key Concepts (Endpoint Policies and Capabilities)

`src/core/policy.ts` splits endpoint authorization around Zod request parsing:
Stage 1 (`policy.authenticate(context)`) runs before reading or validating the
body so unauthenticated requests never reach Zod; Stage 2 parses `params`,
`query`, `headers` and `body` once; Stage 3 (`scopePolicy()` or inline
`authorize` on `endpoint()`) runs against the typed, defaulted values and hands
its non-refusal return value to `handler(ctx, validated, capability)`.
`EndpointPolicy` keeps post-Zod authorizers behind `[POLICY_AUTHORIZE]` so
`TCapability` remains covariant (`out TCapability`). `createCapabilityMint()`
combines a phantom brand symbol (`Capability<TTag, TValue>`) with a `WeakSet`
provenance check (`mint.is()` / `mint.verify()`). Named policies surface as
`x-policy` in OpenAPI, `policy` on `ContractOperation`, and `policy` in
generated `Api` types; `evaluatePolicy()` runs the same pipeline on non-HTTP
transports.

## Key Concepts (Typed Client)

The `client` format generates the `Api` type and a `routes` value. Types are
erased, so the client needs the value to know a call's HTTP method and path
template; each `Api` method also carries its `path` as a literal type, from
which the client types compute the arguments: the trailing path parameter is the
`id` argument, the others are required in `options.params` (`PathParamNames`,
`TrailingParam`). A catch-all is `{+name}` (RFC 6570 reserved expansion). PUT is
`update`, or `replace` when the path also defines PATCH. Without `routes`, the
client falls back to deriving URLs from property names. End-to-end coverage:
`e2e_tests/client_routes_test.ts`.

## Key Concepts (Declared Error Responses)

`responses: { 404: Schema }` on an endpoint declares error bodies per status.
`endpoint()` keeps the statuses as literal types (`TResponses`, a `const` type
parameter). The client format writes them as `errors` in `Api` and in the route
table; `method.result()` returns a declared status as a value and still throws
`ClientError` for any other. `fromEndpoint(..., { outcome: true })` makes a
step's response `{ ok, status, body }` with one variant per declared status
(`EndpointOutcome`), and the HTTP executor answers those statuses as responses.
End to end: `e2e_tests/error_responses_test.ts`,
`e2e_tests/protocol_outcome_test.ts`.

A success besides `response` is declared the same way (`responses: { 201 }`, 200
to 203) and answered with `ok(status, body)`, the `Success` twin of `Failure`.
The client format writes the declared successes as `successes` and the status of
`response` as `status`, which `result()` tells apart; the contract has
`successes`; FastAPI answers an `Ok`, axum a success enum per operation. The
conformance fixture's `PUT /api/notes/{id}` is an upsert.

An answer can declare headers: `responseHeaders` for the success of `response`
(given with `withHeaders(value, headers)`), `{ schema, headers }` in `responses`
(the third argument of `ok()` / `fail()`). Header schemas are objects of
lower-case names; headers are parsed like bodies and written as text. The
contract has `headers` by status, the client format writes them in `Api`, and
`result()` gives them typed per status. The fixture's `POST /api/notes` answers
a `Location`, `GET /api/notes/{id}` an `ETag`.

## Key Concepts (Pagination)

A pagination helper (`cursor.paginated()` and four more) returns the query
schema, the response schema, the metadata (`__pagination`) and a `page()`
builder that is not enumerable, so spreading the result into `endpoint()` copies
schemas and metadata only. The client format writes the metadata into the route
table; `list.pages()` / `list.items()` read it there and ask for the next page
by style (`nextPage()` in `client/index.ts`). End to end, one endpoint per
style: `e2e_tests/pagination_test.ts`.

## Key Concepts (Resource Laws)

A route with GET and PUT is a lens (view, update). `checkResourceLaws()` sends
generated bodies to a server and checks `get-get`, `get-put`, `put-get` (the
view contains the body as the schema parses it) and `put-put` (PUT `w`, PUT `u`,
PUT `w` gives the view after the first PUT `w`; covers idempotence and a PUT
that merges). PATCH is checked without `put-put`. A non-2xx answer is a refusal
and a view the body schema rejects is a skip; neither is a violation, and
neither counts as held. Each broken handler in `src/core/laws_test.ts` fails the
law named for it and no other; end to end in `e2e_tests/resource_laws_test.ts`.

## Key Concepts (Other Languages)

Generators for other languages read a contract (`src/contract`), not TypeScript
type text: every operation with a JSON Schema per part, taken from the schema's
own Standard Schema interface (`schema["~standard"].jsonSchema`), which needs no
import of `zod` and so works in the extraction subprocess. Request parts are the
input side, responses the output side; what JSON Schema cannot state is `{}`.

What a value has to satisfy besides its type is a node's check program
(`src/contract/checks.ts`): rows (`min_length`, `pattern`, `number_format`, …)
in the order Zod runs them, each with the words of every issue it can raise, as
Zod's error maps give them (`checkProgram()`, run from the `override` hook of
the JSON Schema conversion). A node has them under `x-checks` only where its
keywords do not state them already (`statedByKeywords()`), so a contract is the
size of its JSON Schema for most APIs; `checksOf()` reads either. The runtimes
interpret rows and copy words: no issue wording is in a runtime template. A
check no runtime can run (a function, a transform, a regex flag other engines
read otherwise, a message that depends on the value) is an `unportable` row with
its reason; `renderFastApi()` and `renderAxum()` refuse a contract that has one
unless given `unportableChecks: "ignore"` (`--unportable-checks`). The corpus
cases `checks_as_zod_runs_them` and `checks_no_runtime_runs` hold the rules of
when a row runs (module doc of `checks.ts`). A pattern with the `i` flag reaches
a runtime spelled out without it (`withoutCase()`), since Python and Rust fold
case otherwise than JavaScript.

A claim about generated code in another language is established by running it:
`e2e_tests/conformance/suite.ts` is one test suite run against the fixture's
TypeScript handlers (`e2e_tests/conformance_test.ts`), the generated FastAPI
application (`./scripts/test-python`) and the generated axum server
(`./scripts/test-rust`). A server that answers differently is fixed, or the
difference is declared where the suite is called (`Difference`); a declared
difference is asserted, not skipped; one that no server declares any more is
removed with its branch. `refusals.json` records what the TypeScript handlers
answer to 32 requests they refuse, and every server answers the same, word for
word.

The Python generator writes one module: Pydantic models, a `Handlers` protocol,
the contract's schema of every request part as a dict (`src/python/schema.ts`),
`create_router()`. User code implements `Handlers` elsewhere. A request is not
validated by FastAPI: a route function takes the `Request`, and the module's
fixed part (`src/python/fastapi_runtime.ts`, a port of the Rust runtime's
checker) checks each part against the contract, runs its check rows, and only
then builds the Pydantic model. Each distinct list of rows is a module constant
(`_CHECKS_1`), as each is a `static` in Rust. A refusal is an exception the
router's own route class answers, so `create_router()` needs nothing of the
application. The request is described for FastAPI's OpenAPI from the contract
(`openapi_extra`). A block of the fixed part is written only into a module that
uses it, in the client too; modules for APIs that use a part
(`e2e_tests/python/partial_modules.ts`) are checked by ruff and pyright too.
Responses are still validated by Pydantic. The one declared difference of
FastAPI is what the ASGI server does to a path before the router has it
(`encoded-slash-is-a-slash`). The generated Python client (`test_client.py`) is
run against the TypeScript and the FastAPI server; logic that the fixture does
not reach has Python unit tests (`test_pagination.py` for pagination styles
other than cursor, `test_requests.py` for the request handling).

Generated code is not just code that works: it is written as a person would
write it in that language, and the language's own tools say so. For Rust that is
enforced by `./scripts/test-rust` (rustfmt and clippy's pedantic lints over the
generated module), for Python by `./scripts/test-python` (ruff's formatter and
every ruff rule over the generated modules; `pyproject.toml` lists the few rules
that are off, each with its reason). A property of generated code is claimed
after it was measured, with the same metric for every server compared.

Generated Python is laid out by `src/python/format.ts`, which breaks a statement
that is too wide the way `ruff format` does: the generators build a statement as
one line and never run a formatter. A new shape of statement is tried against
the formatter before it is relied on. The fixed part of the FastAPI module is
Python text in a template: a change to it is checked by generating and running
`./scripts/test-python`.

The Rust generator reads the contract through `TypeGraph`
(`src/contract/types.ts`), which decides what a nominal language needs decided:
a name for every object, union and set of literals; the same object recognised
as one type whatever document it is in (`canonical()`); with `mergeSides`, the
request side and the response side of a schema as one type; the definitions that
hold each other by value, as strongly connected components (`components()`), on
which the Rust types box every reference within a cycle, whatever the order of
the operations; a non-object type that refers to itself made a definition
(`named`); the member that decides a union's alternative (`discriminatorOf()`,
which the types and the checker both use).

The module it writes has the API first and two private modules after it:
`contract` (the schemas as `static` Rust data, also when one refers to itself,
and each pattern compiled once) and `runtime` (`src/rust/runtime.ts`: Rust
source in `String.raw` templates, so no backtick and no `${` in it, kept as
rustfmt writes it). The runtime does not validate with `serde`: it checks JSON
against the contract, runs its check rows, and only then builds the typed value.
Checking reads the value and never copies it; numbers are read as JavaScript
reads them once, before. Every handler returns a `Result`: a declared error is a
variant of the operation's error type, anything else an `InternalError`. serde
writes a struct's string constant, except for a variant of a union, where it
would not be read. Python's models read the same `TypeGraph`, with
`mergeSides: "closed"`: the two sides of a schema are one class unless a default
sets them apart (`split()` names them `<Id>Input` and `<Id>Output`), because a
Python class says whether a member has to be given. `PythonModels` has no walk
of the schemas: it writes a definition of the graph the first time a type names
it, so classes come before their use and long patterns are numbered in the order
the schemas are read; the docstring of a nested class comes from the graph's
`origin` hook.

Names at a module's top level are taken in one order, whatever the order of the
operations. First come what the language and the module have a use for
(`forbid()`: the prelude or builtins, the imports, the fixed items), which no
type may have. Then the ids of the schemas (`reserve()`, from `schemaIds()`),
kept for those schemas. Then what a generator makes up (`claim()`: `SearchError`
for the errors of `search`), which yields to both by taking the next number. A
schema whose id is forbidden is given the next name too (`String2` in Rust,
`BaseModel2` in Python). An id whose object differs between the input and the
output side is two Python classes, `<Id>Input` and `<Id>Output`, as Pydantic
names the two modes of a model. Operation ids that are one name once cased are
refused (`checkOperationIds()`), by `generateContract()` and by every renderer.

The Rust client (`src/rust/client.ts`) has the same types and no contract: a
response is read by serde into its type. Its fixed part
(`src/rust/client_runtime.ts`) carries its own unit tests in a `#[cfg(test)]`
module, which run in whatever crate the module is put in. A template is kept as
rustfmt writes it by formatting a generated module and writing the fixed parts
back.

An API with an event stream gets a third private module, `streams`, and two
public types: the handler of a stream returns an `EventStream<T>` (a boxed
stream of `Result<Event<T>, InternalError>`), `T` an enum with a variant per
event. The frames are axum's `Sse`; an event is checked against the contract
before it is written, and a failure ends the stream with `: error`.

## Key Concepts (Request-Dependent Responses)

A response type can be a function of the request (`?fields=`, `?expand=`).
TypeScript has no type-level lambda, so the function is an interface whose
`response` member refers to `this["request"]` (`ResponseFamily`), applied by
intersection (`Apply`). A schema built by `projection()` / `expansion()` is the
type that holds for every request and carries the rule; the client generator
emits `Dependent<Family, Fallback>` and client methods resolve it against the
`const`-captured options of each call. A claim about a response type is tested
against a live server in `e2e_tests/dependent_response_test.ts`.

A family can also constrain the request (`requires`, collected by `Requires`).
`Selection` parses a select string with template literal types and requires a
`SelectError<reason>` parameter when it does not fit, which makes an unknown
field a compile error at the call. The type-level parser and the runtime parser
(`parseSelect()`) are kept in agreement by tests that check one literal against
both (`src/core/selection_test.ts`); end to end in
`e2e_tests/selection_test.ts`.

## Key Concepts (Protocol Module)

Based on André Videla's container morphisms research. The sequential product
(`>>`) means the request type of step N+1 is a function of the response of step
N. TypeScript can't express dependent types, so:

- **Compile-time**: tracks which step _names_ are done (union type `TDone`) and
  what is known about their responses (`TSeen`: which variant came back, which
  optional fields have a value). A step that follows one variant is available
  only after `session.ready(step)` or `session.narrow(step, guard)`
- **Runtime**: enforces actual value constraints via Zod (`z.literal()`), and
  the same variant conditions (`when`) for callers that bypass the types
- **Plans**: a composition node has a request type (`PlanOf`) and a response
  type (`ResultOf`) by recursion on the node; `runPlan()` interprets it. The
  request to a sequence is `{ first, rest }` with `rest` a function of the first
  result; to a repetition, `undefined` or `{ next, rest }`. No plan member is
  called `then` (a thenable would be called by `await`). `PlanOf` threads what
  is known (`Known`: step name to the type its latest response is known to have;
  `After<Node, Known>`) and gives a step that cannot run there the uninhabited
  type `NotReady`. `branch(step, predicate, sides)` names the step it asks about
  and narrows what is known on each side
- **Renewal**: `renewing(step, renewed, combine?)` makes a step's response the
  latest response of `renewed` (refresh-token rotation, cursors). One function,
  `responsesAfter()` in `client.ts`, applies own response, renewal and
  revocation for sessions, plans and the fuzzer. Types: `SeenAfter`, `DoneAfter`
  (session), `Renewed` in `AfterStep` (plan)
- **Fuzzing**: `fuzzProtocol()` walks a protocol with generated requests and
  sends, at every state, the calls forbidden there (`before-dependency`,
  `wrong-variant`, `revoked`, `forged`) to the executor. A forbidden call the
  server accepts is a finding; so is an allowed call it refuses, which usually
  means the protocol under-declares (a missing `revoking`). `invariant` checks
  domain state after every call (`invariant-violated`), `faults` injects seeded
  out-of-band events (`revokes` invalidates walk steps), and `interleave`
  (`YieldController`) parks an async step mid-`await` to fire concurrent calls,
  probes or faults for TOCTOU discovery
- **Server protocols**: `serverProtocol()` and `createServerProtocolEngine()`
  (`src/protocol/server.ts`) run persisted, concurrent entity lifecycles keyed
  by `TKey` against a serialized `ServerProtocolStore`. Facts (`defineFact()`)
  are stamped with the `basisId` on which they were established and become
  inactive when `basisId` moves unless renewed via `allowFactRenewal` +
  `renewOnBasisChange`. Transitions execute in three stages
  (`capture -> async
  effect -> fenced apply`), stamping facts with the
  captured basis by default and minting an unforgeable `TransitionProof`
  capability (with structural fact entailment via `verifiedFactSet`) only inside
  the exclusive apply fence
- **Revocation**: `revoking(step, names)` removes steps from `TDone`/`TSeen` and
  their responses from the session. The types follow the returned session;
  `createSession(..., { singleUse: true })` refuses the earlier value at runtime
- **Abandonment**: `protocol({ onAbandon: "close" })` names the step that
  releases what a session holds; it has to be one the session can fill in
  (`AbandonStep`). The values `execute()` returns share one lineage (`#line` in
  `client.ts`); `await using` or `abandon()` on any of them ends the session
  once, running the step on the state of every branch (`leaves`: a value used
  twice forks) that is not terminal, each request once (`releaseEach()`).
  `{ linear: true }` then throws `SessionAbandonedError`.
  `runPlan(..., {
  onAbandon: step })` releases the same way when a plan fails,
  on its state and on each `parallel` arm's
- **Other languages**: `x-protocols` is the only description of a protocol that
  leaves TypeScript, and carries the steps, their dependencies, what they revoke
  and renew. It does not carry `when` or how a dependent step computes its
  request, which are TypeScript functions. `e2e_tests/rust/src/oauth_session.rs`
  is the OAuth protocol as a Rust session written by hand, to find out what a
  generator would write: a step takes the session by value, so each kind of call
  `fuzzProtocol()` sends as forbidden does not compile.
  `e2e_tests/rust/forbidden_calls.ts` builds each such example by itself and
  looks for the error it names
