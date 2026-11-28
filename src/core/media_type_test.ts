import { assertEquals } from "@std/assert";
import { isJsonMediaType } from "./media_type.ts";

Deno.test("isJsonMediaType: application/json and the +json suffix", () => {
  const json = [
    "application/json",
    "application/json; charset=utf-8",
    "application/json;charset=utf-8",
    "Application/JSON",
    "application/problem+json",
    "application/vnd.api+json",
    "application/vnd.a.b+ld+json; profile=x",
  ];
  const other = [
    "",
    "json",
    "text/json",
    "text/plain",
    "application/jsonx",
    "application/json5",
    "application/x-json-stream",
    "application/problem+xml",
    "application/ json",
    "application /json",
    "application/vnd json",
    "application/vnd(1)+json",
  ];
  for (const type of json) assertEquals(isJsonMediaType(type), true, type);
  for (const type of other) assertEquals(isJsonMediaType(type), false, type);
});
