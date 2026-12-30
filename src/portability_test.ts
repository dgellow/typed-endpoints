/**
 * The published sources must keep runtime-specific APIs and Zod internals
 * isolated so browser client code stays portable and Zod updates stay local.
 * These checks keep `Deno.*` confined to `core/runtime.ts` and `._zod`
 * confined to `core/zod_internals.ts`.
 */

import { assertEquals } from "@std/assert";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

const SRC = new URL(".", import.meta.url).pathname.replace(/\/$/, "");

/** Walk `src/` matching `deno.json`'s `publish` include/exclude rules (including `_*.ts`). */
async function publishedSources(): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "fixtures" || entry.name === "__snapshots__") {
          continue;
        }
        await walk(join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        if (
          entry.name.endsWith("_test.ts") ||
          entry.name.endsWith(".test.ts")
        ) {
          continue;
        }
        out.push(join(dir, entry.name));
      }
    }
  };
  await walk(SRC);
  return out.sort();
}

/** Code lines: without comment lines, which may mention anything. */
function codeLines(text: string): string[] {
  return text.split("\n").filter((line) => !/^\s*(\/\/|\/?\*)/.test(line));
}

Deno.test("published sources use the Deno API only in core/runtime.ts", async () => {
  const offenders: string[] = [];
  for (const path of await publishedSources()) {
    if (path.endsWith("/core/runtime.ts")) continue;
    const lines = codeLines(await Deno.readTextFile(path));
    // `Deno.args` and `Deno.exit` occur in the text of scripts that a Deno
    // subprocess runs; nothing else is expected.
    const uses = lines.filter((line) =>
      /\bDeno\./.test(line.replace(/\bDeno\.(args|exit)\b/g, ""))
    );
    const firstUse = uses[0];
    if (firstUse !== undefined) {
      offenders.push(`${path.slice(SRC.length + 1)}: ${firstUse.trim()}`);
    }
  }
  assertEquals(offenders, []);
});

Deno.test("published sources read schema._zod only in core/zod_internals.ts", async () => {
  const offenders: string[] = [];
  for (const path of await publishedSources()) {
    if (path.endsWith("/core/zod_internals.ts")) continue;
    const uses = codeLines(await Deno.readTextFile(path)).filter((line) =>
      /\._zod\b/.test(line)
    );
    const firstUse = uses[0];
    if (firstUse !== undefined) {
      offenders.push(`${path.slice(SRC.length + 1)}: ${firstUse.trim()}`);
    }
  }
  assertEquals(offenders, []);
});

Deno.test("core/zod_internals.ts has no imports (imported by URL into subprocesses)", async () => {
  const lines = codeLines(
    await Deno.readTextFile(`${SRC}/core/zod_internals.ts`),
  );
  const imports = lines.filter((line) => /^\s*import\b/.test(line));
  assertEquals(imports, []);
});
