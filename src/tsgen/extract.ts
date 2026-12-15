/**
 * Route extraction: import route modules and describe their endpoints as
 * plain, serialisable data.
 *
 * This module runs in two places: in the calling process, and in a
 * subprocess started with the user's `deno.json` so that route files resolve
 * their own import map. In the second case it is imported by URL into the
 * user's context, so it must only import by relative path.
 *
 * @module
 */

import type { ZodType } from "zod";
import { importRouteApi } from "../core/module_api.ts";
import { preloadModules } from "../core/runtime.ts";
import type { RouteSource } from "../core/routes.ts";
import { TypeDeclarations, zodToTypeString } from "./zod.ts";
import { checkProgram } from "./check_program.ts";
import { CHECKS, statedByKeywords } from "../contract/checks.ts";
import {
  isOptionalField,
  objectFields,
  unwrapSchema,
} from "../core/zod_internals.ts";

export type { RouteSource };

/** One HTTP method of a route, with its schemas rendered as type text. */
export interface ExtractedMethod {
  /** Request body, input side, as JSON carries it. */
  readonly body?: string | undefined;
  /** Query parameters, input side. */
  readonly query?: string | undefined;
  /** Path parameters, input side. */
  readonly params?: string | undefined;
  /** Request headers, input side. */
  readonly requestHeaders?: string | undefined;
  /** Response body, output side, as JSON carries it. */
  readonly response?: string | undefined;
  /**
   * The response body with its request-dependent places written as
   * `Dependent<...>`. Present only when the response has such places.
   */
  readonly dependentResponse?: string | undefined;
  /** SSE events by name, output side, as JSON carries them. */
  readonly events?: Readonly<Record<string, string>> | undefined;
  /**
   * Bodies of the successes the method declares besides `response`
   * (`responses` with a status of 200 to 203), by status, output side.
   */
  readonly successes?: Readonly<Record<string, string>> | undefined;
  /**
   * The headers each answer declares (`responseHeaders` for the success of
   * `response`, `{ schema, headers }` in `responses`), by status, output
   * side.
   */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /**
   * Bodies of the error responses the method declares (`responses` with a
   * status of 400 or above), by status, output side, as JSON carries them.
   */
  readonly errors?: Readonly<Record<string, string>> | undefined;
  /** Pagination metadata set by the pagination helpers. */
  readonly pagination?: unknown;
  readonly operationId?: string | undefined;
  /**
   * The same parts as JSON Schema, for generators that do not write
   * TypeScript. Present when the extraction was asked for it.
   */
  readonly schemas?: MethodSchemas | undefined;
  /** One-line summary of the operation. */
  readonly summary?: string | undefined;
  /** Description of the operation. */
  readonly description?: string | undefined;
  /** Tags of the operation. */
  readonly tags?: readonly string[] | undefined;
  /** For an event stream: milliseconds of silence before a keep-alive. */
  readonly keepAlive?: number | undefined;
  /** The status of a success, when the endpoint sets one. */
  readonly status?: number | undefined;
  /** Name of the `EndpointPolicy` declared on the endpoint, if any. */
  readonly policy?: string | undefined;
  /** True when defined with `streamEndpoint()`. */
  readonly stream?: true | undefined;
  /** Request media types accepted by a `streamEndpoint()`. */
  readonly accept?: readonly string[] | undefined;
  /** Non-JSON response media type produced by a `streamEndpoint()`. */
  readonly contentType?: string | undefined;
  /** Explicit resource path segments for `format: "client"`. */
  readonly resourcePath?: readonly string[] | undefined;
  /** Explicit resource method name for `format: "client"`. */
  readonly clientMethod?: string | undefined;
}

/** A JSON Schema document (draft 2020-12). */
export type JsonSchema = Readonly<Record<string, unknown>>;

/** A node of a JSON Schema as Zod's `override` hook hands it over. */
type JsonObject = Record<string, unknown>;

/**
 * The schemas of a method as JSON Schema. Request parts describe what a
 * client sends (the input side of the Zod schema); responses, error bodies
 * and events describe what JSON carries (the output side). A part JSON
 * Schema cannot state (the result of a `transform()`, a `Date`) is `{}`,
 * which accepts anything.
 */
export interface MethodSchemas {
  readonly body?: JsonSchema | undefined;
  readonly query?: JsonSchema | undefined;
  readonly params?: JsonSchema | undefined;
  /** Request headers. */
  readonly requestHeaders?: JsonSchema | undefined;
  readonly response?: JsonSchema | undefined;
  /** Declared success bodies besides `response`, by status. */
  readonly successes?: Readonly<Record<string, JsonSchema>> | undefined;
  /** Declared response headers, by status. */
  readonly headers?: Readonly<Record<string, JsonSchema>> | undefined;
  /** Declared error bodies, by status. */
  readonly errors?: Readonly<Record<string, JsonSchema>> | undefined;
  /** SSE events, by name. */
  readonly events?: Readonly<Record<string, JsonSchema>> | undefined;
}

/** Options of `extractRoutes()`. */
export interface ExtractOptions {
  /** Also describe every schema as JSON Schema (`ExtractedMethod.schemas`). */
  readonly jsonSchema?: boolean | undefined;
}

export interface ExtractedRoute {
  readonly filePath: string;
  /** URL path in file-route notation. */
  readonly apiPath: string;
  readonly methods: Readonly<Record<string, ExtractedMethod>>;
}

export interface Extraction {
  /** Routes that define an API, in the order the sources were given. */
  readonly routes: readonly ExtractedRoute[];
  /** Named types referenced by the type texts: `[name, type text]`. */
  readonly declarations: readonly (readonly [string, string])[];
  /** Helper types the `dependentResponse` texts refer to. */
  readonly helpers: readonly string[];
  /**
   * Names in `declarations` that only `dependentResponse` texts refer to.
   * Output that does not use those texts leaves them out.
   */
  readonly dependentOnly: readonly string[];
}

interface MethodDefLike {
  readonly body?: ZodType | undefined;
  readonly query?: ZodType | undefined;
  readonly params?: ZodType | undefined;
  readonly headers?: ZodType | undefined;
  readonly response?: ZodType | undefined;
  readonly events?: Record<string, ZodType> | undefined;
  readonly responses?:
    | Record<
      string,
      ZodType | {
        readonly schema: ZodType;
        readonly name?: string | undefined;
        readonly headers?: ZodType | undefined;
      }
    >
    | undefined;
  readonly responseHeaders?: ZodType | undefined;
  readonly __pagination?: unknown;
  readonly operationId?: string | undefined;
  readonly summary?: string | undefined;
  readonly description?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly keepAlive?: number | undefined;
  readonly status?: number | undefined;
  readonly policy?: { readonly name?: string | undefined } | undefined;
  readonly stream?: true | undefined;
  readonly accept?: readonly string[] | undefined;
  readonly contentType?: string | undefined;
  readonly resourcePath?: readonly string[] | undefined;
  readonly clientMethod?: string | undefined;
}

function requestBodyTypeForAccept(
  accept: readonly string[] | undefined,
  renderedBody: string | undefined,
): string | undefined {
  const branches: string[] = [];
  const pushUnique = (branch: string) => {
    if (!branches.includes(branch)) branches.push(branch);
  };
  if (renderedBody !== undefined) {
    pushUnique(renderedBody);
  }
  for (const media of accept ?? []) {
    const base = media.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!base) continue;
    if (base === "application/json" || base.endsWith("+json")) {
      if (renderedBody === undefined) pushUnique("unknown");
    } else if (base === "multipart/form-data") {
      pushUnique("FormData");
    } else if (base === "application/x-www-form-urlencoded") {
      pushUnique("URLSearchParams");
    } else if (base.startsWith("text/")) {
      pushUnique("string | Blob | ReadableStream<Uint8Array>");
    } else {
      pushUnique(
        "Blob | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>",
      );
    }
  }
  if (branches.length === 0) return undefined;
  if (branches.length === 1) return branches[0];
  return branches.map((b) => `(${b})`).join(" | ");
}

function responseTypeForContentType(
  method: string,
  contentType: string | undefined,
  renderedResponse: string | undefined,
): string | undefined {
  if (method === "HEAD" && renderedResponse === undefined) {
    return undefined;
  }
  const base = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base) return renderedResponse;
  let mediaBranch: string;
  if (base === "application/json" || base.endsWith("+json")) {
    mediaBranch = renderedResponse ?? "unknown";
    return mediaBranch;
  } else if (base.startsWith("text/")) {
    mediaBranch = "string";
  } else {
    mediaBranch = "Uint8Array";
  }
  if (renderedResponse !== undefined) {
    return `(${renderedResponse}) | ${mediaBranch}`;
  }
  return mediaBranch;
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
 * Import each route module and render its schemas.
 *
 * Fails on the first module that cannot be imported or described; the error
 * names the file.
 */
export async function extractRoutes(
  sources: readonly RouteSource[],
  options: ExtractOptions = {},
): Promise<Extraction> {
  const declarations = new TypeDeclarations();
  const dependentOnly: string[] = [];
  const routes: ExtractedRoute[] = [];

  await preloadModules(sources.map((source) => source.url));
  for (const source of sources) {
    const apiDef = await importRouteApi(source) as
      | Record<string, MethodDefLike>
      | undefined;
    if (!apiDef) continue;

    const methods: Record<string, ExtractedMethod> = {};
    for (const [method, def] of Object.entries(apiDef)) {
      if (!def) continue;

      const render = (
        part: string,
        schema: ZodType,
        io: "input" | "output",
        wire?: "json",
      ): string => {
        try {
          return zodToTypeString(schema, { io, wire, declarations });
        } catch (cause) {
          throw new Error(
            `${method} ${source.filePath}, ${part}: ${message(cause)}`,
            { cause },
          );
        }
      };

      // A second rendering of the response that keeps the dependency on
      // the request. It differs from the first only when the response has
      // dependent places, which is when it names a helper type.
      let dependentResponse: string | undefined;
      if (def.response) {
        const scratch = new TypeDeclarations();
        try {
          zodToTypeString(def.response, {
            io: "output",
            wire: "json",
            declarations: scratch,
            dependent: "families",
          });
        } catch {
          // Reported by the plain rendering below.
        }
        if (scratch.helpers.size > 0) {
          const known = new Set(declarations.entries().map(([name]) => name));
          try {
            dependentResponse = zodToTypeString(def.response, {
              io: "output",
              wire: "json",
              declarations,
              dependent: "families",
            });
            for (const [name] of declarations.entries()) {
              if (!known.has(name)) dependentOnly.push(name);
            }
          } catch (cause) {
            throw new Error(
              `${method} ${source.filePath}, response: ${message(cause)}`,
              { cause },
            );
          }
        }
      }

      // A query schema without fields (the URL pagination style has one)
      // describes no parameter: it is left out, not written as `{}`.
      const withFields = (query: string | undefined) =>
        query === undefined || query === "{}" ? {} : { query };

      // Declared error responses: status 400 and above. Declared
      // successes: 200 to 203, the ones a handler answers with `ok()`
      // besides the success of `response`.
      const declaredOf = (wanted: (status: number) => boolean) =>
        Object.entries(def.responses ?? {})
          .filter(([status]) => wanted(Number(status)))
          .sort(([a], [b]) => Number(a) - Number(b));
      const isError = (status: number) => status >= 400;
      const isSuccess = (status: number) => status >= 200 && status <= 203;
      const rendered = (wanted: (status: number) => boolean) =>
        Object.fromEntries(
          declaredOf(wanted).map(([status, value]) => [
            status,
            render(
              `response ${status}`,
              "schema" in value ? value.schema : value,
              "output",
              "json",
            ),
          ]),
        );
      const errors = rendered(isError);
      const successes = rendered(isSuccess);

      // The headers of each answer that declares some, by status: the
      // success of `response` has `responseHeaders`.
      const hasSuccessBody = Boolean(def.response) ||
        (Boolean(def.contentType) && method !== "HEAD");
      const ownStatus = def.status ??
        (method === "HEAD" || hasSuccessBody ? 200 : 204);
      const headerSchemas: [string, ZodType][] = [
        ...(def.responseHeaders && !def.events
          ? [[String(ownStatus), def.responseHeaders] as [string, ZodType]]
          : []),
        ...Object.entries(def.responses ?? {}).flatMap(([status, value]) =>
          "schema" in value && value.headers
            ? [[status, value.headers] as [string, ZodType]]
            : []
        ),
      ].sort(([a], [b]) => Number(a) - Number(b))
        // The object the headers are once parsed, inside any wrapper or
        // pipe: the headers as they are sent.
        .map(([status, schema]) =>
          [status, unwrapSchema(schema, "output") as ZodType] as [
            string,
            ZodType,
          ]
        );
      // As a client reads them: text, whatever the schema makes of it on
      // the server.
      const headers = Object.fromEntries(
        headerSchemas.map(([status, schema]) => [
          status,
          `{ ${
            (objectFields(schema) ?? []).map(([name, field]) => {
              const key = /^[A-Za-z_$][\w$]*$/.test(name)
                ? name
                : JSON.stringify(name);
              return isOptionalField(field, "output")
                ? `${key}?: string | undefined;`
                : `${key}: string;`;
            }).join(" ")
          } }`,
        ]),
      );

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
      const described = (wanted: (status: number) => boolean) =>
        Object.fromEntries(
          declaredOf(wanted).map(([status, value]) => [
            status,
            describe(
              `response ${status}`,
              "schema" in value ? value.schema : value,
              "output",
            ),
          ]),
        );
      const declaredErrors = declaredOf(isError).length > 0;
      const declaredSuccesses = declaredOf(isSuccess).length > 0;
      const schemas: MethodSchemas | undefined = options.jsonSchema
        ? {
          ...(def.body && { body: describe("body", def.body, "input") }),
          ...(def.query && { query: describe("query", def.query, "input") }),
          ...(def.params &&
            { params: describe("params", def.params, "input") }),
          ...(def.headers && {
            requestHeaders: describe("headers", def.headers, "input"),
          }),
          ...(def.response &&
            { response: describe("response", def.response, "output") }),
          ...(declaredSuccesses && { successes: described(isSuccess) }),
          ...(headerSchemas.length > 0 && {
            headers: Object.fromEntries(
              headerSchemas.map(([status, schema]) => [
                status,
                describe(`headers of ${status}`, schema, "output"),
              ]),
            ),
          }),
          ...(declaredErrors && { errors: described(isError) }),
          ...(def.events && {
            events: Object.fromEntries(
              Object.entries(def.events).map(([name, schema]) => [
                name,
                describe(`event "${name}"`, schema, "output"),
              ]),
            ),
          }),
        }
        : undefined;

      const renderedBody = def.body
        ? render("body", def.body, "input", "json")
        : undefined;
      const bodyType = requestBodyTypeForAccept(def.accept, renderedBody);
      const renderedResponse = def.response
        ? render("response", def.response, "output", "json")
        : undefined;
      const responseType = responseTypeForContentType(
        method,
        def.contentType,
        renderedResponse,
      );

      methods[method] = {
        ...(bodyType !== undefined && { body: bodyType }),
        ...withFields(def.query && render("query", def.query, "input")),
        ...(def.params && { params: render("params", def.params, "input") }),
        ...(def.headers && {
          requestHeaders: render("headers", def.headers, "input"),
        }),
        ...(responseType !== undefined && { response: responseType }),
        ...(dependentResponse !== undefined &&
          def.contentType === undefined && { dependentResponse }),
        ...(def.events && {
          events: Object.fromEntries(
            Object.entries(def.events).map(([name, schema]) => [
              name,
              render(`event "${name}"`, schema, "output", "json"),
            ]),
          ),
        }),
        ...(Object.keys(successes).length > 0 && { successes }),
        ...(headerSchemas.length > 0 && { headers }),
        ...(Object.keys(errors).length > 0 && { errors }),
        ...(def.__pagination !== undefined && {
          pagination: def.__pagination,
        }),
        ...(def.operationId && { operationId: def.operationId }),
        ...(schemas && { schemas }),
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
        ...(def.resourcePath && { resourcePath: def.resourcePath }),
        ...(def.clientMethod && { clientMethod: def.clientMethod }),
      };
    }

    routes.push({
      filePath: source.filePath,
      apiPath: source.apiPath,
      methods,
    });
  }

  return {
    routes,
    declarations: declarations.entries(),
    helpers: [...declarations.helpers].sort(),
    dependentOnly,
  };
}
