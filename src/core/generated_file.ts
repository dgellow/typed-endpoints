/**
 * Writing a generated file where something may be reading it: a dev
 * server's watcher, a bundler, an editor.
 *
 * @module
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Write `content` to `path` unless the file already holds it; return
 * whether it was written. The content goes to a file beside it first,
 * which then takes its name: a reader sees the old file or the new one,
 * never one being written (`writeFile` empties a file before it writes
 * it).
 */
export async function writeGenerated(
  path: string,
  content: string,
): Promise<boolean> {
  let current: string | undefined;
  try {
    current = await readFile(path, "utf8");
  } catch {
    current = undefined;
  }
  if (current === content) return false;
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  // In the same directory: a rename does not cross file systems.
  const draft = join(
    directory,
    `.${basename(path)}.${crypto.randomUUID()}.tmp`,
  );
  try {
    await writeFile(draft, content);
    await rename(draft, path);
  } catch (error) {
    await rm(draft, { force: true });
    throw error;
  }
  return true;
}

/** Whether `path` is a draft `writeGenerated()` writes for `output`. */
export function isDraftOf(path: string, output: string): boolean {
  return dirname(path) === dirname(output) &&
    basename(path).startsWith(`.${basename(output)}.`) &&
    path.endsWith(".tmp");
}
