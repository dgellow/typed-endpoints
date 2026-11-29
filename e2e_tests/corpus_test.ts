/**
 * The adversarial corpus (`e2e_tests/corpus/cases.ts`), where no tool of
 * another language is needed: what each generator throws, and whether the
 * types it writes depend on the order of the operations.
 *
 * `./scripts/test-python` and `./scripts/test-rust` run the corpus through
 * ruff, pyright, rustfmt and clippy.
 */

import { assertEquals, assertNotEquals } from "@std/assert";
import {
  ANSWER_CASES,
  CASES,
  MUTUAL_RECURSION,
  TARGETS,
} from "./corpus/cases.ts";
import { expected, generate, judge } from "./corpus/judge.ts";
import { judgeAnswers, typescriptAnswers } from "./corpus/answers.ts";
import type { Target } from "./corpus/cases.ts";

Deno.test("corpus: every case has a distinct file name", () => {
  const names = CASES.map((item) => item.name);
  assertEquals(new Set(names).size, names.length);
  for (const name of names) assertEquals(/^[a-z][a-z0-9_]*$/.test(name), true);
});

Deno.test("corpus: a generator throws where a case says it does, and only there", () => {
  const wrong: string[] = [];
  for (const item of CASES) {
    for (const target of TARGETS) {
      const known = expected(item, target);
      const result = generate(item, target);
      if ("throws" in result || known?.throws !== undefined) {
        const difference = judge(
          known,
          "throws" in result
            ? { throws: result.throws, codes: [] }
            : { codes: known?.codes ?? [] },
        );
        if (difference) wrong.push(`${item.name} (${target}): ${difference}`);
      }
    }
  }
  assertEquals(wrong, []);
});

/**
 * The members of each struct or class a module defines, with their types:
 * what the module's API says. A Python annotation in quotes (a forward
 * reference) is the same type as without them.
 */
function members(target: Target, text: string): Record<string, string> {
  const found: Record<string, string> = {};
  let owner: string | undefined;
  for (const line of text.split("\n")) {
    const opened = target === "axum" || target === "rust-client"
      ? /^pub struct (\w+) \{$/.exec(line)
      : /^class (\w+)\(/.exec(line);
    if (opened) {
      owner = opened[1];
      continue;
    }
    if (owner === undefined) continue;
    if (/^\S/.test(line)) {
      owner = undefined;
      continue;
    }
    const member = target === "axum" || target === "rust-client"
      ? /^ {4}pub (\w+): (.*),$/.exec(line)
      : /^ {4}(\w+): ([^=]*?)(?: = .*)?$/.exec(line);
    if (member) {
      found[`${owner}.${member[1]}`] = member[2].replaceAll('"', "");
    }
  }
  return found;
}

Deno.test("corpus: the types do not depend on the order of the operations", () => {
  const forward = { version: 1 as const, operations: MUTUAL_RECURSION };
  const backward = {
    version: 1 as const,
    operations: [...MUTUAL_RECURSION].reverse(),
  };
  for (const target of TARGETS) {
    const item = (contract: typeof forward) => ({
      name: "mutual_recursion",
      why: "",
      contract,
    });
    const one = generate(item(forward), target);
    const other = generate(item(backward), target);
    if ("throws" in one || "throws" in other) {
      throw new Error(`${target} throws on mutual recursion`);
    }
    const a = members(target, one.text);
    const b = members(target, other.text);
    // Both orders define Alpha.beta and Beta.alpha.
    assertEquals(Object.keys(a).sort(), Object.keys(b).sort(), target);
    assertEquals(Object.keys(a).length > 0, true, target);
    if (target === "axum" || target === "rust-client") {
      // Known (SAM-1011): the reference that closes the cycle in the walk
      // is the one boxed, so the order decides which field is a `Box`.
      // Once this fails, SAM-1011 is fixed: assert equality here too.
      assertNotEquals(a, b, target);
      assertEquals(a["Alpha.beta"], "Option<Beta>", target);
      assertEquals(b["Alpha.beta"], "Option<Box<Beta>>", target);
    } else {
      assertEquals(a, b, target);
    }
  }
});

Deno.test("corpus: a string with two patterns is a string", () => {
  const item = CASES.find((each) => each.name === "strings_with_two_patterns")!;
  for (const target of TARGETS) {
    const result = generate(item, target);
    if ("throws" in result) throw new Error(`${target}: ${result.throws}`);
    const types = members(target, result.text);
    const owner = Object.keys(types).find((key) => key.endsWith(".twice"))!
      .split(".")[0];
    // Known (SAM-1009): JSON Schema writes the patterns as an `allOf`,
    // which the generators read as any value. Once this fails, SAM-1009
    // is fixed: assert `str` and `String` here.
    const any = target === "axum" || target === "rust-client" ? "Value" : "Any";
    assertEquals(types[`${owner}.twice`], any, target);
    assertEquals(types[`${owner}.ends`], any, target);
  }
});

Deno.test("corpus: a known failure holds only as long as it fails the way it records", () => {
  const known = { issue: "SAM-1", codes: ["E0428"] };
  assertEquals(judge(undefined, { codes: [] }), undefined);
  assertEquals(judge(known, { codes: ["E0428"] }), undefined);
  // Fixed: the entry has to go.
  assertEquals(
    judge(known, { codes: [] }),
    "expected (SAM-1) to fail with E0428; passes",
  );
  // Fails in another way too.
  assertEquals(
    judge(known, { codes: ["E0428", "rustfmt"] }),
    "expected (SAM-1) to fail with E0428; fails: E0428, rustfmt",
  );
  assertEquals(
    judge(undefined, { throws: "boom", codes: [] }),
    "expected to pass; throws: boom",
  );
  assertEquals(
    judge({ issue: "SAM-2", throws: "named" }, {
      throws: "Two schemas are named X",
      codes: [],
    }),
    undefined,
  );
});

Deno.test("corpus: answers agree as values, and a known difference holds only where it records", () => {
  const refused = { status: 400, body: { in: "body", issues: [] } };
  const accepted = { status: 204, body: null };
  // The order of an object's members is not part of the answer.
  assertEquals(
    judgeAnswers(undefined, [refused], [{
      status: 400,
      body: { issues: [], in: "body" },
    }]),
    undefined,
  );
  assertEquals(
    judgeAnswers({ issue: "SAM-1", differ: [1] }, [refused, refused], [
      refused,
      accepted,
    ]),
    undefined,
  );
  // Fixed, or different elsewhere: the record has to change.
  assertEquals(
    judgeAnswers({ issue: "SAM-1", differ: [1] }, [refused, refused], [
      refused,
      refused,
    ])?.split("\n")[0],
    "expected (SAM-1) to differ at 1; differs at none",
  );
});

Deno.test("corpus: the TypeScript handlers refuse a request that breaks a check, and accept the others", async () => {
  // Each answer case pairs requests that pass with requests that break
  // one check: a request a case means to refuse that Zod accepts would
  // test nothing.
  for (const item of ANSWER_CASES) {
    const answers = await typescriptAnswers(item);
    assertEquals(
      answers.every((answer) => answer.status === 204 || answer.status === 400),
      true,
      item.name,
    );
    assertEquals(answers.some((answer) => answer.status === 204), true);
    assertEquals(answers.some((answer) => answer.status === 400), true);
  }
});

/** The types a module defines at its top level, in order. */
function typeNames(target: Target, text: string): string[] {
  const pattern = target === "axum" || target === "rust-client"
    ? /^pub (?:struct|enum|type) (\w+)/gm
    : /^(?:class|type) (\w+)/gm;
  return [...text.matchAll(pattern)].map((match) => match[1]);
}

Deno.test("corpus: a schema keeps its id; what a generator makes up yields to it", () => {
  const item = CASES.find((each) =>
    each.name === "synthesised_names_meet_schema_names"
  )!;
  const names = (target: Target) => {
    const result = generate(item, target);
    if ("throws" in result) throw new Error(result.throws);
    return typeNames(target, result.text);
  };
  // The schemas are SearchResult and SearchError; the handler's result
  // (Python) and the error enum (Rust) take the next name.
  for (const target of ["fastapi", "python-client"] as const) {
    assertEquals(
      names(target).filter((name) => name.startsWith("Search")),
      ["SearchResult", "SearchError", "SearchResult2"],
      target,
    );
  }
  for (const target of ["axum", "rust-client"] as const) {
    assertEquals(
      names(target).filter((name) => name.startsWith("Search")),
      ["SearchResult", "SearchError", "SearchError2"],
      target,
    );
  }
});

Deno.test("corpus: a schema whose id the language has a use for gets the next name", () => {
  const item = CASES.find((each) => each.name === "schemas_named_as_imports")!;
  const ids = ["BaseModel", "Field", "Any"];
  const rust = ["Option", "String", "Box", "Vec", "Value"];
  for (const target of TARGETS) {
    const result = generate(item, target);
    if ("throws" in result) throw new Error(result.throws);
    const defined = new Set(typeNames(target, result.text));
    const python = target === "fastapi" || target === "python-client";
    // What Python imports is taken in Python; what Rust has, in Rust.
    for (const id of ids) {
      assertEquals(
        defined.has(python ? `${id}2` : id),
        true,
        `${target} ${id}`,
      );
    }
    for (const id of rust) {
      assertEquals(
        defined.has(python ? id : `${id}2`),
        true,
        `${target} ${id}`,
      );
    }
  }
  // A module forbids what it imports: the FastAPI module has `Request`,
  // the client does not.
  const request = (target: Target) => {
    const result = generate(item, target);
    if ("throws" in result) throw new Error(result.throws);
    return typeNames(target, result.text).filter((name) =>
      name.startsWith("Request")
    );
  };
  assertEquals(request("fastapi"), ["Request2"]);
  assertEquals(request("python-client"), ["Request"]);
});

Deno.test("corpus: one id with a default on both sides is two Python classes, one Rust type", () => {
  const item = CASES.find((each) =>
    each.name === "named_schema_with_default_on_both_sides"
  )!;
  const names = (target: Target) => {
    const result = generate(item, target);
    if ("throws" in result) throw new Error(result.throws);
    return typeNames(target, result.text).filter((name) =>
      name.startsWith("Settings")
    );
  };
  // As Pydantic names the two modes of a model; a Rust type is checked
  // by the runtime against each side.
  assertEquals(names("fastapi"), [
    "SettingsInput",
    "SettingsOutput",
    "SettingsUpdateResult",
  ]);
  // The client names a result only for declared answers besides it.
  assertEquals(names("python-client"), ["SettingsInput", "SettingsOutput"]);
  assertEquals(names("axum"), ["Settings"]);
  assertEquals(names("rust-client"), ["Settings"]);
});
