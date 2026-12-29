/**
 * The published sources must be JSR-publishable and keep runtime-specific
 * APIs isolated so browser client code stays portable. These checks keep
 * `Deno.*` confined to `core/runtime.ts` and forbid workspace-only imports.
 */

import { assertEquals } from "@std/assert";
import { listRouteFiles } from "./core/routes.ts";

const SRC = new URL(".", import.meta.url).pathname.replace(/\/$/, "");

/** The files `deno publish` ships: sources without tests and fixtures. */
async function publishedSources(): Promise<string[]> {
  return (await listRouteFiles(SRC)).filter((path) =>
    !path.includes("/fixtures/")
  );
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

Deno.test("published sources import by relative path, node: or package name", async () => {
  const offenders: string[] = [];
  for (const path of await publishedSources()) {
    for (const line of codeLines(await Deno.readTextFile(path))) {
      const specifier = /\bfrom\s+"([^"]+)"/.exec(line)?.[1];
      if (specifier === undefined) continue;
      // The import map alias and Deno's standard library do not resolve
      // outside this repository's deno.json.
      if (specifier.startsWith("@/") || specifier.startsWith("@std/")) {
        offenders.push(`${path.slice(SRC.length + 1)}: ${specifier}`);
      }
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
