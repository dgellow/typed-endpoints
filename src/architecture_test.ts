/**
 * Structural enforcement of real module boundaries across published sources in
 * `src/`, backed by Deno's own SWC module graph (`deno info --json --frozen`).
 *
 * Adding, splitting, or renaming files inside any existing subsystem requires
 * zero updates here — boundaries are expressed by directory, verified kernel
 * pattern, server engine entrypoints, and browser-portable entrypoints.
 */

import { assertEquals } from "@std/assert";
import { readdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SRC = resolve(ROOT, "src");
const DENO_JSON = resolve(ROOT, "deno.json");

/**
 * Allowed top-level subsystem dependencies (inward-only DAG):
 *
 *   pagination <- core <- protocol <- contract <- {python, rust}
 *                  ^         ^
 *                client    tsgen <- integrations (also reads contract)
 *
 * Root entrypoints (`.`: `mod.ts`, `cli.ts`) sit outside all subsystems and
 * may import any subsystem.
 */
const SUBSYSTEM_ALLOWED_DEPS: Readonly<Record<string, readonly string[]>> = {
  pagination: [],
  core: ["pagination"],
  protocol: ["core"],
  contract: ["core", "pagination", "protocol"],
  client: ["core"],
  tsgen: ["core", "pagination", "protocol"],
  python: ["contract"],
  rust: ["contract"],
  integrations: ["core", "contract", "tsgen"],
};

/**
 * Server HTTP/WebSocket/store runtime engines that browser clients, contract
 * IR modules, and target code generators must never pull in.
 */
const SERVER_ENGINES = new Set([
  "core/handlers.ts",
  "protocol/server/engine.ts",
  "protocol/duplex/hub.ts",
  "protocol/duplex/peer.ts",
]);

const NON_SERVER_SUBSYSTEMS = new Set([
  "pagination",
  "contract",
  "client",
  "tsgen",
  "python",
  "rust",
]);

/** Browser-portable entrypoints that must never transitively depend on `node:*` or `core/runtime.ts`. */
const BROWSER_PORTABLE_ENTRYPOINTS = [
  "client/index.ts",
  "protocol/index.ts",
  "protocol/server.ts",
  "protocol/duplex.ts",
  "protocol/dsl.ts",
  "protocol/fuzz.ts",
  "protocol/client.ts",
  "protocol/plan.ts",
  "protocol/compose.ts",
  "core/policy.ts",
  "pagination/index.ts",
] as const;

/** Formally verified Lean kernels must have zero imports of any kind. */
const VERIFIED_KERNEL_RE = /^protocol\/[^/]+\/kernel_generated\.ts$/;

interface DenoInfoDep {
  readonly specifier: string;
  readonly code?: { readonly specifier?: string };
  readonly type?: { readonly specifier?: string };
}

interface DenoInfoModule {
  readonly specifier: string;
  readonly error?: string;
  readonly dependencies?: readonly DenoInfoDep[];
}

interface DenoInfoOutput {
  readonly modules: readonly DenoInfoModule[];
}

interface SourceGraph {
  readonly files: readonly string[];
  readonly fileSet: ReadonlySet<string>;
  readonly rawSpecifiers: ReadonlyMap<string, readonly string[]>;
  readonly internalEdges: ReadonlyMap<string, readonly string[]>;
  readonly runtimeInternalEdges: ReadonlyMap<string, readonly string[]>;
  readonly runtimeRawSpecifiers: ReadonlyMap<string, readonly string[]>;
  readonly moduleErrors: readonly string[];
}

/** Walk `src/` matching `deno.json`'s `publish` include/exclude rules. */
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
        out.push(relative(SRC, join(dir, entry.name)).replaceAll("\\", "/"));
      }
    }
  };
  await walk(SRC);
  return out.sort();
}

function subsystemOf(relPath: string): string {
  const slash = relPath.indexOf("/");
  return slash === -1 ? "." : relPath.slice(0, slash);
}

let cachedGraph: Promise<SourceGraph> | undefined;

function loadSourceGraph(): Promise<SourceGraph> {
  if (!cachedGraph) {
    cachedGraph = buildSourceGraph();
  }
  return cachedGraph;
}

async function buildSourceGraph(): Promise<SourceGraph> {
  const files = await publishedSources();
  const fileSet = new Set(files);
  const srcPrefix = pathToFileURL(SRC).href.replace(/\/?$/, "/");

  const tmpRoot = await Deno.makeTempFile({
    prefix: "te_arch_graph_",
    suffix: ".ts",
  });
  try {
    const barrel = files
      .map((f) =>
        `import ${JSON.stringify(pathToFileURL(resolve(SRC, f)).href)};`
      )
      .join("\n");
    await Deno.writeTextFile(tmpRoot, barrel);

    const out = await new Deno.Command(Deno.execPath(), {
      args: ["info", "--json", "--frozen", "--config", DENO_JSON, tmpRoot],
      stdout: "piped",
      stderr: "piped",
    }).output();

    if (out.code !== 0) {
      const stderr = new TextDecoder().decode(out.stderr);
      throw new Error(`deno info --json failed (${out.code}): ${stderr}`);
    }

    const parsed = JSON.parse(
      new TextDecoder().decode(out.stdout),
    ) as DenoInfoOutput;

    const rawSpecifiers = new Map<string, readonly string[]>();
    const internalEdges = new Map<string, readonly string[]>();
    const runtimeInternalEdges = new Map<string, readonly string[]>();
    const runtimeRawSpecifiers = new Map<string, readonly string[]>();
    const moduleErrors: string[] = [];

    for (const mod of parsed.modules) {
      if (!mod.specifier.startsWith(srcPrefix)) continue;
      const rel = decodeURIComponent(mod.specifier.slice(srcPrefix.length));
      if (!fileSet.has(rel)) continue;

      if (mod.error) {
        moduleErrors.push(`${rel}: ${mod.error}`);
      }

      const specs: string[] = [];
      const runtimeSpecs: string[] = [];
      const localTargets = new Set<string>();
      const runtimeLocalTargets = new Set<string>();
      for (const dep of mod.dependencies ?? []) {
        specs.push(dep.specifier);
        if (dep.code?.specifier) {
          runtimeSpecs.push(dep.specifier);
          if (dep.code.specifier.startsWith(srcPrefix)) {
            runtimeLocalTargets.add(
              decodeURIComponent(dep.code.specifier.slice(srcPrefix.length)),
            );
          }
        }
        for (const resolved of [dep.code?.specifier, dep.type?.specifier]) {
          if (!resolved || !resolved.startsWith(srcPrefix)) continue;
          localTargets.add(
            decodeURIComponent(resolved.slice(srcPrefix.length)),
          );
        }
      }
      rawSpecifiers.set(rel, specs);
      runtimeRawSpecifiers.set(rel, runtimeSpecs);
      internalEdges.set(rel, [...localTargets].sort());
      runtimeInternalEdges.set(rel, [...runtimeLocalTargets].sort());
    }

    return {
      files,
      fileSet,
      rawSpecifiers,
      internalEdges,
      runtimeInternalEdges,
      runtimeRawSpecifiers,
      moduleErrors,
    };
  } finally {
    await Deno.remove(tmpRoot).catch(() => {});
  }
}

/** Find directed cycles in a graph via 3-color DFS. */
function findCycles(
  nodes: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
): string[] {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles = new Set<string>();

  const dfs = (u: string): void => {
    state.set(u, 1);
    stack.push(u);
    for (const v of edges.get(u) ?? []) {
      const s = state.get(v) ?? 0;
      if (s === 1) {
        const idx = stack.indexOf(v);
        if (idx >= 0) cycles.add([...stack.slice(idx), v].join(" -> "));
      } else if (s === 0) {
        dfs(v);
      }
    }
    stack.pop();
    state.set(u, 2);
  };

  for (const node of nodes) {
    if ((state.get(node) ?? 0) === 0) dfs(node);
  }
  return [...cycles].sort();
}

Deno.test("verified Lean kernels have zero imports", async () => {
  const graph = await loadSourceGraph();
  const violations: string[] = [];
  for (const file of graph.files) {
    if (!VERIFIED_KERNEL_RE.test(file)) continue;
    const specs = graph.rawSpecifiers.get(file) ?? [];
    if (specs.length > 0) {
      violations.push(`${file} imports [${specs.join(", ")}]`);
    }
    const source = await Deno.readTextFile(resolve(SRC, file));
    if (/\bimport\s*\(/.test(source)) {
      violations.push(`${file} contains dynamic import()`);
    }
  }
  assertEquals(violations, []);
});

Deno.test("published src graph resolves cleanly with no workspace aliases or unpublished imports", async () => {
  const graph = await loadSourceGraph();
  assertEquals(graph.moduleErrors, []);

  const missing = graph.files.filter((f) => !graph.internalEdges.has(f));
  assertEquals(missing, []);

  const violations: string[] = [];
  for (const file of graph.files) {
    for (const spec of graph.rawSpecifiers.get(file) ?? []) {
      if (spec.startsWith("@/") || spec.startsWith("@std/")) {
        violations.push(`${file} -> ${spec} (forbidden workspace specifier)`);
      }
    }
    for (const target of graph.internalEdges.get(file) ?? []) {
      if (!graph.fileSet.has(target)) {
        violations.push(`${file} -> ${target} (imports unpublished file)`);
      }
    }
  }
  assertEquals(violations, []);
});

Deno.test("subsystems follow the inward-only DAG and isolate build/client subsystems from server engines", async () => {
  const graph = await loadSourceGraph();

  // The subsystem allow-list itself must remain a strict DAG.
  const declared = Object.keys(SUBSYSTEM_ALLOWED_DEPS).sort();
  assertEquals(
    findCycles(
      declared,
      new Map(declared.map((k) => [k, SUBSYSTEM_ALLOWED_DEPS[k]!])),
    ),
    [],
  );

  const violations: string[] = [];
  for (const file of graph.files) {
    const srcSub = subsystemOf(file);
    if (srcSub !== "." && !Object.hasOwn(SUBSYSTEM_ALLOWED_DEPS, srcSub)) {
      violations.push(`${file} is in undeclared subsystem "${srcSub}"`);
      continue;
    }

    for (const target of graph.internalEdges.get(file) ?? []) {
      const dstSub = subsystemOf(target);
      if (srcSub !== ".") {
        const allowed = SUBSYSTEM_ALLOWED_DEPS[srcSub]!;
        if (dstSub !== srcSub && !allowed.includes(dstSub)) {
          violations.push(
            `${file} (${srcSub}) -> ${target} (${dstSub}) violates subsystem DAG`,
          );
        }
      }

      if (NON_SERVER_SUBSYSTEMS.has(srcSub) && SERVER_ENGINES.has(target)) {
        violations.push(
          `${file} (${srcSub}) -> ${target} pulls server engine into non-server subsystem`,
        );
      }

      if (
        (file.startsWith("protocol/server/") &&
          target.startsWith("protocol/duplex/")) ||
        (file.startsWith("protocol/duplex/") &&
          target.startsWith("protocol/server/"))
      ) {
        violations.push(
          `${file} -> ${target} couples disjoint protocol engines`,
        );
      }
    }
  }
  assertEquals(violations, []);
});

Deno.test("browser-portable entrypoints have zero transitive node:* or core/runtime.ts runtime imports", async () => {
  const graph = await loadSourceGraph();
  const violations: string[] = [];

  for (const entry of BROWSER_PORTABLE_ENTRYPOINTS) {
    const visited = new Set<string>();
    const queue: string[] = [entry];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur)) continue;
      visited.add(cur);

      if (cur === "core/runtime.ts") {
        violations.push(`${entry} transitively imports core/runtime.ts`);
      }
      for (const spec of graph.runtimeRawSpecifiers.get(cur) ?? []) {
        if (spec.startsWith("node:")) {
          violations.push(`${entry} transitively imports ${spec} via ${cur}`);
        }
      }
      for (const next of graph.runtimeInternalEdges.get(cur) ?? []) {
        if (!visited.has(next)) queue.push(next);
      }
    }
  }
  assertEquals(violations, []);
});

Deno.test("published src file dependency graph is strictly acyclic", async () => {
  const graph = await loadSourceGraph();
  assertEquals(findCycles(graph.files, graph.internalEdges), []);
});
