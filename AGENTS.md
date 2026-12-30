# AGENTS.md

## Engineering Guidelines

Follow the canonical engineering principles at:

- https://rathaus.neko-eel.ts.net/settings/principles

## Commands

Always use the repository scripts under `./scripts/`, never bare `deno` or
system `python` (the scripts enforce pinned tool versions and required
permissions):

- `./scripts/lint` — `deno fmt --check`, `deno lint`, `deno check`, and
  `README.md` doc-block type-check
- `./scripts/format` — auto-format with `deno fmt`
- `./scripts/test` — full Deno unit and e2e test suite (`--update` refreshes
  snapshots)
- `./scripts/test-python` — `uv`, `ruff` (all rules), strict `pyright`,
  adversarial corpus, and FastAPI conformance/client tests
- `./scripts/test-rust` — pinned `cargo`/`rustfmt` (2021 & 2024 editions),
  `clippy::pedantic`, adversarial corpus, and axum conformance/client tests
- `./scripts/test-formal` — pinned Lean 4 + Veil 2.0 proofs,
  `te-oracle --self-test`,
  `gen-kernel {basis,duplex,compiler-regression} --check`, HTTP &
  `DuplexContract` oracle tests (`e2e_tests/formal/against_oracle.ts`), and
  1,000-seed `BasisKernel` & `DuplexKernel` DRT/DST
  (`e2e_tests/formal/{basis,duplex}_dst.ts`)
- Benchmarks (timing only, assert nothing): `./scripts/bench-codegen`,
  `./scripts/bench-response`, `./scripts/bench-types`

## Tool Pinning

Every check runs against pinned versions; a result from an unpinned tool version
is not a result.

| Tool                 | Pinned in                                                               | Enforced by                       |
| -------------------- | ----------------------------------------------------------------------- | --------------------------------- |
| Deno & deps          | `.tool-versions`, `deno.lock`                                           | `scripts/pinned`, `deno --frozen` |
| uv, Python, ruff     | `e2e_tests/python/{pyproject.toml,.python-version,uv.lock}`             | `uv run --frozen`                 |
| Rust, clippy, crates | `e2e_tests/rust/{rust-toolchain.toml,Cargo.lock}`                       | `rustup`, `scripts/test-rust`     |
| Lean 4 & Veil        | `formal/{lean-toolchain,lake-manifest.json}`                            | `elan`, `scripts/test-formal`     |
| TypeScript (bench)   | `scripts/bench-types`                                                   | script-installed exact versions   |
| CI actions & runner  | Commit SHAs (tag in comment) and `ubuntu-24.04` in `.github/workflows/` | GitHub Actions                    |

- Raising any pinned version is its own change: bump the pin, run the suite, fix
  what the new version catches.
- A new tool gets a pin entry here before it gets a check.

## Repository Invariants

- **Zod internals boundary:** Only `src/core/zod_internals.ts` may read
  `schema._zod`.
- **JSR & browser portability (`src/portability_test.ts`):** Only
  `src/core/runtime.ts` may call `Deno.*`. Published `src/` files must use
  relative imports and `node:` modules — no `@/` alias, no `@std/`, no
  `node:child_process`, and no `fs.access`.
- **Strict TypeScript (`deno.json`, `src/exact_optional_test.ts`):**
  `exactOptionalPropertyTypes`, `noImplicitReturns`, and
  `noUncheckedIndexedAccess` are enabled. Interfaces use `readonly` properties;
  every optional property in published `src/` must explicitly allow `undefined`
  (`readonly a?: T | undefined`).
- **Module boundaries (`src/architecture_test.ts`):** Enforced via
  `deno info --json` (Deno's SWC module graph) with directory-level subsystem
  rules (no per-file manifest): zero imports in verified Lean kernels
  (`src/protocol/*/kernel_generated.ts`), inward-only subsystem DAG
  (`pagination` ← `core` ← `protocol` ← `contract` ← `{python, rust}`, `tsgen` ←
  `{core, pagination, protocol}`, `client` ← `core`, disjoint target generators
  and protocol engines), zero transitive `node:*` / `core/runtime.ts` imports in
  browser-portable entrypoints, isolation of build/client subsystems from server
  engines, and zero file-level cycles.
- **Generated files:** Never hand-edit `*.generated.ts`,
  `src/protocol/**/*_generated.ts`, `e2e_tests/python/*_generated.py`, or
  `e2e_tests/rust/src/*_generated.rs`; regenerate and verify with the matching
  `./scripts/test-*` script (`te-oracle gen-kernel` for Lean kernels).
- **Cross-language verification:** Claims about generated Python, Rust, or
  formal/oracle behavior require running `./scripts/test-python`,
  `./scripts/test-rust`, or `./scripts/test-formal`. In
  `e2e_tests/conformance/suite.ts` and `e2e_tests/corpus/cases.ts`, known
  differences/failures are asserted, never skipped.
- **Type-level assertions:** Test compile-time guarantees with
  `@ts-expect-error` (unused directives fail `deno check`).
- **Commits:** Do not add `Co-Authored-By` trailers or AI attribution lines.

## Where Subsystem Details Live

Read the module headers on demand rather than duplicating them here:

- `src/contract/checks.ts`, `src/contract/types.ts`, `src/contract/duplex.ts` —
  portable check programs (`x-checks`), shared `TypeGraph`, and `DuplexContract`
- `src/python/{fastapi,fastapi_runtime,format}.ts` — FastAPI request checker and
  `ruff`-exact formatting
- `src/rust/{models,axum,runtime,client_runtime}.ts` — `TypeGraph`-to-Rust
  mapping, `String.raw` rustfmt-exact templates, and static contract validator
- `src/protocol/{plan,server,duplex}.ts` (with internal submodules under
  `src/protocol/server/` and `src/protocol/duplex/`) — container-morphism plans
  (never name a plan member `then`), epoch-fenced server state machines, and
  duplex WebSocket protocols backed by verified Lean kernels
- `src/core/{policy,laws,dependent,selection}.ts` — staged auth/capabilities,
  resource lens laws, and request-dependent responses
- `formal/README.md` — Lean 4 + Veil 2.0 cores, axiom hygiene audit,
  `te-oracle`, and primary literature references
