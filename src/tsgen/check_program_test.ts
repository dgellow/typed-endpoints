/**
 * The check program of a schema, against what Zod answers.
 *
 * Each case is a schema and values it refuses: every issue Zod raises for
 * one has words that are in the program, so a runtime that copies them
 * answers as Zod does. That the runtimes run the rows as Zod runs its
 * checks is established by the corpus (`e2e_tests/corpus/cases.ts`).
 */

import { assertEquals } from "@std/assert";
import { z } from "zod";

import type { Check } from "../contract/checks.ts";
import { checkProgram } from "./check_program.ts";

/** Every message of a program. */
function words(program: readonly Check[]): Set<string> {
  const found = new Set<string>();
  const visit = (value: unknown, key = "") => {
    if (typeof value === "string" && key !== "pattern") found.add(value);
    else if (typeof value === "object" && value !== null) {
      for (const [name, each] of Object.entries(value)) visit(each, name);
    }
  };
  visit(program);
  return found;
}

const CASES: readonly [string, z.ZodType, readonly unknown[]][] = [
  ["lengths", z.string().max(2).min(5), ["abc", ["a", "b", "c"]]],
  ["exact length", z.string().length(2), ["a", "abc", [1], [1, 2, 3]]],
  ["list lengths", z.array(z.number()).min(2).max(3), [[1], [1, 2, 3, 4], "a"]],
  ["bounds", z.number().gt(0).lte(10), [0, 11]],
  ["inclusive bounds", z.number().gte(0.00001).lt(1e21), [0, 1e21]],
  ["multiple", z.number().multipleOf(0.25), [0.3]],
  ["integer", z.int(), [1.5, 2 ** 60, -(2 ** 60)]],
  ["int32", z.int32(), [2 ** 40, -(2 ** 40), 2 ** 60, 0.5]],
  ["uint32", z.uint32(), [-1]],
  ["float32", z.float32(), [1e39, -1e39]],
  ["regex with flags", z.string().regex(/^abc$/im), ["abd"]],
  ["prefix and suffix", z.string().startsWith("/api/").endsWith("/"), ["x"]],
  ["includes", z.string().includes("needle"), ["hay"]],
  ["cases", z.string().lowercase().uppercase(), ["aB"]],
  ["email", z.email(), ["no"]],
  ["uuid", z.uuid(), ["no"]],
  [
    "iso",
    z.object({ d: z.iso.date(), t: z.iso.time(), at: z.iso.datetime() }),
    [
      { d: "x", t: "x", at: "x" },
    ],
  ],
  ["ipv4", z.ipv4(), ["999.1.1.1"]],
  ["hostname", z.hostname(), ["-"]],
  ["own message", z.string().min(3, "too short"), ["a"]],
  ["own map", z.string().min(3, { error: () => "short" }), ["a"]],
  ["schema's map", z.string({ error: "Bad" }).min(3).max(1), ["ab"]],
  ["format's map", z.email({ error: "E" }).min(30), ["x"]],
];

for (const [name, schema, values] of CASES) {
  Deno.test(`check program: Zod's words for ${name}`, () => {
    // Each node of the schema: the root, and the members of an object.
    const shape = (schema as z.ZodObject).shape as
      | Record<string, z.ZodType>
      | undefined;
    const nodes = shape ? Object.values(shape) : [schema];
    const known = new Set<string>();
    for (const node of nodes) {
      const program = checkProgram(node) ?? [];
      assertEquals(
        program.filter((row) => row.check === "unportable"),
        [],
        name,
      );
      for (const each of words(program)) known.add(each);
    }
    for (const value of values) {
      const result = schema.safeParse(value);
      assertEquals(result.success, false, `${name} accepts ${value}`);
      for (const issue of result.error!.issues) {
        // A type issue is not a check's.
        if (issue.code === "invalid_type" && issue.expected !== "int") continue;
        assertEquals(
          known.has(issue.message),
          true,
          `${name}, ${JSON.stringify(value)}: "${issue.message}" not in ${
            JSON.stringify([...known])
          }`,
        );
      }
    }
  });
}

Deno.test("check program: rows in Zod's order, with what they stop", () => {
  assertEquals(
    checkProgram(z.string().max(2).min(5, { abort: true }))?.map((row) => [
      row.check,
      "abort" in row && row.abort === true,
    ]),
    [["max_length", false], ["min_length", true]],
  );
  // A format is a check first, before those added to it.
  assertEquals(
    checkProgram(z.email().max(3))?.map((row) => row.check),
    ["pattern", "max_length"],
  );
  // A flag that changes nothing for `test()` is not kept.
  const [regex] = checkProgram(z.string().regex(/a/gi)) ?? [];
  assertEquals(regex?.check === "pattern" && regex.flags, "i");
  assertEquals(checkProgram(z.string()), undefined);
});

Deno.test("check program: a check no other language can run says why", () => {
  const reasons = (schema: z.ZodType) =>
    (checkProgram(schema) ?? []).flatMap((row) =>
      row.check === "unportable" ? [`${row.what}: ${row.reason}`] : []
    );
  assertEquals(reasons(z.url()), ["url: Zod checks it with a function"]);
  assertEquals(reasons(z.string().refine(() => true)), [
    "custom: it runs a function",
  ]);
  assertEquals(reasons(z.string().trim()), ["overwrite: it changes the value"]);
  assertEquals(reasons(z.emoji()), [
    "emoji: the flags u are read otherwise by other engines",
  ]);
  assertEquals(reasons(z.string().regex(/(a)\1/i)), [
    "regex: under the i flag, a backreference ignores case, which no other engine does as JavaScript",
  ]);
  assertEquals(reasons(z.string().includes("a", { position: 2 })), [
    "includes: a position counts UTF-16 code units, which other languages do not",
  ]);
  assertEquals(
    reasons(z.string().min(3, { error: (issue) => `got ${issue.input}` })),
    ["min_length: its message depends on the value"],
  );
  // `when` is not in the parameters' type of a length check, and Zod
  // runs it when it is there.
  const when = { when: () => true } as Record<string, unknown>;
  assertEquals(
    reasons(z.string().max(3, when)),
    ["max_length: it runs only when a function says so"],
  );
  assertEquals(
    reasons(z.stringFormat("odd", (value) => value.length % 2 === 1)),
    [
      "odd: it runs a function",
    ],
  );
  // A map that reads the value and words every value the same is
  // portable: Zod's own for an integer says "received number".
  assertEquals(reasons(z.int()), []);
});
