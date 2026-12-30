/**
 * Pure route path, naming, and method-response metadata helpers shared across
 * protocol composition, contract extraction, and target generators.
 *
 * Contains zero filesystem or runtime-specific imports so browser-portable
 * protocol modules can import path/naming logic without pulling in `node:fs`.
 *
 * @module
 */

import type { ZodType } from "zod";
import type { HttpMethod } from "./types.ts";
import { unwrapSchema } from "./zod_internals.ts";

export const HTTP_METHODS: readonly HttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
];

/** What every generator needs from the routes: which, and from where. */
export interface RouteOptions {
  /** Directories containing route files. Defaults to ["routes/api"] */
  readonly routesDirs?: readonly string[] | undefined;
  /** Path to a deno.json whose import map the route files use. */
  readonly config?: string | undefined;
}

/** Structural shape of one HTTP method definition on a route module's `api` export. */
export interface MethodDefLike {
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

/** Declared success, error, and response-header schemas of one HTTP method, sorted by status. */
export interface DeclaredMethodResponses {
  readonly successes: readonly (readonly [string, ZodType])[];
  readonly errors: readonly (readonly [string, ZodType])[];
  readonly headers: readonly (readonly [string, ZodType])[];
}

/** Extract declared extra successes (200..203), errors (>=400), and response headers by status. */
export function extractDeclaredMethodResponses(
  method: string,
  def: MethodDefLike,
): DeclaredMethodResponses {
  const declaredOf = (
    wanted: (status: number) => boolean,
  ): (readonly [string, ZodType])[] =>
    Object.entries(def.responses ?? {})
      .filter(([status]) => wanted(Number(status)))
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([status, value]) => [
        status,
        "schema" in value ? value.schema : value,
      ]);

  const hasSuccessBody = Boolean(def.response) ||
    (Boolean(def.contentType) && method !== "HEAD");
  const ownStatus = def.status ??
    (method === "HEAD" || hasSuccessBody ? 200 : 204);
  const headers: (readonly [string, ZodType])[] = [
    ...(def.responseHeaders && !def.events
      ? [[String(ownStatus), def.responseHeaders] as const]
      : []),
    ...Object.entries(def.responses ?? {}).flatMap(([status, value]) =>
      "schema" in value && value.headers
        ? [[status, value.headers] as const]
        : []
    ),
  ].sort(([a], [b]) => Number(a) - Number(b))
    .map(([status, schema]) =>
      [status, unwrapSchema(schema, "output") as ZodType] as const
    );

  return {
    successes: declaredOf((status) => status >= 200 && status <= 203),
    errors: declaredOf((status) => status >= 400),
    headers,
  };
}

// =============================================================================
// Paths
// =============================================================================

/** The part of `path` after the last directory named `marker`. */
function after(path: string, marker: string): string | undefined {
  const inside = path.lastIndexOf(`/${marker}/`);
  if (inside !== -1) return path.slice(inside + marker.length + 1);
  if (path.startsWith(`${marker}/`)) return path.slice(marker.length);
  return undefined;
}

/** Remove `(group)` folders, which are not part of the URL. */
function withoutGroups(path: string): string {
  return path.replace(/\/\([^)/]+\)(?=\/|$)/g, "");
}

function withoutIndex(path: string): string {
  return path.endsWith("/index")
    ? path.slice(0, -"/index".length) || "/"
    : path;
}

/**
 * Convert a route file path to its URL path in file-route notation.
 * e.g. `src/routes/api/users/[id].ts` -> `/api/users/[id]`
 *
 * Everything up to and including the `routes` directory is dropped, so
 * relative, `./`-prefixed and absolute paths give the same result.
 * Strips `(group)` folders and trailing `/index`.
 */
export function filePathToApiPath(filePath: string): string {
  const path = filePath.replace(/\\/g, "/").replace(/\.(ts|tsx)$/, "");
  const rest = after(path, "routes") ?? path;
  return withoutGroups(withoutIndex(rest));
}

/**
 * Convert file-route notation to a path template with `{param}` segments.
 * e.g. `/api/users/[id]` -> `/api/users/{id}`
 *
 * A catch-all `[...rest]` becomes `{rest}`: path templates have no
 * multi-segment parameter, so it is described as one parameter.
 */
export function apiPathToTemplate(apiPath: string): string {
  return apiPath
    .replace(/\[\.\.\.(\w+)\]/g, "{$1}")
    .replace(/\[(\w+)\]/g, "{$1}");
}

// =============================================================================
// Naming
// =============================================================================

/** Upper-case the first character. */
export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function isParamSegment(segment: string): boolean {
  return segment.startsWith("[") || segment.startsWith(":");
}

/** Whether the last path segment is a parameter, e.g. `/users/[id]`. */
export function endsWithParam(path: string): boolean {
  return isParamSegment(path.split("/").filter(Boolean).at(-1) ?? "");
}

/**
 * Convert HTTP method + path pattern to resource method name.
 * - GET /users -> list
 * - GET /users/[id] -> retrieve
 * - GET /users/[id]/posts -> list
 * - POST /users -> create
 * - PUT/PATCH /users/[id] -> update
 * - DELETE /users/[id] -> delete
 *
 * A path that defines both PUT and PATCH has two ways to change a
 * resource: PATCH is `update` (change some fields) and PUT is `replace`
 * (send the whole resource).
 *
 * @param siblings Every method the path defines, when known.
 */
export function httpMethodToResourceMethod(
  method: string,
  path: string,
  siblings: readonly string[] = [],
): string {
  switch (method) {
    case "GET":
      return endsWithParam(path) ? "retrieve" : "list";
    case "POST":
      return "create";
    case "PUT":
      return siblings.includes("PATCH") ? "replace" : "update";
    case "PATCH":
      return "update";
    case "DELETE":
      return "delete";
    default:
      return method.toLowerCase();
  }
}

/**
 * Convert a path like /api/users/[id]/posts to resource segments.
 * Returns: ["users", "posts"] (strips /api prefix and param segments)
 */
export function pathToResourceSegments(path: string): string[] {
  return path
    .replace(/^\/api\//, "") // Remove /api/ prefix
    .split("/")
    .filter((segment) => segment && !isParamSegment(segment));
}

/**
 * Derive an operationId from path and method.
 * E.g., POST /api/auth/login -> authLoginCreate
 * E.g., GET /api/users/[id] -> usersRetrieve
 *
 * The OpenAPI generator and the routes format both use it, so an operation
 * in the spec and its entry in the generated route table share one id.
 */
export function deriveOperationId(
  path: string,
  method: string,
  siblings: readonly string[] = [],
): string {
  const baseName = pathToResourceSegments(path)
    .map((segment, i) => (i === 0 ? segment : capitalize(segment)))
    .join("");
  return baseName +
    capitalize(httpMethodToResourceMethod(method, path, siblings));
}

/**
 * A path in file-route notation as a URI template for the typed client:
 * `/users/[id]` is `/users/{id}`, and a catch-all `/files/[...path]` is
 * `/files/{+path}`, the reserved expansion of RFC 6570, whose value keeps
 * its slashes.
 */
export function apiPathToClientTemplate(apiPath: string): string {
  return apiPath
    .replace(/\[\.\.\.(\w+)\]/g, "{+$1}")
    .replace(/\[(\w+)\]/g, "{$1}");
}
