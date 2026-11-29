/**
 * Protocol well-formedness: what `validateProtocol`, `createSession` and the
 * builder types reject.
 */

import { assertEquals, assertThrows } from "@std/assert";
import { z } from "zod";

import { createMockExecutor, createSession } from "./client.ts";
import {
  mappedStep,
  type MappingProblems,
  type PathValue,
  protocol,
  repeat,
  sequence,
  step,
  validateProtocol,
} from "./dsl.ts";
import { lookupPath } from "./introspect.ts";
import { deriveSchemaWithLiterals, fromStep, prefix } from "./mapping.ts";

const login = step({
  name: "login",
  request: z.object({ user: z.string() }),
  response: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("ok"),
      session: z.object({ token: z.string() }),
      roles: z.array(z.object({ name: z.string() })),
    }),
    z.object({ type: z.literal("error"), message: z.string() }),
  ]),
});

function errorsOf(proto: unknown): string[] {
  return validateProtocol(proto as Parameters<typeof validateProtocol>[0])
    .errors;
}

// =============================================================================
// validateProtocol
// =============================================================================

Deno.test("validateProtocol accepts mappings that the schemas support", () => {
  const proto = protocol({
    name: "Valid",
    initial: "login",
    steps: {
      login,
      profile: mappedStep({
        name: "profile",
        dependsOn: "login",
        requestMapping: {
          // a path inside one variant of a union
          token: fromStep("login", "session.token"),
          // a path through an array index
          role: fromStep("login", "roles.0.name"),
        },
        requestSchema: z.object({ token: z.string(), role: z.string() }),
        response: z.object({ id: z.string() }),
      }),
    },
  });

  assertEquals(validateProtocol(proto), { valid: true, errors: [] });
});

Deno.test("validateProtocol rejects a step whose name differs from its key", () => {
  // The builder rejects this at compile time; a protocol can still be put
  // together from untyped parts.
  const proto = {
    __kind: "protocol",
    name: "Renamed",
    initial: "a",
    steps: {
      a: step({ name: "b", request: z.object({}), response: z.object({}) }),
    },
  };

  assertEquals(errorsOf(proto), [
    'Step "a" has name "b"; the name must equal its key',
  ]);
});

Deno.test("validateProtocol rejects a mapping key that is not a request field", () => {
  const proto = {
    __kind: "protocol",
    name: "BadKey",
    initial: "login",
    steps: {
      login,
      profile: {
        __kind: "mapped_step",
        name: "profile",
        dependsOn: "login",
        requestMapping: { tokn: fromStep("login", "session.token") },
        requestSchema: z.object({ token: z.string() }),
        response: z.object({}),
      },
    },
  };

  assertEquals(errorsOf(proto), [
    'Step "profile" maps field "tokn", which is not in its request schema',
  ]);
});

Deno.test("validateProtocol rejects a mapping path that the source response lacks", () => {
  const proto = protocol({
    name: "BadPath",
    initial: "login",
    steps: {
      login,
      // @ts-expect-error "login.session.tokn" is not in the response
      profile: mappedStep({
        name: "profile",
        dependsOn: "login",
        requestMapping: { token: fromStep("login", "session.tokn") },
        requestSchema: z.object({ token: z.string() }),
        response: z.object({}),
      }),
    },
  });

  assertEquals(validateProtocol(proto).errors, [
    'Step "profile" maps field "token" from "login.session.tokn", which is not in the response schema of "login"',
  ]);
});

Deno.test("validateProtocol rejects an initial step that has dependencies", () => {
  const proto = protocol({
    name: "BadInitial",
    initial: "profile",
    steps: {
      login,
      profile: mappedStep({
        name: "profile",
        dependsOn: "login",
        requestMapping: { token: fromStep("login", "session.token") },
        requestSchema: z.object({ token: z.string() }),
        response: z.object({}),
      }),
    },
  });

  assertEquals(validateProtocol(proto).errors, [
    'Initial step "profile" depends on "login"; it can never run first',
  ]);
});

Deno.test("createSession refuses a protocol that fails validation", () => {
  const proto = protocol({
    name: "BadPath",
    initial: "login",
    steps: {
      login,
      // @ts-expect-error "login.nope" is not in the response
      profile: mappedStep({
        name: "profile",
        dependsOn: "login",
        requestMapping: { token: fromStep("login", "nope") },
        requestSchema: z.object({ token: z.string() }),
        response: z.object({}),
      }),
    },
  });

  assertThrows(
    () => createSession(proto, createMockExecutor(proto, {})),
    Error,
    'Invalid protocol "BadPath"',
  );
});

// =============================================================================
// Builder types
// =============================================================================

Deno.test("mappedStep rejects a mapping key that is not a request field at compile time", () => {
  mappedStep({
    name: "profile",
    dependsOn: "login",
    requestMapping: {
      token: fromStep("login", "session.token"),
      // @ts-expect-error `tokn` is not a field of the request schema
      tokn: fromStep("login", "session.token"),
    },
    requestSchema: z.object({ token: z.string() }),
    response: z.object({}),
  });
});

Deno.test("protocol rejects a step name that differs from its key at compile time", () => {
  protocol({
    name: "Renamed",
    initial: "a",
    steps: {
      // @ts-expect-error the step is named "b" but registered as "a"
      a: step({ name: "b", request: z.object({}), response: z.object({}) }),
    },
  });
});

// =============================================================================
// lookupPath
// =============================================================================

Deno.test("protocol rejects a dependency that is not one of its steps", () => {
  const never = false as boolean;
  if (never) {
    protocol({
      name: "Dangling",
      initial: "login",
      steps: {
        login,
        // @ts-expect-error "logn" is not a step of the protocol
        profile: mappedStep({
          name: "profile",
          dependsOn: "logn",
          requestMapping: {},
          requestSchema: z.object({}),
          response: z.object({}),
        }),
      },
    });
  }
});

Deno.test("protocol rejects a composition node among its steps", () => {
  const ping = step({
    name: "ping",
    request: z.object({}),
    response: z.object({}),
  });
  const never = false as boolean;
  if (never) {
    protocol({
      name: "Mixed",
      initial: "ping",
      steps: {
        ping,
        // @ts-expect-error a protocol holds steps; run a composition with runPlan()
        twice: sequence(ping, ping),
      },
    });
  }

  assertEquals(
    errorsOf({
      __kind: "protocol",
      name: "Mixed",
      initial: "ping",
      steps: { ping, twice: sequence(ping, ping), many: repeat(ping) },
    }),
    [
      '"twice" is a sequence node; a protocol holds steps, and a composition is run with runPlan()',
      '"many" is a repeat node; a protocol holds steps, and a composition is run with runPlan()',
    ],
  );
});

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
function assertType<_T extends true>(): void {}

Deno.test("PathValue is the type at a path, across the members of a union", () => {
  type Response = z.output<typeof login.response>;
  assertType<Equal<PathValue<Response, "session.token">, string>>();
  assertType<Equal<PathValue<Response, "roles.0.name">, string>>();
  assertType<Equal<PathValue<Response, "type">, "ok" | "error">>();
  assertType<Equal<PathValue<Response, "message">, string>>();
  assertType<Equal<PathValue<Response, "session.tokn">, never>>();
  assertType<Equal<PathValue<Response, "roles.name">, never>>();
  assertType<Equal<PathValue<{ a?: { b: number } }, "a.b">, number>>();
  assertType<
    Equal<PathValue<{ by: Record<string, { n: 1 }> }, "by.any.n">, 1>
  >();
});

Deno.test("protocol checks a mapped value against the field it is forwarded to", () => {
  type Steps = { login: typeof login };
  type Problems<M, TRequest> = MappingProblems<Steps, M, TRequest>;
  type From<S extends string, P extends string> = {
    readonly __kind: "field_mapping";
    readonly step: S;
    readonly path: P;
  };

  // A string forwarded to a string: nothing wrong.
  assertType<
    Equal<
      Problems<{ token: From<"login", "session.token"> }, { token: string }>,
      never
    >
  >();
  // A string forwarded to a number.
  assertType<
    Equal<
      Problems<{ count: From<"login", "session.token"> }, { count: number }>,
      '"login.session.token" is not assignable to the field "count"'
    >
  >();
  // A literal union forwarded to a narrower one.
  assertType<
    Equal<
      Problems<{ kind: From<"login", "type"> }, { kind: "ok" }>,
      '"login.type" is not assignable to the field "kind"'
    >
  >();
  // Several mappings: every problem is reported.
  assertType<
    Equal<
      Problems<
        { a: From<"login", "nope">; b: From<"logout", "x"> },
        { a: string; b: string }
      >,
      | '"login.nope" is not in the response of "login"'
      | '"b" is mapped from step "logout", which is not in the protocol'
    >
  >();
  // Where the types do not say, nothing is said.
  assertType<
    Equal<Problems<{ a: From<string, string> }, { a: string }>, never>
  >();

  const never = false as boolean;
  if (never) {
    protocol({
      name: "Mismatch",
      initial: "login",
      steps: {
        login,
        // @ts-expect-error "login.session.token" is not assignable to "count"
        count: mappedStep({
          name: "count",
          dependsOn: "login",
          requestMapping: { count: fromStep("login", "session.token") },
          requestSchema: z.object({ count: z.number() }),
          response: z.object({}),
        }),
      },
    });
  }

  // The same mismatch, at run time, for a protocol that got past the types.
  assertEquals(
    errorsOf({
      __kind: "protocol",
      name: "Mismatch",
      initial: "login",
      steps: {
        login,
        count: mappedStep({
          name: "count",
          dependsOn: "login",
          requestMapping: {
            count: fromStep("login", "session.token"),
            flag: fromStep("login", "type"),
            name: fromStep("login", "roles.0.name"),
          },
          requestSchema: z.object({
            count: z.number().int(),
            flag: z.boolean().optional(),
            // A string from a string, through an enum on the way in.
            name: z.enum(["admin", "user"]),
          }),
          response: z.object({}),
        }),
      },
    }),
    [
      'Step "count" maps field "count" (number) from "login.session.token" (string)',
      'Step "count" maps field "flag" (boolean) from "login.type" (string)',
    ],
  );
});

Deno.test("a response typed unknown, a record and an optional source are accepted", () => {
  const open = step({
    name: "open",
    request: z.object({}),
    response: z.object({
      anything: z.unknown(),
      byName: z.record(z.string(), z.object({ id: z.string() })),
      maybe: z.string().optional(),
    }),
  });
  const proto = protocol({
    name: "Loose",
    initial: "open",
    steps: {
      open,
      use: mappedStep({
        name: "use",
        dependsOn: "open",
        requestMapping: {
          a: fromStep("open", "anything"),
          b: fromStep("open", "byName.first.id"),
          c: fromStep("open", "maybe"),
        },
        requestSchema: z.object({
          a: z.string(),
          b: z.string(),
          c: z.string(),
        }),
        response: z.object({}),
      }),
    },
  });
  assertEquals(validateProtocol(proto), { valid: true, errors: [] });
});

Deno.test("lookupPath distinguishes found, missing and unknown", () => {
  const schema = z.object({
    a: z.object({ b: z.string().optional() }).nullable(),
    list: z.array(z.object({ id: z.string() })),
    open: z.record(z.string(), z.number()),
    loose: z.looseObject({ known: z.string() }),
  });
  const at = (path: string) => lookupPath(schema, path.split("."), "output");

  assertEquals(at("a.b"), "found");
  assertEquals(at("a.c"), "missing");
  assertEquals(at("a.b.deeper"), "missing");
  assertEquals(at("list.0.id"), "found");
  assertEquals(at("list.id"), "missing");
  assertEquals(at("open.anything"), "unknown");
  assertEquals(at("loose.known"), "found");
  assertEquals(at("loose.other"), "unknown");
});

Deno.test("lookupPath follows the requested side of a pipe", () => {
  const schema = z.object({ n: z.string() }).transform((v) => ({ m: v.n }))
    .pipe(z.object({ m: z.string() }));

  assertEquals(lookupPath(schema, ["n"], "input"), "found");
  assertEquals(lookupPath(schema, ["m"], "input"), "missing");
  assertEquals(lookupPath(schema, ["m"], "output"), "found");
});

// =============================================================================
// deriveSchemaWithLiterals
// =============================================================================

Deno.test("deriveSchemaWithLiterals keeps what the base schema enforces", () => {
  const strict = deriveSchemaWithLiterals(
    z.strictObject({ code: z.string() }),
    { code: "abc" },
  );
  assertEquals(strict.safeParse({ code: "abc" }).success, true);
  assertEquals(strict.safeParse({ code: "abc", extra: 1 }).success, false);

  const refined = deriveSchemaWithLiterals(
    z.object({ code: z.string(), from: z.number(), to: z.number() })
      .refine((v) => v.from <= v.to),
    { code: "abc" },
  );
  assertEquals(
    refined.safeParse({ code: "abc", from: 1, to: 2 }).success,
    true,
  );
  assertEquals(
    refined.safeParse({ code: "abc", from: 2, to: 1 }).success,
    false,
  );

  // The field's own checks still apply to the forwarded value.
  const checked = deriveSchemaWithLiterals(
    z.object({ code: z.string().min(5) }),
    { code: "abc" },
  );
  assertEquals(checked.safeParse({ code: "abc" }).success, false);
});

Deno.test("deriveSchemaWithLiterals compares structured values by value", () => {
  const derived = deriveSchemaWithLiterals(
    z.object({
      owner: z.object({ id: z.string(), tags: z.array(z.string()) }),
    }),
    { owner: { id: "u1", tags: ["a", "b"] } },
  );

  assertEquals(
    derived.safeParse({ owner: { id: "u1", tags: ["a", "b"] } }).success,
    true,
  );
  assertEquals(
    derived.safeParse({ owner: { id: "u1", tags: ["b", "a"] } }).success,
    false,
  );
});

Deno.test("deriveSchemaWithLiterals names the field that does not match", () => {
  const derived = deriveSchemaWithLiterals(
    z.object({ code: z.string(), other: z.string() }),
    { code: "abc" },
  );
  const result = derived.safeParse({ code: "xyz", other: "o" });

  assertEquals(result.success, false);
  assertEquals(result.error?.issues.map((i) => i.path), [["code"]]);
});

Deno.test("a mapped step cannot run when the source response lacks the mapped value", async () => {
  const proto = protocol({
    name: "OptionalSource",
    initial: "exchange",
    steps: {
      exchange: step({
        name: "exchange",
        request: z.object({}),
        response: z.object({ refresh_token: z.string().optional() }),
      }),
      refresh: mappedStep({
        name: "refresh",
        dependsOn: "exchange",
        requestMapping: {
          refresh_token: fromStep("exchange", "refresh_token"),
        },
        requestSchema: z.object({ refresh_token: z.string().optional() }),
        response: z.object({}),
      }),
    },
  });

  const executor = createMockExecutor(proto, { exchange: {}, refresh: {} });
  const { session } = await createSession(proto, executor).execute(
    "exchange",
    {},
  );

  // The response has no refresh_token. Before, the field was then required
  // to be undefined and a request without it passed.
  let message = "";
  try {
    // @ts-expect-error refresh_token is optional in the response of
    // "exchange", so "refresh" is not available until that is narrowed.
    await session.execute("refresh", {});
  } catch (error) {
    message = (error as Error).message;
  }
  assertEquals(
    message,
    'Cannot execute "refresh": field "refresh_token" is mapped from "exchange.refresh_token", which the response of "exchange" does not contain',
  );
});

// =============================================================================
// Structure: names, dependencies, cycles
// =============================================================================

const empty = z.object({});
const first = step({
  name: "first",
  request: empty,
  response: z.object({ x: z.string() }),
});

function dependsOn(name: string, on: string) {
  return {
    __kind: "dependent_step",
    name,
    dependsOn: on,
    request: () => empty,
    response: empty,
  };
}

function structure(steps: Record<string, unknown>, extra = {}) {
  return { __kind: "protocol", name: "P", initial: "first", steps, ...extra };
}

Deno.test("validateProtocol rejects an initial step that is not a step", () => {
  assertEquals(errorsOf(structure({ first }, { initial: "start" })), [
    'Initial step "start" not found in steps',
  ]);
});

Deno.test("validateProtocol rejects a terminal step that is not a step", () => {
  assertEquals(
    errorsOf(structure({ first }, { terminal: ["first", "end"] })),
    ['Terminal step "end" not found in steps'],
  );
});

Deno.test("validateProtocol rejects a dependency on a step that does not exist", () => {
  assertEquals(
    errorsOf(structure({ first, second: dependsOn("second", "ghost") })),
    [`Step "second" depends on "ghost" which doesn't exist`],
  );
});

Deno.test("validateProtocol rejects a mapping from a step that does not exist", () => {
  const second = {
    __kind: "mapped_step",
    name: "second",
    dependsOn: "first",
    requestSchema: z.object({ x: z.string() }),
    requestMapping: { x: fromStep("ghost", "x") },
    response: empty,
  };
  assertEquals(errorsOf(structure({ first, second })), [
    `Step "second" depends on "ghost" which doesn't exist`,
  ]);
});

Deno.test("validateProtocol rejects a dependency cycle", () => {
  const errors = errorsOf(
    structure({
      first,
      second: dependsOn("second", "third"),
      third: dependsOn("third", "second"),
    }),
  );
  assertEquals(errors, ['Circular dependency detected involving "second"']);
});

Deno.test("validateProtocol rejects a step that depends on itself", () => {
  assertEquals(
    errorsOf(structure({ first, second: dependsOn("second", "second") })),
    ['Circular dependency detected involving "second"'],
  );
});

Deno.test("validateProtocol reports every problem, not the first", () => {
  const errors = errorsOf(
    structure(
      { first, second: dependsOn("renamed", "ghost") },
      { initial: "start", terminal: ["end"] },
    ),
  );
  assertEquals(errors.length, 4, errors.join("\n"));
});

Deno.test("a mapping through prefix() takes text or a number and gives the prefixed text", async () => {
  type Steps = { login: typeof login };
  type Problems<M, TRequest> = MappingProblems<Steps, M, TRequest>;
  type Prefixed<S extends string, P extends string, T extends string> = {
    readonly __kind: "field_mapping";
    readonly step: S;
    readonly path: P;
    readonly via: { readonly name: "prefix"; readonly text: T };
  };
  // Text to text, and to a field that says what it starts with.
  assertType<
    Equal<
      Problems<
        { authorization: Prefixed<"login", "session.token", "Bearer "> },
        { authorization: string }
      >,
      never
    >
  >();
  assertType<
    Equal<
      Problems<
        { authorization: Prefixed<"login", "session.token", "Bearer "> },
        { authorization: `Bearer ${string}` }
      >,
      never
    >
  >();
  // Not text: an object, or a field that is not text.
  assertType<
    Equal<
      Problems<
        { authorization: Prefixed<"login", "session", "Bearer "> },
        { authorization: string }
      >,
      '"login.session" is not text or a number, which prefix() takes'
    >
  >();
  assertType<
    Equal<
      Problems<
        { count: Prefixed<"login", "session.token", "Bearer "> },
        { count: number }
      >,
      '"count" does not take "Bearer " followed by "login.session.token"'
    >
  >();
  assertType<
    Equal<
      Problems<
        { authorization: Prefixed<"login", "session.token", "Bearer "> },
        { authorization: `Basic ${string}` }
      >,
      '"authorization" does not take "Bearer " followed by "login.session.token"'
    >
  >();

  // The same, for a protocol built without the types.
  const profile = (
    requestSchema: z.ZodType,
    path: string,
  ) =>
    mappedStep({
      name: "profile",
      dependsOn: "login",
      requestMapping: {
        authorization: fromStep("login", path, prefix("Bearer ")),
      },
      requestSchema,
      response: z.object({}),
    });
  const proto = (step: unknown) => ({
    __kind: "protocol",
    name: "Prefixed",
    initial: "login",
    steps: { login, profile: step },
  });
  assertEquals(
    errorsOf(
      proto(profile(z.object({ authorization: z.string() }), "session.token")),
    ),
    [],
  );
  assertEquals(
    errorsOf(proto(profile(z.object({ authorization: z.number() }), "type"))),
    [
      'Step "profile" maps field "authorization" (number) through prefix(), which gives text',
    ],
  );
  assertEquals(
    errorsOf(
      proto(
        profile(
          z.object({ authorization: z.string() }),
          "roles.0.name",
        ),
      ),
    ),
    [],
  );

  // In a session: filled in, or checked when given.
  const signIn = step({
    name: "signIn",
    request: z.object({ user: z.string() }),
    response: z.object({ token: z.string() }),
  });
  const proto2 = protocol({
    name: "Bearer",
    initial: "signIn",
    steps: {
      signIn,
      profile: mappedStep({
        name: "profile",
        dependsOn: "signIn",
        requestMapping: {
          authorization: fromStep("signIn", "token", prefix("Bearer ")),
        },
        requestSchema: z.object({ authorization: z.string() }),
        response: z.object({ seen: z.string() }),
      }),
    },
  });
  const requests: unknown[] = [];
  const executor = createMockExecutor(proto2, {
    signIn: { token: "t1" },
    profile: (request: unknown) => {
      requests.push(request);
      return { seen: "yes" };
    },
  });
  const { session } = await createSession(proto2, executor).execute(
    "signIn",
    { user: "ada" },
  );
  await session.execute("profile", {});
  await session.execute("profile", { authorization: "Bearer t1" });
  assertEquals(requests, [
    { authorization: "Bearer t1" },
    { authorization: "Bearer t1" },
  ]);
  let refused: string | undefined;
  try {
    await session.execute("profile", { authorization: "t1" });
  } catch (error) {
    refused = (error as Error).message;
  }
  // The issue names the value the field has to have.
  assertEquals(refused?.includes("Bearer t1"), true, refused);
});
