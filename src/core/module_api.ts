/**
 * How a route module exposes its method definitions.
 *
 * Route modules export a `handler` object created by `createApiHandlers()`,
 * which carries the method definitions on `__apiDef`.
 *
 * Types are all this module imports: the type generator loads it by URL into
 * a subprocess.
 *
 * @module
 */

import type { RouteSource } from "./routes.ts";

/**
 * The method definitions of a route module, by HTTP method, or `undefined`
 * when the module defines none.
 */
export function readModuleApi(
  mod: unknown,
): Record<string, unknown> | undefined {
  if (typeof mod !== "object" || mod === null) return undefined;
  const handler = (mod as { handler?: { __apiDef?: unknown } | undefined })
    .handler;
  if (handler && typeof handler.__apiDef === "object" && handler.__apiDef) {
    return handler.__apiDef as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Import a route file and give its method definitions, as `readModuleApi()`
 * reads them. A module that cannot be imported is an error that names the
 * file.
 */
export async function importRouteApi(
  source: RouteSource,
): Promise<Record<string, unknown> | undefined> {
  let mod: unknown;
  try {
    mod = await import(source.url);
  } catch (cause) {
    throw new Error(
      `Failed to import ${source.filePath}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause },
    );
  }
  return readModuleApi(mod);
}
