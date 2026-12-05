import { assertEquals } from "@std/assert";

import { caseless, withoutCase } from "./caseless.ts";

/**
 * Patterns whose rewrite is checked against JavaScript's `i` on every
 * code unit, and on strings of two.
 */
const PATTERNS = [
  "s",
  "k",
  "é",
  "ß",
  "µ",
  "ÿ",
  "Σ",
  "ı",
  "\\u0130",
  "\\x41",
  "\\u212a",
  "\\p",
  "\\.",
  "\\w",
  "\\W",
  "\\bk\\b",
  "[a-z]",
  "[^a-z]",
  "[\\w-]",
  "[\\s\\S]",
  "[k-m]",
  "[^K]",
  "[A-Fx-z0-9]",
  "[ς]",
  "[a-\\d]",
  "[\\b]",
  "[]",
  "[^]",
  "[\\]a]",
  "^ab?c{2}$",
  "(?<word>a)b",
  "(?<=x)y(?!z)",
  "(?:ab|cd)+",
  "\\cJ",
  "\\0",
];

for (const source of PATTERNS) {
  Deno.test(`caseless: /${source}/ matches as /${source}/i`, () => {
    const rewritten = caseless(source);
    if (rewritten === undefined) throw new Error("no rewrite");
    const folded = new RegExp(source, "i");
    const plain = new RegExp(rewritten);
    const differ: string[] = [];
    const tries = (text: string) => {
      if (folded.test(text) !== plain.test(text)) differ.push(text);
    };
    for (let unit = 0; unit <= 0xffff; unit++) {
      const char = String.fromCharCode(unit);
      tries(char);
      tries(`${char}${char}`);
    }
    for (
      const text of ["abcc", "ABCC", "Ab", "aB", "cdAB", "xY", "XYz", "K", "K"]
    ) {
      tries(text);
    }
    assertEquals(differ.slice(0, 5), [], rewritten);
  });
}

Deno.test("caseless: a backreference has no rewrite", () => {
  assertEquals(caseless("(a)\\1"), undefined);
  assertEquals(caseless("(?<x>a)\\k<x>"), undefined);
  // Without a named group, \k is a k.
  assertEquals(caseless("\\k"), "[Kk]");
});

Deno.test("caseless: a pattern without letters is kept as written", () => {
  assertEquals(caseless("^[0-9]{2}\\.\\d+$"), "^[0-9]{2}\\.\\d+$");
  assertEquals(withoutCase("a", "ms"), { source: "a", flags: "ms" });
  assertEquals(withoutCase("a", "im"), { source: "[Aa]", flags: "m" });
});
