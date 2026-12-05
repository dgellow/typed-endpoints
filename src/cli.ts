#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-net --allow-env

import { readFile, stat, writeFile } from "node:fs/promises";
import process from "node:process";
import { parseArgs } from "node:util";
import { ROUTE_CONVENTIONS, type RouteConvention } from "./core/routes.ts";
import { generateContract } from "./contract/index.ts";
import type { UnportableChecks } from "./contract/checks.ts";
import { generateOpenApiSpec } from "./core/openapi.ts";
import { generateFastApi, generatePythonClient } from "./python/index.ts";
import { generateAxum, generateRustClient } from "./rust/index.ts";
import { generateTypes } from "./tsgen/mod.ts";
import { generateProtocolTypesFromModule } from "./protocol/typegen.ts";

/** The values of `--format`. */
const FORMATS = [
  "types",
  "client",
  "routes",
  "protocol",
  "contract",
  "openapi",
  "fastapi",
  "python-client",
  "axum",
  "rust-client",
] as const;

const help = `
typed-endpoints - Generate types and code from API route Zod schemas

Usage:
  typed-endpoints [options]

Options:
  -r, --routes <dir>    Routes directory, repeatable (default: routes/api)
  -o, --output <file>   Output file path (required)
  -c, --config <file>   Path to deno.json (auto-detected if not provided)
  -f, --format <fmt>    Output format: types, client, routes, protocol, contract,
                        openapi, fastapi, python-client, axum or rust-client
                        (default: types)
  --openapi <version>   OpenAPI version of --format openapi: 3.1.0 or 3.2.0
                        (default: 3.1.0)
  --check               Write nothing; exit 1 if the output file is not what
                        would be written (for CI: a generated file is current)
  --convention <name>   Route file layout: fresh, next, sveltekit, astro, or nitro
                        (default: fresh; also the layout for Bun, Hono and fetch)
  -p, --protocol <file> Protocol module: the one of --format protocol, or, with
                        --format openapi, one whose protocol the spec lists in
                        x-protocols (repeatable)
  --client-import <mod> Module the client format imports its helper types from
                        (default: @dgellow/typed-endpoints/client)
  --unportable-checks <what>
                        With --format fastapi or axum: refuse (the default)
                        or ignore a check the server cannot run (refine(),
                        z.url(), trim()); ignored, it accepts what the check
                        would refuse
  -h, --help            Show this help message

Formats:
  types    - Flat type exports (UsersGetResponse, etc.)
  client   - Resource-based Api interface for createClient()
  routes   - Runtime route metadata for createHttpExecutor()
  protocol - Branded types from a protocol module
  contract - The routes as JSON: each operation with a JSON Schema per part
  openapi  - The OpenAPI spec of the routes marked public
  fastapi  - A Python module: Pydantic models, a Handlers protocol and a
             FastAPI router
  python-client - A Python module: Pydantic models and an httpx client
  axum     - A Rust module: serde types, a Handlers trait and an axum router
  rust-client - A Rust module: serde types and a reqwest client

Examples:
  typed-endpoints -r routes/api -o src/api-types.ts
  typed-endpoints -r routes/api -o src/api-client.ts --format client
  typed-endpoints -r routes/api -o src/api-routes.ts --format routes
  typed-endpoints -r routes/api -o static/openapi.json --format openapi
  typed-endpoints -r routes/api -o static/openapi.json --format openapi -p src/checkout.ts
  typed-endpoints -r routes/api -o src/api-client.ts --format client --check
  typed-endpoints -r app/api -o src/api-client.ts --format client --convention next
  typed-endpoints --format protocol --protocol ./my-protocol.ts -o src/protocol-types.ts
  typed-endpoints -r routes/api -o server/api_generated.py --format fastapi
  typed-endpoints -r routes/api -o client/api_client.py --format python-client
  typed-endpoints -r routes/api -o server/src/api_generated.rs --format axum
  typed-endpoints -r routes/api -o client/src/api_client.rs --format rust-client
`;

/**
 * Try to find deno.json or deno.jsonc in the current directory.
 */
async function findDenoConfig(): Promise<string | undefined> {
  for (const name of ["deno.json", "deno.jsonc"]) {
    try {
      await stat(name);
      return name;
    } catch {
      // File doesn't exist, try next
    }
  }
  return undefined;
}

/** Print the problem and the usage, then exit with a failure. */
function fail(message: string): never {
  console.error(`Error: ${message}\n`);
  console.log(help);
  process.exit(1);
}

async function main() {
  // Strict parsing: a misspelled option or a stray argument would otherwise
  // be dropped and the defaults used.
  let args;
  try {
    args = parseArgs({
      args: process.argv.slice(2),
      options: {
        routes: { type: "string", short: "r", multiple: true },
        output: { type: "string", short: "o" },
        config: { type: "string", short: "c" },
        format: { type: "string", short: "f" },
        protocol: { type: "string", short: "p", multiple: true },
        "client-import": { type: "string" },
        convention: { type: "string" },
        openapi: { type: "string" },
        check: { type: "boolean" },
        "unportable-checks": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  if (args.help) {
    console.log(help);
    process.exit(0);
  }

  if (!args.output) {
    fail("--output is required");
  }

  // Auto-detect deno.json if not provided
  const config = args.config ?? (await findDenoConfig());

  // Validate format
  const format = args.format as
    | "types"
    | "client"
    | "routes"
    | "protocol"
    | "contract"
    | "openapi"
    | "fastapi"
    | "python-client"
    | "axum"
    | "rust-client"
    | undefined;
  if (format && !FORMATS.includes(format)) {
    fail(`Invalid format "${format}". Must be: ${FORMATS.join(", ")}`);
  }

  const convention = args.convention as RouteConvention | undefined;
  if (convention && !ROUTE_CONVENTIONS.includes(convention)) {
    fail(
      `Invalid convention "${convention}". Must be: ${
        ROUTE_CONVENTIONS.join(", ")
      }`,
    );
  }

  const openapi = args.openapi;
  if (openapi !== undefined) {
    if (format !== "openapi") fail("--openapi needs --format openapi");
    if (openapi !== "3.1.0" && openapi !== "3.2.0") {
      fail(`Invalid OpenAPI version "${openapi}". Must be: 3.1.0, 3.2.0`);
    }
  }
  const protocols = args.protocol ?? [];
  if (format === "protocol" && protocols.length !== 1) {
    fail(
      protocols.length === 0
        ? "--protocol is required when using --format protocol"
        : "--format protocol takes one --protocol",
    );
  }
  if (protocols.length > 0 && format !== "protocol" && format !== "openapi") {
    fail("--protocol needs --format protocol or --format openapi");
  }

  const unportable = args["unportable-checks"];
  if (unportable !== undefined) {
    if (format !== "fastapi" && format !== "axum") {
      fail("--unportable-checks needs --format fastapi or --format axum");
    }
    if (unportable !== "refuse" && unportable !== "ignore") {
      fail(
        `Invalid --unportable-checks "${unportable}". Must be: refuse, ignore`,
      );
    }
  }

  const output = args.output;
  let text: string;
  try {
    text = await generate(format ?? "types", {
      routesDirs: (args.routes ?? []).length > 0 ? args.routes! : [
        "routes/api",
      ],
      config,
      convention,
      protocols,
      clientImport: args["client-import"],
      openapi: openapi as "3.1.0" | "3.2.0" | undefined,
      unportableChecks: unportable as UnportableChecks | undefined,
    });
  } catch (error) {
    console.error(
      `Error generating ${format ?? "types"}:`,
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  }

  if (args.check) {
    // What is on disk against what would be written; nothing is written.
    let current: string | undefined;
    try {
      current = await readFile(output, "utf8");
    } catch {
      current = undefined;
    }
    if (current === text) {
      console.log(`${output} is current`);
      return;
    }
    console.error(
      current === undefined
        ? `${output} does not exist; run the same command without --check`
        : `${output} is not what the generator writes; run the same command without --check`,
    );
    process.exit(1);
  }

  await writeFile(output, text);
  console.log(`Generated ${format ?? "types"} written to ${output}`);
}

/** What a format generates, as the text of its output file. */
async function generate(
  format: (typeof FORMATS)[number],
  options: {
    readonly routesDirs: readonly string[];
    readonly config: string | undefined;
    readonly convention: RouteConvention | undefined;
    readonly protocols: readonly string[];
    readonly clientImport: string | undefined;
    readonly openapi: "3.1.0" | "3.2.0" | undefined;
    readonly unportableChecks: UnportableChecks | undefined;
  },
): Promise<string> {
  const { routesDirs, config, convention } = options;
  const routes = { routesDirs: [...routesDirs], config, convention };
  switch (format) {
    case "protocol":
      return await generateProtocolTypesFromModule(
        options.protocols[0]!,
        config,
      );
    case "contract":
      // The routes as data, for generators in other languages.
      return JSON.stringify(await generateContract(routes), null, 2) + "\n";
    case "openapi":
      // As the Vite plugin writes it.
      return JSON.stringify(
        await generateOpenApiSpec({
          routesDirs,
          config,
          convention,
          openapi: options.openapi,
          protocols: options.protocols,
          strict: true,
        }),
        null,
        2,
      ) + "\n";
    case "fastapi":
      // A Python module: Pydantic models and a FastAPI router.
      return await generateFastApi({
        ...routes,
        unportableChecks: options.unportableChecks,
      });
    case "python-client":
      // A Python module: Pydantic models and an httpx client.
      return await generatePythonClient(routes);
    case "axum":
      // A Rust module: serde types and an axum router.
      return await generateAxum({
        ...routes,
        unportableChecks: options.unportableChecks,
      });
    case "rust-client":
      // A Rust module: serde types and a reqwest client.
      return await generateRustClient(routes);
    default:
      return await generateTypes({
        ...routes,
        format,
        clientImport: options.clientImport,
      });
  }
}

if (import.meta.main) {
  await main();
}
