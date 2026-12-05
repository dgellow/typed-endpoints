import { assertEquals, assertThrows } from "@std/assert";
import { z } from "zod";

import { jsonSchemaOf } from "../tsgen/extract.ts";
import { checkProgram } from "../tsgen/check_program.ts";
import { renderFastApi } from "../python/fastapi.ts";
import { renderAxum } from "../rust/axum.ts";
import { CHECKS, checksOf } from "./checks.ts";
import type { Contract } from "./index.ts";

/** Whether extraction states a schema's checks besides its keywords. */
const stated = (schema: z.ZodType) => CHECKS in jsonSchemaOf(schema, "input");

Deno.test("checks: rows the keywords state are not written again", () => {
  assertEquals(stated(z.string().min(1).max(40)), false);
  assertEquals(stated(z.int().min(0)), false);
  assertEquals(stated(z.uuid()), false);
  assertEquals(stated(z.email()), false);
  assertEquals(stated(z.string().regex(/^a+$/)), false);
  assertEquals(stated(z.array(z.string()).max(3)), false);
});

Deno.test("checks: rows the keywords lose are written", () => {
  // The order, which decides the order of the issues and the list cap.
  assertEquals(stated(z.string().max(2).min(5)), true);
  // Which check it is: `length()` is two keywords and one check.
  assertEquals(stated(z.string().length(2)), true);
  assertEquals(stated(z.string().min(1, { abort: true })), true);
  assertEquals(stated(z.string().regex(/^a$/m)), true);
  assertEquals(stated(z.string().min(1, "Required")), true);
  assertEquals(stated(z.int32()), true);
  assertEquals(stated(z.url()), true);
});

Deno.test("checks: a node without rows reads as the rows Zod has", () => {
  for (
    const schema of [
      z.string().min(1).max(40),
      z.int().min(0).max(10),
      z.number().gt(0).multipleOf(0.5),
      z.uuid(),
      z.iso.datetime(),
      z.array(z.string()).min(1).max(3),
    ]
  ) {
    const document = jsonSchemaOf(schema, "input");
    assertEquals(CHECKS in document, false);
    assertEquals(checksOf(document), checkProgram(schema));
  }
});

Deno.test("checks: a server is not generated with checks it cannot run, unless told", () => {
  const contract: Contract = {
    version: 1,
    operations: [{
      operationId: "create",
      method: "POST",
      path: "/notes",
      pathParams: [],
      body: jsonSchemaOf(
        z.object({
          site: z.url(),
          even: z.string().refine((text) => text.length % 2 === 0),
          title: z.string().max(3),
        }),
        "input",
      ),
    }],
  };
  const refusal = [
    "The contract has checks a generated server cannot run:",
    "  create body at /properties/site: url, Zod checks it with a function",
    "  create body at /properties/even: custom, it runs a function",
    'Change them, or pass `unportableChecks: "ignore"` to accept what they would refuse.',
  ].join("\n");
  for (const render of [renderFastApi, renderAxum]) {
    assertThrows(() => render(contract), Error, refusal);
    // Told to, it leaves them out and runs the others.
    const module = render(contract, { unportableChecks: "ignore" });
    assertEquals(module.includes("<=3 characters"), true);
    assertEquals(module.includes("Invalid URL"), false);
  }
});
