/**
 * Language-neutral schema and route extraction for contracts and non-TS targets.
 *
 * Extracts Zod 4.2+ schemas into draft-2020-12 JSON Schema annotated with
 * ordered `x-checks` programs (`./check_program.ts`), and loads route files
 * directly or in a Deno subprocess using the user's `deno.json` import map.
 *
 * Imported by URL into the extraction subprocess, so it imports by relative
 * path only and never depends on `tsgen/`, `python/`, or `rust/`.
 *
 * @module
 */

import type { ZodType } from "zod";
import { importRouteApi } from "../core/module_api.ts";
import { isDeno, preloadModules } from "../core/runtime.ts";
import {
  extractDeclaredMethodResponses,
  HTTP_METHODS,
  type MethodDefLike,
  type RouteSource,
  routeSources,
  runSubprocessExtraction,
} from "../core/routes.ts";
import type { AnyPaginationMeta } from "../pagination/types.ts";
import { checkProgram } from "./check_program.ts";
import { CHECKS, statedByKeywords } from "./checks.ts";
import type { JsonSchema, MethodSchemas, RouteOptions } from "./model.ts";

export type { JsonSchema, MethodSchemas, RouteOptions, RouteSource };

/** A node of a JSON Schema as Zod's `override` hook hands it over. */
type JsonObject = Record<string, unknown>;

/** One HTTP method extracted as language-neutral JSON Schemas + metadata. */
export interface ContractExtractedMethod {
  readonly schemas: MethodSchemas;
  readonly pagination?: unknown;
  readonly operationId?: string | undefined;
  readonly summary?: string | undefined;
  readonly description?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly keepAlive?: number | undefined;
  readonly status?: number | undefined;
  readonly policy?: string | undefined;
  readonly stream?: true | undefined;
  readonly accept?: readonly string[] | undefined;
  readonly contentType?: string | undefined;
}

/** One route file extracted as language-neutral methods. */
export interface ContractExtractedRoute {
  readonly filePath: string;
  readonly apiPath: string;
  readonly methods: Readonly<Record<string, ContractExtractedMethod>>;
}

/** One resolved HTTP endpoint with sibling methods and JSON Schemas. */
export interface ContractEndpoint {
  readonly path: string;
  readonly method: string;
  readonly siblings: readonly string[];
  readonly filePath: string;
  readonly schemas: MethodSchemas;
  readonly pagination?: AnyPaginationMeta | undefined;
  readonly operationId?: string | undefined;
  readonly summary?: string | undefined;
  readonly description?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly keepAlive?: number | undefined;
  readonly status?: number | undefined;
  readonly policy?: string | undefined;
  readonly stream?: true | undefined;
  readonly accept?: readonly string[] | undefined;
  readonly contentType?: string | undefined;
}

/**
 * The JSON Schema of a Zod schema, through the interface every Zod 4.2+
 * schema carries (Standard Schema). No import of `zod` is needed, which
 * this module, loaded by URL into the user's context, could not rely on.
 *
 * Each node of a schema whose checks its keywords do not state carries
 * them as rows under `x-checks`, in the order Zod runs them and with the
 * words of their issues (`checkProgram()`): what JSON Schema's keywords
 * lose (`statedByKeywords()`).
 */
export function jsonSchemaOf(
  schema: ZodType,
  io: "input" | "output",
): JsonSchema {
  const standard = (schema as unknown as {
    "~standard"?: {
      jsonSchema?:
        | Record<
          "input" | "output",
          (options: Record<string, unknown>) => JsonSchema
        >
        | undefined;
    } | undefined;
  })["~standard"]?.jsonSchema;
  if (!standard) {
    throw new Error(
      "the schema has no JSON Schema interface; it needs Zod 4.2 or later",
    );
  }
  return standard[io]({
    target: "draft-2020-12",
    libraryOptions: {
      // What JSON Schema cannot state becomes `{}` instead of an error.
      unrepresentable: "any",
      override: (context: { zodSchema: unknown; jsonSchema: JsonObject }) => {
        const program = checkProgram(context.zodSchema);
        // Zod calls this once a node has its keywords.
        if (
          program !== undefined &&
          !statedByKeywords(context.jsonSchema, program)
        ) {
          context.jsonSchema[CHECKS] = program;
        }
      },
    },
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Import each route module and describe its endpoints as language-neutral
 * JSON Schemas + metadata.
 */
export async function extractContractRoutes(
  sources: readonly RouteSource[],
): Promise<readonly ContractExtractedRoute[]> {
  const routes: ContractExtractedRoute[] = [];

  await preloadModules(sources.map((source) => source.url));
  for (const source of sources) {
    const apiDef = await importRouteApi(source) as
      | Record<string, MethodDefLike>
      | undefined;
    if (!apiDef) continue;

    const methods: Record<string, ContractExtractedMethod> = {};
    for (const [method, def] of Object.entries(apiDef)) {
      if (!def) continue;

      const declared = extractDeclaredMethodResponses(method, def);

      const describe = (
        part: string,
        schema: ZodType,
        io: "input" | "output",
      ): JsonSchema => {
        try {
          return jsonSchemaOf(schema, io);
        } catch (cause) {
          throw new Error(
            `${method} ${source.filePath}, ${part}: ${message(cause)}`,
            { cause },
          );
        }
      };

      const schemas: MethodSchemas = {
        ...(def.body && { body: describe("body", def.body, "input") }),
        ...(def.query && { query: describe("query", def.query, "input") }),
        ...(def.params && { params: describe("params", def.params, "input") }),
        ...(def.headers && {
          requestHeaders: describe("headers", def.headers, "input"),
        }),
        ...(def.response &&
          { response: describe("response", def.response, "output") }),
        ...(declared.successes.length > 0 && {
          successes: Object.fromEntries(
            declared.successes.map(([status, schema]) => [
              status,
              describe(`response ${status}`, schema, "output"),
            ]),
          ),
        }),
        ...(declared.headers.length > 0 && {
          headers: Object.fromEntries(
            declared.headers.map(([status, schema]) => [
              status,
              describe(`headers of ${status}`, schema, "output"),
            ]),
          ),
        }),
        ...(declared.errors.length > 0 && {
          errors: Object.fromEntries(
            declared.errors.map(([status, schema]) => [
              status,
              describe(`response ${status}`, schema, "output"),
            ]),
          ),
        }),
        ...(def.events && {
          events: Object.fromEntries(
            Object.entries(def.events).map(([name, schema]) => [
              name,
              describe(`event "${name}"`, schema, "output"),
            ]),
          ),
        }),
      };

      methods[method] = {
        schemas,
        ...(def.__pagination !== undefined && {
          pagination: def.__pagination,
        }),
        ...(def.operationId && { operationId: def.operationId }),
        ...(def.summary && { summary: def.summary }),
        ...(def.description && { description: def.description }),
        ...(def.tags && { tags: def.tags }),
        ...(def.events && def.keepAlive !== undefined &&
          { keepAlive: def.keepAlive }),
        ...(!def.events && def.status !== undefined &&
          { status: def.status }),
        ...(def.policy?.name && { policy: def.policy.name }),
        ...(def.stream && { stream: true as const }),
        ...(def.accept && { accept: def.accept }),
        ...(def.contentType && { contentType: def.contentType }),
      };
    }

    routes.push({
      filePath: source.filePath,
      apiPath: source.apiPath,
      methods,
    });
  }

  return routes;
}

/**
 * Import route files and build language-neutral contract endpoints.
 */
export async function loadContractEndpoints(
  options: RouteOptions,
): Promise<ContractEndpoint[]> {
  const { routesDirs = ["routes/api"], config } = options;
  const inSubprocess = config !== undefined && isDeno();
  const sources = await routeSources(routesDirs, !inSubprocess);
  const extracted = inSubprocess
    ? await runSubprocessExtraction<readonly ContractExtractedRoute[]>(
      new URL("./schema.ts", import.meta.url).href,
      "extractContractRoutes",
      config,
      [sources],
    )
    : await extractContractRoutes(sources);

  const methodsOfPath = new Map<string, string[]>();
  for (const { apiPath, methods } of extracted) {
    const defined = HTTP_METHODS.filter((m) => methods[m]);
    methodsOfPath.set(apiPath, [
      ...methodsOfPath.get(apiPath) ?? [],
      ...defined,
    ]);
  }

  const endpoints: ContractEndpoint[] = [];
  for (const { filePath, apiPath, methods } of extracted) {
    const defined = HTTP_METHODS.filter((m) => methods[m]);
    for (const method of defined) {
      const def = methods[method];
      if (!def) continue;
      endpoints.push({
        path: apiPath,
        method,
        siblings: methodsOfPath.get(apiPath)!,
        filePath,
        schemas: def.schemas,
        pagination: def.pagination as AnyPaginationMeta | undefined,
        operationId: def.operationId,
        summary: def.summary,
        description: def.description,
        tags: def.tags,
        keepAlive: def.keepAlive,
        status: def.status,
        policy: def.policy,
        stream: def.stream,
        accept: def.accept,
        contentType: def.contentType,
      });
    }
  }
  return endpoints;
}
