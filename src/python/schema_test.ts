/**
 * A contract's schema as a Python dict.
 *
 * These tests compare text. That the dict is what the generated module's
 * checker reads is established by `./scripts/test-python`.
 */

import { assertEquals } from "@std/assert";
import { z } from "zod";

import type { JsonSchema } from "../contract/index.ts";
import { jsonSchemaOf } from "../contract/schema.ts";
import { PythonModels } from "./models.ts";
import { CheckLists, schemaLiteral } from "./schema.ts";

/**
 * The dict of the JSON Schema a contract carries for a request part, and
 * the lists of checks it names.
 */
function literal(
  schema: z.ZodType | JsonSchema,
  models = new PythonModels(),
): { readonly dict: string; readonly lists: string[] } {
  const checks = new CheckLists();
  const dict = schemaLiteral(
    schema instanceof z.ZodType ? jsonSchemaOf(schema, "input") : schema,
    models,
    { checks },
  );
  return { dict, lists: checks.definitions() };
}

Deno.test("python schema: a schema is the contract's, without its dialect", () => {
  // The checks are a list of the module, named.
  assertEquals(
    literal(z.object({ title: z.string().min(1), pinned: z.boolean() })),
    {
      dict:
        '{"type": "object", "properties": {"title": {"type": "string", "minLength": 1, ' +
        '"x-checks": _CHECKS_1}, "pinned": {"type": "boolean"}}, ' +
        '"required": ["title", "pinned"]}',
      lists: [
        "_CHECKS_1: list[_Check] = [",
        "    {",
        '        "check": "min_length",',
        '        "minimum": 1,',
        '        "message": {',
        '            "string": "Too small: expected string to have >=1 characters",',
        '            "array": "Too small: expected array to have >=1 items",',
        "        },",
        "    }",
        "]",
      ],
    },
  );
  // What JSON writes otherwise than Python.
  assertEquals(
    literal(z.object({ note: z.string().nullable().default(null) }).strict())
      .dict,
    '{"type": "object", "properties": {"note": {"default": None, "type": ' +
      '["string", "null"]}}, "additionalProperties": False}',
  );
});

Deno.test("python schema: a member named as a keyword is a member", () => {
  // `pattern` and `$schema` are names of members here, not keywords.
  assertEquals(
    literal(z.object({ pattern: z.string(), $schema: z.number() })).dict,
    '{"type": "object", "properties": {"pattern": {"type": "string"}, ' +
      '"$schema": {"type": "number"}}, "required": ["pattern", "$schema"]}',
  );
});

Deno.test("python schema: a pattern is JavaScript's, short in place and long by name", () => {
  const models = new PythonModels();
  const schema = z.object({ code: z.string().regex(/^\d+$/), id: z.uuid() });
  // The keyword and the check share the text: a constant once.
  const { dict, lists } = literal(schema, models);
  assertEquals(
    dict,
    '{"type": "object", "properties": {"code": {"type": "string", "pattern": r"^\\d+$", ' +
      '"x-checks": _CHECKS_1}, ' +
      '"id": {"type": "string", "format": "uuid", "pattern": _UUID_PATTERN, ' +
      '"x-checks": _CHECKS_2}}, "required": ["code", "id"]}',
  );
  assertEquals(lists.includes('        "pattern": _UUID_PATTERN,'), true);
  // The models define the constant, and a model with that pattern uses it.
  const source = models.render().join("\n");
  assertEquals(source.includes("\n_UUID_PATTERN = (\n"), true);
});

Deno.test("python schema: a union told apart by one member names it", () => {
  const shape = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("circle"), radius: z.number() }),
    z.object({ kind: z.literal("rect"), width: z.number() }),
  ]);
  const text = literal(z.object({ shape })).dict;
  assertEquals(
    text.includes('"discriminator": {"propertyName": "kind"}'),
    true,
    text,
  );
  // A union that no member decides has none.
  const loose =
    literal(z.object({ loose: z.union([z.string(), z.number()]) })).dict;
  assertEquals(loose.includes("discriminator"), false, loose);
});

Deno.test("python schema: a schema that refers to itself keeps its references", () => {
  const tree: z.ZodType = z.object({
    name: z.string(),
    get children() {
      return z.array(tree);
    },
  });
  assertEquals(
    literal(tree).dict,
    '{"type": "object", "properties": {"name": {"type": "string"}, "children": ' +
      '{"type": "array", "items": {"$ref": "#"}}}, "required": ["name", "children"]}',
  );
});

Deno.test("python schema: a contract written by hand has the checks its keywords state", () => {
  // No `x-checks`: an integer is a safe integer, a bound is the schema's
  // own, and the parts of an `allOf` that only constrain have no checks of
  // their own: the string has theirs.
  const { dict, lists } = literal({
    type: "object",
    properties: {
      n: { type: "integer", minimum: 1 },
      s: { type: "string", allOf: [{ pattern: "a" }, { pattern: "b" }] },
    },
  });
  assertEquals(
    dict,
    '{"type": "object", "properties": {"n": {"type": "integer", "minimum": 1, ' +
      '"x-checks": _CHECKS_1}, "s": {"type": "string", ' +
      '"allOf": [{"pattern": "a"}, {"pattern": "b"}], "x-checks": _CHECKS_2}}}',
  );
  assertEquals(
    lists.filter((line) => /"(check|message)"/.test(line)),
    [
      '        "check": "number_format",',
      '        "check": "greater_than",',
      '        "message": "Too small: expected number to be >=1",',
      '        "check": "pattern",',
      '        "message": "Invalid string: must match pattern /a/",',
      '        "check": "pattern",',
      '        "message": "Invalid string: must match pattern /b/",',
    ],
  );
});

Deno.test("python schema: a check no runtime can run is not written", () => {
  const { dict, lists } = literal(
    z.object({ site: z.url(), word: z.string().trim() }),
  );
  assertEquals(dict.includes("x-checks"), false, dict);
  assertEquals(lists, []);
});
