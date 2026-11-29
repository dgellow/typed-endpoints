/**
 * The generating plugins inside a real `vite dev` server: they write their
 * files when it starts, write them again when a route or a module it
 * imports changes, and report a route that cannot be loaded without
 * stopping the server or touching the files.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

const DEV = new URL("./fixtures/vite/dev.ts", import.meta.url).pathname;
const CONFIG = new URL("../deno.json", import.meta.url).pathname;

interface Run {
  started: { client?: string; spec?: string };
  edited: { client?: string; spec?: string };
  imported: { client?: string };
  renamed: { spec?: string };
  broken: {
    client?: string;
    spec?: string;
    errors: string[];
    alive?: number;
  };
  repaired: { client?: string; spec?: string };
}

Deno.test("vite dev: the generated files follow the routes", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", `--config=${CONFIG}`, DEV, root, CONFIG],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const errorText = new TextDecoder().decode(stderr);
    assertEquals(code, 0, errorText);
    const run: Run = JSON.parse(
      new TextDecoder().decode(stdout).trim().split("\n").at(-1)!,
    );

    // Written when the server starts.
    assertStringIncludes(run.started.client ?? "", "ok: boolean;");
    assertEquals(JSON.parse(run.started.spec ?? "{}").openapi, "3.1.0");

    // Written again when a route changes: in a subprocess (the types) and
    // in this process (the spec).
    assertStringIncludes(run.edited.client ?? "", "uptime: number;");
    assertStringIncludes(run.edited.spec ?? "", '"uptime"');

    // And when a module a route imports changes, in a subprocess.
    assertStringIncludes(run.imported.client ?? "", "b: number;");

    // The spec lists the protocol of the module it is given, and follows
    // a change to it.
    const listed = (text: string | undefined) =>
      (JSON.parse(text ?? "{}")["x-protocols"] ?? []).map((
        entry: { name: string },
      ) => entry.name);
    assertEquals(listed(run.edited.spec), ["First"]);
    assertEquals(listed(run.renamed.spec), ["Second"]);

    // A route that cannot be loaded is reported, by file and error; the
    // server goes on, and the files stay as they were.
    assertEquals(run.broken.errors.length, 2, run.broken.errors.join("\n"));
    for (const error of run.broken.errors) {
      assertStringIncludes(error, `${root}/routes/api/broken.ts`);
    }
    assert(run.broken.alive !== undefined && run.broken.alive < 500);
    assertEquals(run.broken.client, run.imported.client);
    assertEquals(run.broken.spec, run.renamed.spec);

    // Without it again, the files are what they were: nothing to write.
    assertEquals(run.repaired.client, run.imported.client);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
