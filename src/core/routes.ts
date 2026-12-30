/**
 * Route discovery, subprocess extraction framing, and path/naming helpers
 * shared by contract and TypeScript generators.
 *
 * Routes follow Fresh's file-routing layout: `[param]` segments,
 * `[...rest]` catch-alls, `(group)` folders, `index` files.
 *
 * @module
 */

import { readdir, realpath, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { filePathToApiPath } from "./route_paths.ts";
import { denoEval } from "./runtime.ts";

export {
  apiPathToClientTemplate,
  apiPathToTemplate,
  capitalize,
  type DeclaredMethodResponses,
  deriveOperationId,
  endsWithParam,
  extractDeclaredMethodResponses,
  filePathToApiPath,
  HTTP_METHODS,
  httpMethodToResourceMethod,
  type MethodDefLike,
  pathToResourceSegments,
  type RouteOptions,
} from "./route_paths.ts";

// =============================================================================
// Discovery
// =============================================================================

/** Check if a file should be skipped (tests, private, dotfiles). */
export function shouldSkipFile(name: string): boolean {
  return (
    name.startsWith(".") ||
    name.startsWith("_") ||
    name.includes("_test.") ||
    name.includes(".test.") ||
    name.endsWith("_test.ts") ||
    name.endsWith("_test.tsx")
  );
}

/**
 * The route files below `dir`, sorted by path.
 *
 * Follows symbolic links, skips hidden entries and the files
 * `shouldSkipFile` names. Paths are `dir` joined with `/`, whatever the
 * platform, because they are turned into URL paths.
 */
export async function listRouteFiles(dir: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      // Skip hidden files and directories
      if (entry.name.startsWith(".")) continue;

      const fullPath = `${current}/${entry.name}`;
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const target = await stat(fullPath);
          isDirectory = target.isDirectory();
          isFile = target.isFile();
        } catch {
          continue; // Broken symlink
        }
      }

      if (isDirectory) {
        await walk(fullPath);
      } else if (
        isFile && /\.(ts|tsx)$/.test(entry.name) && !shouldSkipFile(entry.name)
      ) {
        files.push(fullPath);
      }
    }
  }

  await walk(dir);
  return files.sort();
}

/** The `file:` URL of a path, with symbolic links resolved. */
export async function fileUrlOf(path: string): Promise<string> {
  return pathToFileURL(await realpath(path)).href;
}

/** A route file as the generators import it. */
export interface RouteSource {
  /** Path as discovered on disk; used in messages. */
  readonly filePath: string;
  /** Module URL to import. */
  readonly url: string;
  /** URL path in file-route notation, e.g. `/api/users/[id]`. */
  readonly apiPath: string;
}

/**
 * The route files below each directory, in the order of their paths:
 * what the generators import.
 *
 * @param fresh Give each URL a query string, so that an import in this
 *   process reads the file as it is now, not a module imported before.
 *   Not needed in a process of its own.
 */
export async function routeSources(
  dirs: readonly string[],
  fresh: boolean,
): Promise<RouteSource[]> {
  const files = (await Promise.all(dirs.map(listRouteFiles))).flat().sort();
  const query = fresh ? `?t=${Date.now()}` : "";
  const sources: RouteSource[] = [];
  for (const filePath of files) {
    sources.push({
      filePath,
      url: await fileUrlOf(filePath) + query,
      apiPath: filePathToApiPath(filePath),
    });
  }
  return sources;
}

const SUBPROCESS_RESULT_MARKER = "__TYPED_ENDPOINTS_EXTRACTION_RESULT__";

/**
 * Run an exported async extraction function from `moduleUrl` inside a Deno
 * subprocess configured with `configPath` (so route files resolve their own
 * import map), parsing the marker-prefixed JSON result line.
 */
export async function runSubprocessExtraction<T>(
  moduleUrl: string,
  exportName: string,
  configPath: string | undefined,
  args: readonly unknown[],
): Promise<T> {
  const argSpread = args.map((_, i) => `JSON.parse(Deno.args[${i}])`).join(
    ", ",
  );
  const script = `
    const mod = await import(${JSON.stringify(moduleUrl)});
    try {
      const result = await mod[${JSON.stringify(exportName)}](${argSpread});
      console.log(${
    JSON.stringify(SUBPROCESS_RESULT_MARKER)
  } + JSON.stringify(result));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      Deno.exit(1);
    }
  `;

  const { code, stdout, stderr } = await denoEval(
    configPath,
    script,
    args.map((a) => JSON.stringify(a)),
  );
  if (code !== 0) {
    throw new Error(stderr.trim());
  }
  const resultLine = stdout.split("\n")
    .findLast((line) => line.startsWith(SUBPROCESS_RESULT_MARKER));
  if (resultLine === undefined) {
    throw new Error("Route extraction subprocess produced no result");
  }
  return JSON.parse(resultLine.slice(SUBPROCESS_RESULT_MARKER.length)) as T;
}
