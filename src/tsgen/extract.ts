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
import {
  extractDeclaredMethodResponses,
  type MethodDefLike,
} from "../core/route_paths.ts";
import { preloadModules } from "../core/runtime.ts";
import type { RouteSource } from "../core/routes.ts";
import {
  type TsObjectProp,
  type TsTypeGraph,
  TsTypeGraphBuilder,
  type TypeId,
} from "./ir.ts";
import { isOptionalField, objectFields } from "../core/zod_internals.ts";

export type { RouteSource };

/** One HTTP method of a route, with its schemas lowered into `Extraction.graph`. */
export interface ExtractedMethod {
  /** Request body, input side, as JSON carries it (plus `accept` media types). */
  readonly body?: TypeId | undefined;
  /** Query parameters, input side. */
  readonly query?: TypeId | undefined;
  /** Path parameters, input side. */
  readonly params?: TypeId | undefined;
  /** Request headers, input side. */
  readonly requestHeaders?: TypeId | undefined;
  /** Response body, output side, as JSON carries it. */
  readonly response?: TypeId | undefined;
  /**
   * The response body with its request-dependent places written as
   * `Dependent<...>`. Present only when the response has such places.
   */
  readonly dependentResponse?: TypeId | undefined;
  /** SSE events by name, output side, as JSON carries them. */
  readonly events?: Readonly<Record<string, TypeId>> | undefined;
  /**
   * Bodies of the successes the method declares besides `response`
   * (`responses` with a status of 200 to 203), by status, output side.
   */
  readonly successes?: Readonly<Record<string, TypeId>> | undefined;
  /**
   * The headers each answer declares (`responseHeaders` for the success of
   * `response`, `{ schema, headers }` in `responses`), by status, output
   * side.
   */
  readonly headers?: Readonly<Record<string, TypeId>> | undefined;
  /**
   * Bodies of the error responses the method declares (`responses` with a
   * status of 400 or above), by status, output side, as JSON carries them.
   */
  readonly errors?: Readonly<Record<string, TypeId>> | undefined;
  /** Pagination metadata set by the pagination helpers. */
  readonly pagination?: unknown;
  readonly operationId?: string | undefined;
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

/** Options of `extractRoutes()`. */
export interface ExtractOptions {
  /** Lower schemas into `Extraction.graph` for TypeScript generation. Default: `true`. */
  readonly tsTypes?: boolean | undefined;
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
  /** Shared arena of lowered TypeScript type nodes (absent when `tsTypes: false`). */
  readonly graph?: TsTypeGraph | undefined;
}

function requestBodyTypeForAccept(
  builder: TsTypeGraphBuilder,
  accept: readonly string[] | undefined,
  loweredBody: TypeId | undefined,
): TypeId | undefined {
  const branches: TypeId[] = [];
  const pushUnique = (id: TypeId): void => {
    if (!branches.includes(id)) branches.push(id);
  };
  if (loweredBody !== undefined) {
    pushUnique(loweredBody);
  }
  for (const media of accept ?? []) {
    const base = media.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!base) continue;
    if (base === "application/json" || base.endsWith("+json")) {
      if (loweredBody === undefined) pushUnique(builder.primitive("unknown"));
    } else if (base === "multipart/form-data") {
      pushUnique(builder.primitive("FormData"));
    } else if (base === "application/x-www-form-urlencoded") {
      pushUnique(builder.primitive("URLSearchParams"));
    } else if (base.startsWith("text/")) {
      pushUnique(builder.primitive("string"));
      pushUnique(builder.primitive("Blob"));
      pushUnique(builder.primitive("ReadableStream<Uint8Array>"));
    } else {
      pushUnique(builder.primitive("Blob"));
      pushUnique(builder.primitive("ArrayBuffer"));
      pushUnique(builder.primitive("ArrayBufferView"));
      pushUnique(builder.primitive("ReadableStream<Uint8Array>"));
    }
  }
  if (branches.length === 0) return undefined;
  if (branches.length === 1) return branches[0];
  return builder.union(branches);
}

function responseTypeForContentType(
  builder: TsTypeGraphBuilder,
  method: string,
  contentType: string | undefined,
  loweredResponse: TypeId | undefined,
): TypeId | undefined {
  if (method === "HEAD" && loweredResponse === undefined) {
    return undefined;
  }
  const base = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base) return loweredResponse;
  let mediaBranch: TypeId;
  if (base === "application/json" || base.endsWith("+json")) {
    return loweredResponse ?? builder.primitive("unknown");
  } else if (base.startsWith("text/")) {
    mediaBranch = builder.primitive("string");
  } else {
    mediaBranch = builder.primitive("Uint8Array");
  }
  if (loweredResponse !== undefined) {
    return builder.union([loweredResponse, mediaBranch]);
  }
  return mediaBranch;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Import each route module and describe its endpoints.
 *
 * Fails on the first module that cannot be imported or described; the error
 * names the file.
 */
export async function extractRoutes(
  sources: readonly RouteSource[],
  options: ExtractOptions = {},
): Promise<Extraction> {
  const emitTs = options.tsTypes ?? true;
  const builder = emitTs ? new TsTypeGraphBuilder() : undefined;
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

      const lower = (
        part: string,
        schema: ZodType,
        io: "input" | "output",
        wire?: "json",
        dependent?: "fallback" | "families",
      ): TypeId => {
        try {
          return builder!.lower(schema, { io, wire, dependent });
        } catch (cause) {
          throw new Error(
            `${method} ${source.filePath}, ${part}: ${message(cause)}`,
            { cause },
          );
        }
      };

      const declared = extractDeclaredMethodResponses(method, def);

      let tsParts: {
        readonly body?: TypeId | undefined;
        readonly query?: TypeId | undefined;
        readonly params?: TypeId | undefined;
        readonly requestHeaders?: TypeId | undefined;
        readonly response?: TypeId | undefined;
        readonly dependentResponse?: TypeId | undefined;
        readonly events?: Readonly<Record<string, TypeId>> | undefined;
        readonly successes?: Readonly<Record<string, TypeId>> | undefined;
        readonly headers?: Readonly<Record<string, TypeId>> | undefined;
        readonly errors?: Readonly<Record<string, TypeId>> | undefined;
      } = {};

      if (builder) {
        // Lower response in families mode first; only lower a second plain
        // fallback when the response actually contains a `Dependent` node.
        let loweredResponse: TypeId | undefined;
        let dependentResponse: TypeId | undefined;
        if (def.response) {
          const maybeDep = lower(
            "response",
            def.response,
            "output",
            "json",
            "families",
          );
          if (builder.hasDependent(maybeDep)) {
            dependentResponse = maybeDep;
            loweredResponse = lower("response", def.response, "output", "json");
          } else {
            loweredResponse = maybeDep;
          }
        }

        const loweredBody = def.body
          ? lower("body", def.body, "input", "json")
          : undefined;
        const bodyType = requestBodyTypeForAccept(
          builder,
          def.accept,
          loweredBody,
        );
        const responseType = responseTypeForContentType(
          builder,
          method,
          def.contentType,
          loweredResponse,
        );

        // A query schema without fields (the URL pagination style has one)
        // describes no parameter: leave it out, not as `{}`.
        let queryType: TypeId | undefined;
        if (def.query) {
          const q = lower("query", def.query, "input");
          if (!builder.isEmptyObject(q)) queryType = q;
        }

        const errors = Object.fromEntries(
          declared.errors.map(([status, schema]) => [
            status,
            lower(`response ${status}`, schema, "output", "json"),
          ]),
        );
        const successes = Object.fromEntries(
          declared.successes.map(([status, schema]) => [
            status,
            lower(`response ${status}`, schema, "output", "json"),
          ]),
        );

        // As a client reads response headers: text, whatever the server schema
        // makes of it.
        const strId = builder.primitive("string");
        const optStrId = builder.union([strId, builder.primitive("undefined")]);
        const headers = Object.fromEntries(
          declared.headers.map(([status, schema]) => {
            const props: TsObjectProp[] = (objectFields(schema) ?? []).map(
              ([name, field]) => {
                const optional = isOptionalField(field, "output");
                return {
                  key: name,
                  type: optional ? optStrId : strId,
                  optional,
                };
              },
            );
            return [status, builder.object(props)];
          }),
        );

        tsParts = {
          ...(bodyType !== undefined && { body: bodyType }),
          ...(queryType !== undefined && { query: queryType }),
          ...(def.params && { params: lower("params", def.params, "input") }),
          ...(def.headers && {
            requestHeaders: lower("headers", def.headers, "input"),
          }),
          ...(responseType !== undefined && { response: responseType }),
          ...(dependentResponse !== undefined &&
            def.contentType === undefined && { dependentResponse }),
          ...(def.events && {
            events: Object.fromEntries(
              Object.entries(def.events).map(([name, schema]) => [
                name,
                lower(`event "${name}"`, schema, "output", "json"),
              ]),
            ),
          }),
          ...(Object.keys(successes).length > 0 && { successes }),
          ...(declared.headers.length > 0 && { headers }),
          ...(Object.keys(errors).length > 0 && { errors }),
        };
      }

      methods[method] = {
        ...tsParts,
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
    ...(builder ? { graph: builder.build() } : {}),
  };
}
