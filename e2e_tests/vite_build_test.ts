/**
 * The build-time plugins inside a real `vite build`: generation that fails
 * fails the build, with the file that could not be loaded and its error,
 * unless the plugin is asked to be lenient (`failOnError: false`).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

const BUILD = new URL("./fixtures/vite/build.ts", import.meta.url).pathname;
const CONFIG = new URL("../deno.json", import.meta.url).pathname;

const ROUTE = `import { z } from "zod";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";

export const handler = createApiHandlers({
  GET: endpoint({
    public: true,
    response: z.object({ ok: z.boolean() }),
    handler: () => ({ ok: true }),
  }),
});
`;

/** A route module that cannot be loaded: it throws when imported. */
const BROKEN = `throw new Error("the database URL is not set");\n`;

async function viteBuild(
  root: string,
  plugin: "openapi" | "protocol",
  options: Record<string, unknown>,
): Promise<{ code: number; stderr: string }> {
  const { code, stderr } = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-all",
      `--config=${CONFIG}`,
      BUILD,
      root,
      plugin,
      JSON.stringify(options),
    ],
    stdout: "null",
    stderr: "piped",
  }).output();
  return { code, stderr: new TextDecoder().decode(stderr) };
}

/** A project with one route that loads and one that does not. */
async function project(): Promise<{ root: string; routes: string }> {
  const root = await Deno.makeTempDir();
  const routes = `${root}/routes/api`;
  await Deno.mkdir(routes, { recursive: true });
  await Deno.writeTextFile(`${routes}/health.ts`, ROUTE);
  await Deno.writeTextFile(`${routes}/broken.ts`, BROKEN);
  return { root, routes };
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

Deno.test("vite build: a route that cannot be loaded fails the build and names the file", async () => {
  const { root, routes } = await project();
  try {
    const outputPath = `${root}/openapi.json`;
    const { code, stderr } = await viteBuild(root, "openapi", {
      routesDir: routes,
      outputPath,
    });
    assert(code !== 0, "the build succeeded");
    assertStringIncludes(stderr, `${routes}/broken.ts`);
    assertStringIncludes(stderr, "the database URL is not set");
    assertEquals(await exists(outputPath), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("vite build: failOnError: false leaves the route out, says so, and finishes", async () => {
  const { root, routes } = await project();
  try {
    const outputPath = `${root}/openapi.json`;
    const { code, stderr } = await viteBuild(root, "openapi", {
      routesDir: routes,
      outputPath,
      failOnError: false,
    });
    assertEquals(code, 0, stderr);
    assertStringIncludes(stderr, `${routes}/broken.ts`);
    const spec = JSON.parse(await Deno.readTextFile(outputPath));
    assertEquals(Object.keys(spec.paths), ["/api/health"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("vite build: a protocol module that cannot be loaded fails the build and names the file", async () => {
  const root = await Deno.makeTempDir();
  try {
    const protocolModule = `${root}/protocol.ts`;
    await Deno.writeTextFile(protocolModule, BROKEN);
    const outputPath = `${root}/protocol-types.ts`;
    const { code, stderr } = await viteBuild(root, "protocol", {
      protocolModule,
      outputPath,
      config: CONFIG,
    });
    assert(code !== 0, "the build succeeded");
    assertStringIncludes(stderr, protocolModule);
    assertStringIncludes(stderr, "the database URL is not set");
    assertEquals(await exists(outputPath), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("vite build: the spec lists the protocols of the modules it is given", async () => {
  const root = await Deno.makeTempDir();
  try {
    const routes = `${root}/routes/api`;
    await Deno.mkdir(routes, { recursive: true });
    await Deno.writeTextFile(`${routes}/health.ts`, ROUTE);
    const outputPath = `${root}/openapi.json`;
    const protocol =
      new URL("./fixtures/test-protocol.ts", import.meta.url).pathname;
    const { code, stderr } = await viteBuild(root, "openapi", {
      routesDir: routes,
      outputPath,
      config: CONFIG,
      protocols: [protocol],
    });
    assertEquals(code, 0, stderr);
    const spec = JSON.parse(await Deno.readTextFile(outputPath));
    assertEquals(Object.keys(spec.paths), ["/api/health"]);
    assertEquals(
      spec["x-protocols"].map((entry: { name: string }) => entry.name),
      ["TestAuth"],
    );

    // A module that has no protocol fails the build, naming it.
    const failed = await viteBuild(root, "openapi", {
      routesDir: routes,
      outputPath,
      config: CONFIG,
      protocols: [`${routes}/health.ts`],
    });
    assert(failed.code !== 0, "the build succeeded");
    assertStringIncludes(
      failed.stderr,
      `${routes}/health.ts: a protocol module`,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
