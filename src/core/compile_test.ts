import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { z } from "zod";
import { compileSchema } from "./compile.ts";
import { hasDependentRules } from "./dependent.ts";
import { arbitrary } from "./arbitrary.ts";
import { ANSWER_CASES } from "../../e2e_tests/corpus/cases.ts";

/**
 * Assert exact behavioral parity between `compileSchema(schema)(input)` and
 * `schema.safeParse(input)`: success flag, deep value, key order, frozen state,
 * prototype, and exact `error.issues` on rejection.
 */
function assertParity<T extends z.ZodType>(
  schema: T,
  input: unknown,
  label = "",
): void {
  const fast = compileSchema(schema);
  const expected = schema.safeParse(input);
  const actual = fast(input);
  assertEquals(actual.success, expected.success, `${label}: success mismatch`);
  if (expected.success && actual.success) {
    assertEquals(actual.data, expected.data, `${label}: data mismatch`);
    if (
      expected.data !== null && typeof expected.data === "object" &&
      actual.data !== null && typeof actual.data === "object"
    ) {
      assertStrictEquals(
        Object.getPrototypeOf(actual.data),
        Object.getPrototypeOf(expected.data),
        `${label}: prototype mismatch`,
      );
      assertStrictEquals(
        Object.isFrozen(actual.data),
        Object.isFrozen(expected.data),
        `${label}: frozen state mismatch`,
      );
      assertEquals(
        Reflect.ownKeys(actual.data),
        Reflect.ownKeys(expected.data),
        `${label}: own key order mismatch`,
      );
    }
  } else if (!expected.success && !actual.success) {
    assertEquals(
      actual.error.issues,
      expected.error.issues,
      `${label}: error.issues mismatch`,
    );
  }
}

// =============================================================================
// 1. Adversarial Corpus Parity (`e2e_tests/corpus/cases.ts`)
// =============================================================================

Deno.test("compileSchema: exact parity on all corpus ANSWER_CASES", () => {
  for (const item of ANSWER_CASES) {
    for (let i = 0; i < item.requests.length; i++) {
      assertParity(item.body, item.requests[i], `${item.name}[${i}]`);
    }
  }
});

Deno.test("compileSchema: mutual ES getter recursion (Alpha <-> Beta)", () => {
  // deno-lint-ignore no-explicit-any
  const Alpha: z.ZodType<any> = z.object({
    name: z.string(),
    get beta() {
      return Beta.optional();
    },
  });
  // deno-lint-ignore no-explicit-any
  const Beta: z.ZodType<any> = z.object({
    count: z.number().int(),
    get alpha() {
      return Alpha.optional();
    },
  });

  const valid = {
    name: "a0",
    extra: "strip-me",
    beta: {
      count: 1,
      alpha: { name: "a1", beta: { count: 2 } },
    },
  };
  assertParity(Alpha, valid, "mutual valid");
  assertParity(Beta, valid.beta, "mutual beta valid");
  assertParity(Alpha, { name: "a0", beta: { count: 1.5 } }, "mutual invalid");
});

Deno.test("compileSchema: recursion through list getter + extend", () => {
  // deno-lint-ignore no-explicit-any
  const Body: z.ZodType<any> = z.object({
    name: z.string(),
    get children() {
      return z.array(Body).optional();
    },
  });
  const Entity = (Body as unknown as z.ZodObject).extend({ id: z.string() });
  assertParity(Entity, {
    id: "root",
    name: "r",
    children: [{ name: "c1", children: [{ name: "c2", extra: 1 }] }],
  });
  assertParity(Entity, { id: "root", name: "r", children: [{ name: 42 }] });
});

// =============================================================================
// 2. BAILOUT vs INVALID, Deep Nesting, Cycles, & Private Sentinels
// =============================================================================

Deno.test("compileSchema: deep valid JSON (> MAX_RUNTIME_DEPTH) inside union and catch does not corrupt data", () => {
  // deno-lint-ignore no-explicit-any
  const NodeA: z.ZodType<any> = z.object({
    name: z.string(),
    tag: z.literal("A"),
    get next() {
      return NodeA.optional();
    },
  });
  const FallbackB = z.object({ name: z.string() });
  const UnionSchema = z.union([NodeA, FallbackB]);
  const CatchSchema = NodeA.catch({ name: "fallback", tag: "A" });

  let deep: Record<string, unknown> = { name: "leaf", tag: "A" };
  for (let i = 0; i < 72; i++) {
    deep = { name: `n${i}`, tag: "A", next: deep };
  }

  assertParity(UnionSchema, deep, "deep union");
  assertParity(CatchSchema, deep, "deep catch");
  const res = compileSchema(UnionSchema)(deep);
  assert(res.success);
  assertEquals((res.data as Record<string, unknown>).tag, "A");
  assert("next" in (res.data as Record<string, unknown>));
});

Deno.test("compileSchema: binary cyclic JS object bails out in O(d) without hanging", () => {
  // deno-lint-ignore no-explicit-any
  const Tree: z.ZodType<any> = z.object({
    val: z.number(),
    get left() {
      return Tree.optional();
    },
    get right() {
      return Tree.optional();
    },
  });

  // deno-lint-ignore no-explicit-any
  const cyclic: any = { val: 1 };
  cyclic.left = cyclic;
  cyclic.right = cyclic;

  const t0 = performance.now();
  const fast = compileSchema(Tree);
  const res = fast(cyclic);
  const elapsedMs = performance.now() - t0;

  assert(elapsedMs < 200, `cyclic object took too long: ${elapsedMs}ms`);
  assert(res.success);
  assertStrictEquals(res.data.val, 1);
  assertStrictEquals(res.data.left, res.data);
  assertStrictEquals(res.data.right, res.data);
});

Deno.test("compileSchema: shared acyclic DAG does not falsely bail out", () => {
  // deno-lint-ignore no-explicit-any
  const Tree: z.ZodType<any> = z.object({
    val: z.number(),
    get left() {
      return Tree.optional();
    },
    get right() {
      return Tree.optional();
    },
  });
  let fallbackCalls = 0;
  const origSafeParse = Tree.safeParse.bind(Tree);
  Tree.safeParse = ((...args: Parameters<typeof Tree.safeParse>) => {
    fallbackCalls++;
    return origSafeParse(...args);
  }) as typeof Tree.safeParse;

  const sharedLeaf = { val: 2 };
  const dag = { val: 1, left: sharedLeaf, right: sharedLeaf };
  const fast = compileSchema(Tree);
  const res = fast(dag);
  assert(res.success);
  assertEquals(res.data, { val: 1, left: { val: 2 }, right: { val: 2 } });
  assertEquals(fallbackCalls, 0, "DAG should stay on compiled fast path");
});

Deno.test("compileSchema: private sentinels cannot be forged by z.INVALID", () => {
  const S = z.union([z.symbol(), z.any().transform(() => "wrong")]);
  assertParity(S, z.INVALID, "z.INVALID");
  const res = compileSchema(S)(z.INVALID);
  assert(res.success);
  assertStrictEquals(res.data, z.INVALID);
});

// =============================================================================
// 3. String Formats & Substring Checks
// =============================================================================

Deno.test("compileSchema: includes, startsWith, endsWith, lowercase, uppercase parity", () => {
  // Non-integer position regex bug trap:
  assertParity(
    z.string().includes("a", { position: 20.5 }),
    "x{20.5,}a",
    "includes float pos",
  );
  // Newline inside includes with position inside union:
  assertParity(
    z.union([
      z.string().includes("b", { position: 2 }).transform(() => 1),
      z.string().transform(() => 2),
    ]),
    "a\nb",
    "includes newline in union",
  );
  // Empty suffix endsWith(""):
  assertParity(z.string().endsWith(""), "hello", "endsWith empty");
  assertParity(z.string().endsWith(""), "", "endsWith empty on empty");
  assertParity(z.string().startsWith("ab"), "abc", "startsWith ok");
  assertParity(z.string().startsWith("ab"), "ax", "startsWith fail");
  assertParity(z.string().endsWith("bc"), "abc", "endsWith ok");
  assertParity(z.string().endsWith("bc"), "ab", "endsWith fail");

  // Zod ASCII uppercase/lowercase pattern parity on non-ASCII letters:
  assertParity(
    z.union([
      z.string().uppercase().transform(() => 1),
      z.string().transform(() => 2),
    ]),
    "ß",
    "uppercase eszett",
  );
  assertParity(
    z.union([
      z.string().lowercase().transform(() => 1),
      z.string().transform(() => 2),
    ]),
    "É",
    "lowercase E-acute",
  );
});

Deno.test("compileSchema: url trimming/normalization & custom stringFormat precedence", () => {
  // URL trim + subsequent min_length check:
  assertParity(z.url().min(12), "   http://a.b   ", "url trim then min");
  assertParity(
    z.url(),
    "  https://example.com/a\tb\nc  ",
    "url tab/newline strip",
  );
  assertParity(
    z.url({ normalize: true, hostname: /^example\.com$/, protocol: /^https$/ }),
    "https://example.com/path",
    "url normalize ok",
  );
  assertParity(
    z.url({ hostname: /^example\.com$/ }),
    "https://other.test/path",
    "url hostname fail",
  );

  // Custom stringFormat predicate takes precedence over `pattern`:
  const CorpEmail = z.stringFormat(
    "email",
    (s) => s.endsWith("@corp.test"),
    { pattern: /^.+$/ } as never,
  );
  assertParity(CorpEmail, "a@other.test", "custom format rejects");
  assertParity(CorpEmail, "a@corp.test", "custom format accepts");

  // Built-in runtime & pattern formats:
  assertParity(z.email(), "sam@example.com");
  assertParity(z.email(), "not-email");
  assertParity(z.uuid(), "550e8400-e29b-41d4-a716-446655440000");
  assertParity(z.uuid(), "not-a-uuid");
  assertParity(z.base64(), "SGVsbG8=");
  assertParity(z.base64(), "not!base64!");
  assertParity(z.base64url(), "SGVsbG8");
  assertParity(z.ipv4(), "192.168.1.1");
  assertParity(z.ipv6(), "::1");
  assertParity(z.ipv6(), "999::1::2");
  assertParity(z.iso.datetime(), "2026-12-29T10:00:00Z");
  assertParity(z.iso.datetime(), "2026-99-99");
});

Deno.test("compileSchema: codePointLength parity on surrogate pairs / emoji", () => {
  const S = z.object({
    min2: z.string().min(2),
    max2: z.string().max(2),
    eq2: z.string().length(2),
  });
  assertParity(S, { min2: "😀😀", max2: "😀😀", eq2: "😀😀" }, "2 emoji ok");
  assertParity(
    S,
    { min2: "😀", max2: "😀😀", eq2: "😀😀" },
    "1 emoji fails min2",
  );
  assertParity(
    S,
    { min2: "😀😀", max2: "😀😀😀", eq2: "😀😀" },
    "3 emoji fails max2",
  );
});

// =============================================================================
// 4. Discriminated Unions, Implicit Tagged Unions, XOR, & Intersections
// =============================================================================

Deno.test("compileSchema: z.discriminatedUnion compiles onto fast path (not blocked by inclusive=false)", () => {
  const DU = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("a"), v: z.string() }),
    z.object({ kind: z.literal("b"), n: z.number() }),
  ]);

  let fallbackCalls = 0;
  const orig = DU.safeParse.bind(DU);
  DU.safeParse = ((...args: Parameters<typeof DU.safeParse>) => {
    fallbackCalls++;
    return orig(...args);
  }) as typeof DU.safeParse;

  const fast = compileSchema(DU);
  const a = fast({ kind: "a", v: "hi", extra: 1 });
  const b = fast({ kind: "b", n: 42 });
  assert(a.success && b.success);
  assertEquals(a.data, { kind: "a", v: "hi" });
  assertEquals(b.data, { kind: "b", n: 42 });
  assertEquals(fallbackCalls, 0, "discriminatedUnion must hit compiled path");

  // Non-object / array / unknown discriminator inputs:
  assertParity(DU, null);
  assertParity(DU, "a");
  assertParity(DU, ["a"]);
  assertParity(DU, { kind: "c" });

  // Optional/defaulted undefined discriminator collision across two arms:
  const OptDU = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("a").optional(), x: z.string() }),
    z.object({ kind: z.literal("b").optional(), y: z.number() }),
  ]);
  assertParity(OptDU, { kind: "a", x: "ok" }, "opt DU arm a");
  assertParity(OptDU, { kind: "b", y: 1 }, "opt DU arm b");
  assertParity(OptDU, { x: "ok" }, "opt DU collided undefined");
});

Deno.test("compileSchema: implicit tagged z.union soundness & trailing z.preprocess", () => {
  // 1. `.catch("a")` on discriminator MUST NOT be bypassed by implicit dispatch:
  const CatchArm = z.union([
    z.object({ type: z.literal("a").catch("a"), x: z.string() }),
    z.object({ type: z.literal("b"), x: z.string() }),
  ]);
  assertParity(CatchArm, { type: "b", x: "hi" }, "catch arm parity");
  const catchRes = compileSchema(CatchArm)({ type: "b", x: "hi" });
  assert(catchRes.success);
  assertEquals(catchRes.data, { type: "a", x: "hi" });

  // 2. Throwing transform in arm 0 MUST NOT be skipped when v.type === "b":
  const ThrowArm = z.union([
    z.object({
      x: z.string().transform(() => {
        throw new Error("boom");
      }),
      type: z.literal("a"),
    }),
    z.object({ x: z.string(), type: z.literal("b") }),
  ]);
  assertThrows(
    () => compileSchema(ThrowArm)({ x: "hi", type: "b" }),
    Error,
    "boom",
  );

  // 3. Trailing z.preprocess (like Rathaus DocumentBlockSchema / ToggleBlockSchema):
  interface Block {
    type: "heading" | "prose" | "toggle";
    text: string;
    children?: Block[];
  }
  const Heading = z.object({ type: z.literal("heading"), text: z.string() });
  const Prose = z.object({ type: z.literal("prose"), text: z.string() });
  const RawToggle: z.ZodType<Block> = z.object({
    type: z.literal("toggle"),
    text: z.string(),
    children: z.array(z.lazy(() => BlockSchema)).default([]),
  });
  const Toggle = z.preprocess((raw) => {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      if (obj.legacyToggle === true) {
        return { type: "toggle", text: String(obj.body ?? ""), children: [] };
      }
    }
    return raw;
  }, RawToggle);
  const BlockSchema: z.ZodType<Block> = z.union([Heading, Prose, Toggle]);

  assertParity(BlockSchema, { type: "heading", text: "H1" }, "heading");
  assertParity(
    BlockSchema,
    {
      type: "toggle",
      text: "T",
      children: [{ type: "prose", text: "inner" }],
    },
    "nested toggle",
  );
  // Legacy input without `type: "toggle"` falls back to safeParse and succeeds!
  assertParity(
    BlockSchema,
    { legacyToggle: true, body: "migrated" },
    "legacy preprocess fallback",
  );
  assertParity(BlockSchema, ["not", "an", "object"], "array rejected");

  // 4. Exclusive union z.xor:
  const Xor = z.xor([
    z.object({ a: z.string() }),
    z.object({ b: z.string() }),
  ]);
  assertParity(Xor, { a: "1" }, "xor left");
  assertParity(Xor, { b: "2" }, "xor right");
  assertParity(Xor, { a: "1", b: "2" }, "xor both rejected");
});

Deno.test("compileSchema: z.intersection unmergable throw & strictObject key reconciliation", () => {
  // 1. Unmergable intersection throws even inside z.union:
  const Bad = z.intersection(
    z.object({ a: z.string() }),
    z.object({ a: z.string().transform((s) => s.toUpperCase()) }),
  );
  const WithFallback = z.union([Bad, z.object({ a: z.string() })]);
  assertThrows(
    () => compileSchema(WithFallback)({ a: "hello" }),
    Error,
    "Unmergable intersection",
  );

  // 2. strictObject x strictObject reconciles keys inside z.union:
  const Both = z.intersection(
    z.strictObject({ a: z.string() }),
    z.strictObject({ b: z.number() }),
  );
  const UnionStrict = z.union([Both, z.object({ a: z.string() })]);
  assertParity(UnionStrict, { a: "x", b: 1 }, "strict intersection in union");
  const r = compileSchema(UnionStrict)({ a: "x", b: 1 });
  assert(r.success);
  assertEquals(r.data, { a: "x", b: 1 });
});

// =============================================================================
// 5. Records, Tuples, Defaults, ExactOptional, Wrappers, Checks & Getters
// =============================================================================

Deno.test("compileSchema: z.record __proto__ pollution guard & looseRecord symbols", () => {
  // Exhaustive record transforming key to "__proto__":
  const ProtoRec = z.record(
    z.literal("safe").transform(() => "__proto__"),
    z.object({ admin: z.boolean() }),
  );
  assertParity(ProtoRec, { safe: { admin: true } }, "exhaustive __proto__");
  const res = compileSchema(ProtoRec)({ safe: { admin: true } });
  assert(res.success);
  assertStrictEquals(Object.getPrototypeOf(res.data), Object.prototype);
  assertStrictEquals((res.data as Record<string, unknown>).admin, undefined);

  // looseRecord bare-string preserves symbol keys inside union:
  const sym = Symbol("meta");
  const LooseU = z.union([
    z.looseRecord(z.string(), z.number()),
    z.any().transform(() => "WRONG"),
  ]);
  const symInput = { a: 1, [sym]: "unvalidated" };
  assertParity(LooseU, symInput, "looseRecord symbol in union");
  const looseRes = compileSchema(LooseU)(symInput);
  assert(looseRes.success);
  assertStrictEquals(
    (looseRes.data as Record<symbol, unknown>)[sym],
    "unvalidated",
  );

  // Numeric-string key retry & partialRecord:
  assertParity(z.record(z.number(), z.string()), { "1": "a", "2": "b" });
  assertParity(z.record(z.number(), z.string()), { nope: "a" });
  assertParity(z.partialRecord(z.enum(["a", "b"]), z.number()), { a: 1 });
});

Deno.test("compileSchema: z.tuple defaulted undefined followed by non-undefined default", () => {
  const T = z.tuple([
    z.any().default(undefined).optional(),
    z.string().default("hello").optional(),
  ]);
  assertParity(T, [], "tuple defaulted undefined then hello");
  const res = compileSchema(T)([]);
  assert(res.success);
  assertEquals(res.data, [undefined, "hello"]);

  const WithRest = z.tuple([z.string(), z.number().optional()], z.boolean());
  assertParity(WithRest, ["a"]);
  assertParity(WithRest, ["a", 1, true, false]);
  assertParity(WithRest, ["a", 1, "bad"]);
});

Deno.test("compileSchema: default factory identity/freeze vs literal clone isolation", () => {
  const frozen = Object.freeze({ a: 1 });
  const FactoryDefault = z.any().default(() => frozen);
  const r1 = compileSchema(FactoryDefault)(undefined);
  assert(r1.success);
  assertStrictEquals(r1.data, frozen);
  assert(Object.isFrozen(r1.data));

  const LiteralDefault = z.array(z.string()).default([]);
  const fastLit = compileSchema(LiteralDefault);
  const a1 = fastLit(undefined);
  assert(a1.success);
  a1.data.push("mutated");
  const a2 = fastLit(undefined);
  assert(a2.success);
  assertEquals(a2.data, []);

  // Prefault runs inner checks/transforms:
  const Prefault = z.string().trim().min(1).prefault("  hi  ");
  assertParity(Prefault, undefined, "prefault undefined");
  assertParity(Prefault, "  yo  ", "prefault value");
});

Deno.test("compileSchema: optional checks, exactOptional, lazy checks, lazy call count, def.when, & getters", () => {
  // 1. Optional with its own refine:
  const OptRefine = z.object({
    a: z.string().optional().refine((v) => v !== undefined),
  });
  assertParity(OptRefine, {}, "opt refine absent");
  assertParity(OptRefine, { a: undefined }, "opt refine explicit undefined");
  assertParity(OptRefine, { a: "ok" }, "opt refine string");

  // 2. exactOptional:
  const Exact = z.object({ a: z.exactOptional(z.string()), b: z.number() });
  assertParity(Exact, { b: 1 }, "exactOptional absent");
  assertParity(Exact, { a: "x", b: 1 }, "exactOptional present");
  assertParity(
    Exact,
    { a: undefined, b: 1 },
    "exactOptional explicit undefined",
  );

  // 3. z.lazy with its own refine & single getter invocation:
  let lazyCalls = 0;
  const LazyChecked = z.lazy(() => {
    lazyCalls++;
    return z.string();
  }).refine((s) => s === "ok");
  const fastLazy = compileSchema(LazyChecked);
  assert(fastLazy("ok").success);
  assert(!fastLazy("bad").success);
  assertEquals(
    lazyCalls,
    1,
    "lazy getter must be invoked once across compile + fallback",
  );

  // 4. Custom `when` on length check & custom schema inside union:
  const CustomWhen = z.union([
    z.string().min(5, { when: () => false } as never).transform(() => 1),
    z.string().transform(() => 2),
  ]);
  assertParity(CustomWhen, "hi", "custom when on min");
  const CustomSchemaWhen = z.union([
    z.custom<string>(() => false, { when: () => false }).transform(() => 1),
    z.string().transform(() => 2),
  ]);
  assertParity(CustomSchemaWhen, "hi", "custom when on z.custom");

  // 5. Property check with symbol key & single-read getter:
  const tagSym = Symbol("tag");
  const WithPropCheck = z.any().check(
    z.property(tagSym as never, z.number()),
  );
  let symReads = 0;
  const getterObj = {
    id: "1",
    get [tagSym]() {
      symReads++;
      return 7;
    },
  };
  const propRes = compileSchema(WithPropCheck)(getterObj);
  assert(propRes.success);
  assertEquals(symReads, 1, "symbol property check must read getter once");

  // 6. Object property getter read exactly once:
  let aReads = 0;
  const objWithGetter = {
    get a() {
      aReads++;
      return "hello";
    },
  };
  const objRes = compileSchema(z.object({ a: z.string().min(1).max(10) }))(
    objWithGetter,
  );
  assert(objRes.success);
  assertEquals(aReads, 1, "object property getter must be read once");

  // 7. superRefine mutating ctx.value & async error propagation inside union:
  const Mutating = z.string().superRefine((v, ctx) => {
    (ctx as unknown as { value: string }).value = v.trim();
  });
  assertParity(Mutating, "  trimmed  ", "superRefine mutates value");

  const AsyncFnUnion = z.union([
    z.string().refine(async () => await Promise.resolve(true)),
    z.string(),
  ]);
  assertThrows(
    () => compileSchema(AsyncFnUnion)("hello"),
    Error,
  );
  const PromiseReturningUnion = z.union([
    z.string().refine(
      (() => Promise.resolve(true)) as unknown as () => boolean,
    ),
    z.string(),
  ]);
  assertThrows(
    () => compileSchema(PromiseReturningUnion)("hello"),
    Error,
  );

  // 8. Misc container/primitive parity:
  assertParity(z.object({ a: z.number() }).readonly(), { a: 1 });
  assertParity(z.strictObject({ a: z.string() }), { a: "x", extra: 1 });
  assertParity(z.looseObject({ a: z.string() }), { a: "x", extra: 1 });
  assertParity(z.object({ a: z.string() }).catchall(z.number()), {
    a: "x",
    b: 2,
  });
  assertParity(z.object({ a: z.string() }).catchall(z.number()), {
    a: "x",
    b: "bad",
  });
  assertParity(z.map(z.string(), z.number()), new Map([["a", 1]]));
  assertParity(z.set(z.string()).min(1).max(2), new Set(["a"]));
  assertParity(z.date(), new Date("2026-12-29T00:00:00Z"));
  assertParity(z.date(), new Date("invalid"));
  assertParity(z.bigint().multipleOf(3n), 9n);
  assertParity(z.number().multipleOf(0.07), 2.03);
  assertParity(z.nan(), Number.NaN);
  assertParity(z.templateLiteral(["id_", z.number()]), "id_42");
  assertParity(z.coerce.number(), "42");
  assertParity(z.string().catch("fallback"), 123);
  assertParity(
    z.string().catch((ctx) => `err:${ctx.issues[0]?.code}`),
    123,
  );
  assertParity(z.object({ __proto__: z.string() }), {
    ["__proto__"]: "x",
  });
});

Deno.test("compileSchema: respects dynamic z.config({ jitless: true })", () => {
  const S = z.object({ id: z.string(), n: z.number() });
  // Compile while jitless is false, then toggle jitless to true:
  const fast = compileSchema(S);
  let safeParseCalls = 0;
  const orig = S.safeParse.bind(S);
  S.safeParse = ((...args: Parameters<typeof S.safeParse>) => {
    safeParseCalls++;
    return orig(...args);
  }) as typeof S.safeParse;

  assert(fast({ id: "a", n: 1 }).success);
  assertEquals(safeParseCalls, 0);

  z.config({ jitless: true });
  try {
    assert(fast({ id: "a", n: 1 }).success);
    assertEquals(safeParseCalls, 1, "jitless=true must bypass compiled fn");
    const S2 = z.object({ x: z.boolean() });
    assertParity(S2, { x: true }, "new schema under jitless");
  } finally {
    z.config({ jitless: false });
  }
});

// =============================================================================
// 6. Seeded Arbitrary + Mutation Fuzz Parity Suite
// =============================================================================

Deno.test("compileSchema: seeded arbitrary + mutation fuzz parity", () => {
  const Tag = z.enum(["alpha", "beta", "gamma"]);
  const Leaf = z.object({
    id: z.string().min(1).max(40),
    score: z.number().int().min(0).max(1000),
    note: z.string().trim().default(""),
    tag: Tag,
    opt: z.string().nullable().optional(),
  });
  const Complex = z.object({
    leaf: Leaf,
    list: z.array(Leaf).max(20),
    map: z.record(z.string(), z.number().min(0)),
    pair: z.tuple([z.string(), z.boolean().optional()]),
    choice: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("x"), leaf: Leaf }),
      z.object({ kind: z.literal("y"), count: z.number().int() }),
    ]),
  });

  for (let seed = 1; seed <= 25; seed++) {
    const valid = Complex.parse(arbitrary(Complex, { seed }));
    assertParity(Complex, valid, `seed=${seed} valid`);

    // Inject excess keys at root & nested:
    assertParity(
      Complex,
      {
        ...valid,
        __extra: "strip",
        leaf: { ...valid.leaf, secret: "hidden" },
      },
      `seed=${seed} excess keys`,
    );

    // Mutate individual fields to trigger rejection paths:
    assertParity(
      Complex,
      { ...valid, leaf: { ...valid.leaf, score: -1 } },
      `seed=${seed} bad score`,
    );
    assertParity(
      Complex,
      { ...valid, leaf: { ...valid.leaf, tag: "invalid" } },
      `seed=${seed} bad enum`,
    );
    assertParity(
      Complex,
      { ...valid, choice: { kind: "z" } },
      `seed=${seed} bad disc`,
    );
    assertParity(Complex, null, `seed=${seed} null`);
  }
});

// =============================================================================
// 7. Adversarial Diff-Review Regressions (Findings #1-#12)
// =============================================================================

Deno.test("compileSchema: island rollback restores hoisted fnDefs/schemaFns/constants atomically", () => {
  const HoistedAuth = z.object({
    a: z.enum(["x"]).optional(),
    b: z.enum(["y"]).optional(),
    role: z.enum(["admin"]),
  });
  const FailingParent = z.object({ inner: HoistedAuth })
    .refine(() => true, { when: () => true } as never);
  const Root = z.object({
    p: FailingParent,
    publicTag: z.enum(["guest"]),
    auth: HoistedAuth,
  });

  const exploitPayload = {
    p: { inner: { role: "admin" } },
    publicTag: "guest",
    auth: { role: "guest" },
  };
  assertParity(Root, exploitPayload, "rollback must not poison hoisted auth");
  assertEquals(compileSchema(Root)(exploitPayload).success, false);

  const validPayload = {
    p: { inner: { role: "admin" } },
    publicTag: "guest",
    auth: { role: "admin" },
  };
  assertParity(Root, validPayload, "valid payload after rolled-back sibling");
});

Deno.test("compileSchema: custom z.stringFormat(name, fn) overrides built-in format names", () => {
  const InternalUrl = z.stringFormat(
    "url",
    (s) => s.startsWith("https://internal.corp/"),
  );
  assertParity(InternalUrl, "https://evil.attacker.com/", "custom url rejects");
  assertEquals(
    compileSchema(InternalUrl)("https://evil.attacker.com/").success,
    false,
  );
  assertParity(InternalUrl, "https://internal.corp/ok", "custom url accepts");

  const CustomJwt = z.stringFormat("jwt", (s) => s.startsWith("tok_"));
  assertParity(CustomJwt, "eyJhbGciOiJIUzI1NiJ9.e30.abc", "custom jwt rejects");
  assertParity(CustomJwt, "tok_123", "custom jwt accepts");

  const CustomB64 = z.stringFormat("base64", (s) => s === "SPECIAL");
  assertParity(CustomB64, "SGVsbG8=", "custom base64 rejects");
  assertParity(CustomB64, "SPECIAL", "custom base64 accepts");
});

Deno.test("compileSchema: cycle back-edge landing on hoisted optional wrapper does not stack-overflow", () => {
  // deno-lint-ignore no-explicit-any
  const Node6: z.ZodType<any> = z.object({
    k1: z.number(),
    k2: z.number(),
    k3: z.number(),
    k4: z.number(),
    k5: z.number(),
    get next() {
      return Opt6;
    },
  });
  // deno-lint-ignore no-explicit-any
  const Opt6: z.ZodType<any> = Node6.optional();

  // deno-lint-ignore no-explicit-any
  const cyclic: any = { k1: 1, k2: 2, k3: 3, k4: 4, k5: 5 };
  cyclic.next = cyclic;

  const res = compileSchema(Opt6)(cyclic);
  assert(res.success);
  assertStrictEquals(res.data.next, res.data);
  assertParity(Opt6, { k1: 1, k2: 2, k3: 3, k4: 4, k5: 5 }, "acyclic Opt6");
});

Deno.test("compileSchema: IEEE-754 NaN relational checks and mixed-type multipleOf parity", () => {
  const AnyLt = z.any().check(z.lt(10));
  assertParity(AnyLt, "not-a-number", "string fails lt(10)");
  assertEquals(compileSchema(AnyLt)("not-a-number").success, false);
  assertParity(AnyLt, Number.NaN, "NaN fails lt(10)");
  assertParity(AnyLt, 5, "5 passes lt(10)");

  const OptGte = z.number().optional().check(z.gte(5) as never);
  assertParity(OptGte, undefined, "undefined fails gte(5)");
  assertEquals(compileSchema(OptGte)(undefined).success, false);
  assertParity(OptGte, 7, "7 passes gte(5)");

  // Mixed number/bigint multipleOf inside union must throw as Zod does:
  const MixedMult = z.union([
    z.any().check(z.multipleOf(3)),
    z.any(),
  ]);
  assertThrows(() => compileSchema(MixedMult)(2n), Error);
});

Deno.test("compileSchema: implicit tagged union trailing preprocess inside outer union + promise/throwing default arms", () => {
  const Heading = z.object({ type: z.literal("heading"), text: z.string() });
  const Toggle = z.preprocess(
    (raw) => {
      if (raw && typeof raw === "object" && "legacyToggle" in raw) {
        const r = raw as Record<string, unknown>;
        return { type: "toggle", text: String(r.body ?? "") };
      }
      return raw;
    },
    z.object({ type: z.literal("toggle"), text: z.string() }),
  );
  const BlockSchema = z.union([Heading, Toggle]);
  const Payload = z.union([BlockSchema, z.record(z.string(), z.unknown())]);

  const legacy = { legacyToggle: true, body: "migrated" };
  assertParity(Payload, legacy, "trailing preprocess inside enclosing union");
  const r = compileSchema(Payload)(legacy);
  assert(r.success);
  assertEquals(r.data, { type: "toggle", text: "migrated" });

  // Non-pure / throwing arms (promise, throwing default factory) must NOT be skipped,
  // regardless of field ordering in the earlier arm:
  const WithPromise = z.union([
    z.object({ p: z.promise(z.string()), type: z.literal("a") }),
    z.object({ type: z.literal("b") }),
  ]);
  assertThrows(() => compileSchema(WithPromise)({ type: "b" }), Error);

  const WithPromiseSecondField = z.union([
    z.object({ type: z.literal("a"), p: z.promise(z.string()) }),
    z.object({ type: z.literal("b") }),
  ]);
  assertThrows(
    () => compileSchema(WithPromiseSecondField)({ type: "b" }),
    Error,
  );

  const WithThrowingDefault = z.union([
    z.object({
      x: z.string().default(() => {
        throw new Error("def boom");
      }),
      type: z.literal("a"),
    }),
    z.object({ type: z.literal("b") }),
  ]);
  assertThrows(
    () => compileSchema(WithThrowingDefault)({ type: "b" }),
    Error,
    "def boom",
  );

  const WithThrowingDefaultSecondField = z.union([
    z.object({
      type: z.literal("a"),
      x: z.string().default(() => {
        throw new Error("def boom 2");
      }),
    }),
    z.object({ type: z.literal("b") }),
  ]);
  assertThrows(
    () => compileSchema(WithThrowingDefaultSecondField)({ type: "b" }),
    Error,
    "def boom 2",
  );

  // exactOptional with throwing inner callback on absent key matches Zod,
  // and exactOptional with refined inner still rejects explicit undefined:
  const ExactOptThrow = z.object({
    x: z.exactOptional(
      z.any().refine(() => {
        throw new Error("exactOpt boom");
      }),
    ),
  });
  assertThrows(
    () => compileSchema(ExactOptThrow)({}),
    Error,
    "exactOpt boom",
  );
  const ExactOptRefined = z.object({
    x: z.exactOptional(z.string().refine((s) => s.length > 0)),
  });
  assertParity(ExactOptRefined, {}, "exactOptional refined absent");
  assertParity(
    ExactOptRefined,
    { x: undefined },
    "exactOptional refined undef",
  );
  assertParity(ExactOptRefined, { x: "ok" }, "exactOptional refined valid");
});

Deno.test("compileSchema: nullable/unknown length & size checks honor _whenHasLength/_whenHasSize", () => {
  const NullableMin = z.string().nullable().check(z.minLength(2) as never);
  assertParity(NullableMin, null, "nullable minLength accepts null");
  assertParity(NullableMin, "a", "nullable minLength rejects short");
  assertParity(NullableMin, "ab", "nullable minLength accepts valid");

  const AnyLengthUnion = z.union([
    z.any().check(z.length(2)).transform(() => "ARM_1"),
    z.any().transform(() => "ARM_2"),
  ]);
  assertParity(AnyLengthUnion, 42, "number skips length check");
  const r = compileSchema(AnyLengthUnion)(42);
  assert(r.success);
  assertEquals(r.data, "ARM_1");

  const NullableSize = z.set(z.string()).nullable().check(
    z.minSize(2) as never,
  );
  assertParity(NullableSize, null, "nullable minSize accepts null");
  assertParity(NullableSize, new Set(["a"]), "nullable minSize rejects 1");
  assertParity(NullableSize, new Set(["a", "b"]), "nullable minSize accepts 2");
});

Deno.test("compileSchema & hasDependentRules: throwing z.lazy TDZ getter does not brick schema", () => {
  let ready = false;
  const Target = z.object({ id: z.string() });
  const LazyTarget = z.lazy(() => {
    if (!ready) throw new ReferenceError("TDZ");
    return Target;
  });

  // Calling compileSchema and hasDependentRules during TDZ must not trap
  // Zod's internal `defineLazy` `EVALUATING` sentinel:
  compileSchema(LazyTarget);
  hasDependentRules(LazyTarget);

  ready = true;
  const res = LazyTarget.safeParse({ id: "1" });
  assert(res.success);
  assertEquals(res.data, { id: "1" });
});

Deno.test("compileSchema: z.intersection non-aborting check failure & right-arm throw inside union", () => {
  const BadInter = z.intersection(
    z.object({ a: z.string() }),
    z.object({
      a: z.string().transform((s) => s.toUpperCase()),
      b: z.number().min(10),
    }),
  );
  const WithFallback = z.union([BadInter, z.object({ a: z.string() })]);
  assertThrows(
    () => compileSchema(WithFallback)({ a: "hello", b: 1 }),
    Error,
    "Unmergable intersection",
  );

  const RightThrow = z.intersection(
    z.object({ a: z.number() }),
    z.object({
      a: z.string().transform(() => {
        throw new Error("right boom");
      }),
    }),
  );
  const U2 = z.union([RightThrow, z.object({ a: z.string() })]);
  assertThrows(() => compileSchema(U2)({ a: "hi" }), Error, "right boom");
});

Deno.test("compileSchema: superRefine mutating value to undefined omits absent key", () => {
  const Prop = z.transform(() => "hi").pipe(
    z.string().superRefine((_v, ctx) => {
      (ctx as unknown as { value: unknown }).value = undefined;
    }),
  );
  const Obj = z.object({ a: Prop });
  assertParity(Obj, {}, "absent key mutated to undefined omitted");
  const res = compileSchema(Obj)({});
  assert(res.success);
  assertEquals(Object.keys(res.data), []);
});

Deno.test("compileSchema: two cyclic helpers inspecting the same object do not falsely BAILOUT", () => {
  // Both U and Branch1 are cycleTargets and both receive the same JS object `x`:
  // deno-lint-ignore no-explicit-any
  const Branch1: z.ZodType<any> = z.object({
    kind: z.literal("1"),
    b2: z.lazy(() => Branch2).optional(),
    u: z.lazy(() => U).optional(),
  });
  // deno-lint-ignore no-explicit-any
  const Branch2: z.ZodType<any> = z.object({
    kind: z.literal("2"),
    b1: z.lazy(() => Branch1).optional(),
  });
  // deno-lint-ignore no-explicit-any
  const U: z.ZodType<any> = z.union([Branch1, Branch2]);

  let fallbackCalls = 0;
  const orig = U.safeParse.bind(U);
  U.safeParse = ((...args: Parameters<typeof U.safeParse>) => {
    fallbackCalls++;
    return orig(...args);
  }) as typeof U.safeParse;

  const fast = compileSchema(U);
  const res = fast({ kind: "1", b2: { kind: "2" } });
  assert(res.success);
  assertEquals(res.data, { kind: "1", b2: { kind: "2" } });
  assertEquals(fallbackCalls, 0, "distinct cyclic helpers must not false-bail");
});

Deno.test("compileSchema: fast-path spy verifies zero safeParse fallback across core schema categories", () => {
  function assertFastPath<T extends z.ZodType>(
    schema: T,
    validInput: unknown,
    label: string,
  ): void {
    let fallbackCalls = 0;
    const orig = schema.safeParse.bind(schema);
    schema.safeParse = ((...args: Parameters<typeof schema.safeParse>) => {
      fallbackCalls++;
      return orig(...args);
    }) as typeof schema.safeParse;
    try {
      const fast = compileSchema(schema);
      const res = fast(validInput);
      assert(res.success, `${label}: expected success`);
      assertEquals(fallbackCalls, 0, `${label}: unexpectedly hit fallback`);
    } finally {
      schema.safeParse = orig;
    }
  }

  assertFastPath(
    z.object({
      id: z.string().min(1),
      count: z.number().int(),
      opt: z.boolean().optional(),
    }),
    { id: "a", count: 3, extra: "strip" },
    "object",
  );
  assertFastPath(
    z.array(z.object({ x: z.number() })),
    [{ x: 1 }, { x: 2 }],
    "array",
  );
  assertFastPath(z.record(z.string(), z.number()), { a: 1, b: 2 }, "record");
  assertFastPath(
    z.tuple([z.string(), z.number().optional()]),
    ["a", 1],
    "tuple",
  );
  assertFastPath(
    z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })),
    { a: "x", b: 2 },
    "intersection",
  );

  // Recursive tagged union with nested & top-level `.default()` + trailing
  // `z.preprocess` (matching Rathaus `DecisionBlockSchema`) stays on fast path
  // for every variant:
  const ProvSchema = z.object({
    actor: z.enum(["human", "agent"]).default("human"),
  });
  // deno-lint-ignore no-explicit-any
  const ToggleRaw: z.ZodType<any> = z.object({
    type: z.literal("toggle"),
    provenance: ProvSchema.optional(),
    citations: z.array(z.string()).default([]),
    children: z.array(z.lazy(() => BlockUnion)).default([]),
  });
  // deno-lint-ignore no-explicit-any
  const BlockUnion: z.ZodType<any> = z.union([
    z.object({
      type: z.literal("heading"),
      provenance: ProvSchema.optional(),
      citations: z.array(z.string()).default([]),
      text: z.string().default(""),
    }),
    z.object({
      type: z.literal("prose"),
      provenance: ProvSchema.optional(),
      citations: z.array(z.string()).default([]),
      text: z.string().default(""),
    }),
    z.preprocess((raw) => raw, ToggleRaw),
  ]);
  for (
    const sample of [
      { type: "heading", text: "H", citations: [] },
      {
        type: "prose",
        text: "P",
        citations: [],
        provenance: { actor: "agent" },
      },
      {
        type: "toggle",
        citations: [],
        children: [{ type: "prose", text: "nested", citations: [] }],
      },
    ]
  ) {
    assertFastPath(BlockUnion, sample, `tagged union (${sample.type})`);
  }
});

Deno.test("compileSchema: implicit tagged union nested throwing default & non-object preprocess parity", () => {
  const NestedDefaultUnion = z.union([
    z.object({
      type: z.literal("a"),
      meta: z.object({
        k: z.string().default(() => {
          throw new Error("nested default boom");
        }),
      }).optional(),
    }),
    z.object({
      type: z.literal("b"),
      meta: z.record(z.string(), z.unknown()).optional(),
    }),
  ]);
  assertThrows(
    () => compileSchema(NestedDefaultUnion)({ type: "b", meta: {} }),
    Error,
    "nested default boom",
  );
  assertParity(
    NestedDefaultUnion,
    { type: "b" },
    "absent optional nested default does not throw",
  );
  assertParity(
    NestedDefaultUnion,
    { type: "b", meta: { k: "present" } },
    "present nested field does not invoke default",
  );

  // Non-object input must NOT invoke earlier arm defaults before trailing preprocess:
  const NonObjPreprocess = z.union([
    z.object({
      type: z.literal("a"),
      x: z.string().default(() => {
        throw new Error("should not run on non-object");
      }),
    }),
    z.preprocess(
      (raw) => (typeof raw === "string" ? { type: "b", text: raw } : raw),
      z.object({ type: z.literal("b"), text: z.string() }),
    ),
  ]);
  assertParity(
    NonObjPreprocess,
    "hello",
    "non-object skips arm0 default and runs trailing preprocess",
  );
  const r = compileSchema(NonObjPreprocess)("hello");
  assert(r.success);
  assertEquals(r.data, { type: "b", text: "hello" });
});

Deno.test("compileSchema: destructured { addIssue } in .transform() and .superRefine() does not throw TypeError", () => {
  const S = z.string().transform((val, { addIssue }) => {
    if (val === "bad") {
      addIssue({ code: "custom", message: "bad value" });
      return z.NEVER;
    }
    return val.toUpperCase();
  });
  assertParity(S, "ok", "transform happy path");
  assertParity(S, "bad", "transform destructured addIssue failure");
  const bad = compileSchema(S)("bad");
  assertEquals(bad.success, false);

  const Super = z.string().superRefine((val, ctx) => {
    if (val === "bad") {
      ctx.addIssue({ code: "custom", message: "super bad" });
    }
  });
  assertParity(Super, "ok", "superRefine happy path");
  assertParity(Super, "bad", "superRefine failure");
});

Deno.test("compileSchema: min/max length & size reject NaN, non-numeric, and negative values", () => {
  const MinLen2 = z.any().check(z.minLength(2));
  const MinLen0 = z.any().check(z.minLength(0));
  const MaxLen2 = z.any().check(z.maxLength(2));
  const MinSize2 = z.any().check(z.minSize(2));
  const MaxSize2 = z.any().check(z.maxSize(2));

  assertParity(MinLen2, { length: NaN }, "minLength(2) rejects NaN");
  assertParity(MinLen2, { length: "abc" }, "minLength(2) rejects non-numeric");
  assertParity(MinLen0, { length: -1 }, "minLength(0) rejects -1");
  assertParity(MinLen0, { length: NaN }, "minLength(0) rejects NaN");
  assertParity(MaxLen2, { length: NaN }, "maxLength(2) rejects NaN");
  assertParity(MinSize2, { size: NaN }, "minSize(2) rejects NaN");
  assertParity(MaxSize2, { size: "abc" }, "maxSize(2) rejects non-numeric");

  assertEquals(compileSchema(MinLen2)({ length: NaN }).success, false);
  assertEquals(compileSchema(MinLen0)({ length: -1 }).success, false);
  assertEquals(compileSchema(MaxLen2)({ length: NaN }).success, false);
  assertEquals(compileSchema(MinSize2)({ size: NaN }).success, false);
  assertEquals(compileSchema(MaxSize2)({ size: "abc" }).success, false);
});

Deno.test("compileSchema: deep shared diamond DAG with defaults compiles in linear time", () => {
  // deno-lint-ignore no-explicit-any
  let cur: z.ZodType<any> = z.object({ leaf: z.string().default("x") });
  for (let i = 0; i < 30; i++) {
    cur = z.object({ left: cur, right: cur });
  }
  const U = z.union([
    z.object({ type: z.literal("a"), dag: cur }),
    z.object({ type: z.literal("b") }),
  ]);
  const start = performance.now();
  const fast = compileSchema(U);
  const elapsed = performance.now() - start;
  assert(
    elapsed < 250,
    `30-level diamond DAG compile should be linear, took ${
      elapsed.toFixed(1)
    }ms`,
  );
  assertParity(U, { type: "b" }, "diamond DAG tagged union arm b");
  const r = fast({ type: "b" });
  assert(r.success);
  assertEquals(r.data, { type: "b" });
});

Deno.test("compileSchema: zodSizeCaps isolates length checks from size checks inside union", () => {
  const U1 = z.union([
    z.array(z.string()).check(z.maxSize(1) as never),
    z.any().transform(() => "WRONG_BRANCH"),
  ]);
  assertParity(U1, ["a", "b"], "array ignores maxSize(1)");
  const r1 = compileSchema(U1)(["a", "b"]);
  assert(r1.success);
  assertEquals(r1.data, ["a", "b"]);

  const U2 = z.union([
    z.set(z.string()).check(z.maxLength(1) as never),
    z.any().transform(() => "WRONG_BRANCH"),
  ]);
  assertParity(U2, new Set(["a", "b"]), "set ignores maxLength(1)");
  const r2 = compileSchema(U2)(new Set(["a", "b"]));
  assert(r2.success);
  assertEquals(r2.data, new Set(["a", "b"]));
});

Deno.test("compileSchema: throwing domain checks, prefault-optional, and tuple tail match Zod throws", () => {
  const UProp = z.union([
    z.object({
      type: z.literal("a"),
      meta: z.any().check(z.property("id", z.string())),
    }),
    z.object({ type: z.literal("b") }),
  ]);
  assertThrows(() => compileSchema(UProp)({ type: "b" }), TypeError);

  const UMult = z.union([
    z.object({
      type: z.literal("a"),
      x: z.any().check(z.multipleOf(3)),
    }),
    z.object({ type: z.literal("b"), x: z.bigint() }),
  ]);
  assertThrows(() => compileSchema(UMult)({ type: "b", x: 2n }), Error);

  const EProp = z.object({
    a: z.exactOptional(z.any().check(z.property("id", z.string()))),
  });
  assertThrows(() => compileSchema(EProp)({}), TypeError);

  const Inner = z.object({
    a: z.string(),
    b: z.string().default(() => {
      throw new Error("prefault-opt boom");
    }),
  });
  const PrefOpt = Inner.prefault({} as never).optional();
  assertThrows(
    () => compileSchema(PrefOpt)(undefined),
    Error,
    "prefault-opt boom",
  );

  const TupTail = z.tuple([
    z.string().optional(),
    z.string().default(() => {
      throw new Error("tuple boom");
    }).optional(),
  ]);
  assertThrows(() => compileSchema(TupTail)([]), Error, "tuple boom");

  // z.properties shape getter is snapshotted once at compile time:
  let getterReads = 0;
  const propsShape = {
    get a() {
      getterReads++;
      return z.string();
    },
  };
  const WithProps = z.object({ a: z.string() }).check(
    z.properties(propsShape) as never,
  );
  const compiledProps = compileSchema(WithProps);
  assertEquals(getterReads, 1);
  assertEquals(compiledProps({ a: "ok" }).success, true);
  assertEquals(
    getterReads,
    1,
    "compiled fast path does not re-read shape getter",
  );
  assertParity(WithProps, { a: "ok" }, "properties check valid");
});
