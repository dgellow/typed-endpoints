import { assertEquals } from "@std/assert";
import { isDraftOf, writeGenerated } from "./generated_file.ts";

Deno.test("writeGenerated(): a reader sees the old file or the new one, never one being written", async () => {
  const directory = await Deno.makeTempDir();
  try {
    const path = `${directory}/api.ts`;
    // Large enough that a write takes several reads' time.
    const a = "a".repeat(2_000_000);
    const b = "b".repeat(2_000_000);
    await writeGenerated(path, a);
    let writing = true;
    const seen = new Set<string>();
    const reader = (async () => {
      while (writing) {
        const text = await Deno.readTextFile(path);
        seen.add(text === a ? "a" : text === b ? "b" : `torn (${text.length})`);
      }
    })();
    for (let i = 0; i < 100; i++) {
      assertEquals(await writeGenerated(path, i % 2 ? a : b), true);
    }
    writing = false;
    await reader;
    assertEquals([...seen].filter((text) => text.startsWith("torn")), []);
    // No draft is left behind.
    assertEquals(
      [...Deno.readDirSync(directory)].map((entry) => entry.name),
      ["api.ts"],
    );
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("writeGenerated(): the same content is not written again; a missing directory is made", async () => {
  const directory = await Deno.makeTempDir();
  try {
    const path = `${directory}/src/gen/api.ts`;
    assertEquals(await writeGenerated(path, "x"), true);
    const { mtime } = await Deno.stat(path);
    assertEquals(await writeGenerated(path, "x"), false);
    assertEquals((await Deno.stat(path)).mtime, mtime);
    assertEquals(await Deno.readTextFile(path), "x");
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("isDraftOf(): the drafts of a file, beside it", () => {
  assertEquals(isDraftOf("/p/src/.api.ts.1234.tmp", "/p/src/api.ts"), true);
  assertEquals(isDraftOf("/p/src/api.ts", "/p/src/api.ts"), false);
  assertEquals(isDraftOf("/p/other/.api.ts.1234.tmp", "/p/src/api.ts"), false);
  assertEquals(isDraftOf("/p/src/.api.tsx.1234.tmp", "/p/src/api.ts"), false);
});
