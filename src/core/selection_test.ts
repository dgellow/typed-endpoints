import { assertEquals, assertThrows } from "@std/assert";
import { z } from "zod";

import { arbitrary, seededRandom } from "./arbitrary.ts";
import { applyDependentResponse } from "./dependent.ts";
import {
  applySelection,
  parseSelect,
  selection,
  selectionIssues,
  selectOf,
  SelectSyntaxError,
} from "./selection.ts";
import type {
  ParseSelect,
  Selected,
  SelectError,
  SelectNode,
  SelectProblem,
} from "./selection_types.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
function assertType<_T extends true>(): void {}

const Author = z.object({ id: z.string(), name: z.string() });
const Post = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string().optional(),
  author: Author,
  reviewer: Author.nullable(),
  tags: z.array(z.string()),
  comments: z.array(z.object({ text: z.string(), by: Author })),
});
type Post = z.output<typeof Post>;

// -----------------------------------------------------------------------------
// The two parsers agree
// -----------------------------------------------------------------------------

/**
 * `expected` has to be a value of the type the type-level parser gives
 * for `text`, and the runtime parser has to return it: one literal checked
 * against both.
 */
function sameTree<const S extends string>(
  text: S,
  expected: ParseSelect<S>,
): void {
  assertEquals(parseSelect(text), expected as unknown as SelectNode[]);
}

const leaf = <const N extends string>(name: N) =>
  ({ name, children: undefined }) as const;

Deno.test("select: the type-level parser and the runtime parser give the same tree", () => {
  sameTree("id", [leaf("id")]);
  sameTree("id,title", [leaf("id"), leaf("title")]);
  sameTree(" id , title ", [leaf("id"), leaf("title")]);
  sameTree("*", [leaf("*")]);
  sameTree("author(name)", [{ name: "author", children: [leaf("name")] }]);
  sameTree("author ( id , name ) , id", [
    { name: "author", children: [leaf("id"), leaf("name")] },
    leaf("id"),
  ]);
  sameTree("a(b(c(d)))", [{
    name: "a",
    children: [{
      name: "b",
      children: [{ name: "c", children: [leaf("d")] }],
    }],
  }]);
  sameTree("id,author(name,posts(title)),comments(text,by(name))", [
    leaf("id"),
    {
      name: "author",
      children: [leaf("name"), {
        name: "posts",
        children: [leaf("title")],
      }],
    },
    {
      name: "comments",
      children: [leaf("text"), { name: "by", children: [leaf("name")] }],
    },
  ]);
  sameTree("snake_case,kebab-case,with.dot,UPPER,x1", [
    leaf("snake_case"),
    leaf("kebab-case"),
    leaf("with.dot"),
    leaf("UPPER"),
    leaf("x1"),
  ]);
});

/** The message of a type-level `SelectError`. */
type MessageOf<T> = T extends SelectError<infer M> ? M : never;

/**
 * `message` has to be the message the type-level parser gives for `text`,
 * and the runtime parser has to throw it.
 */
function sameError<const S extends string>(
  text: S,
  message: MessageOf<ParseSelect<S>>,
): void {
  const error = assertThrows(() => parseSelect(text), SelectSyntaxError);
  assertEquals(error.message.startsWith(message), true, error.message);
}

Deno.test("select: the two parsers reject the same strings for the same reason", () => {
  sameError("id,author(name", 'missing ")" after "author("');
  sameError("a(b(c)", 'missing ")" after "a("');
  sameError("id)", 'unexpected ")"');
  sameError("id name", 'unexpected "name"');
  sameError("author(name))", 'unexpected ")"');

  // Where a name is missing, the type says what follows; the runtime says
  // where. Both say a name was expected.
  for (const text of ["", " ", "id,", ",id", "id,,title", "author()", "(id)"]) {
    const error = assertThrows(() => parseSelect(text), SelectSyntaxError);
    assertEquals(error.message.startsWith("expected a field name"), true, text);
  }
  assertType<
    Equal<
      ParseSelect<"id,,title">,
      SelectError<'expected a field name at ",title"'>
    >
  >();
  assertType<
    Equal<ParseSelect<"">, SelectError<'expected a field name at ""'>>
  >();
  assertType<
    Equal<ParseSelect<"author()">, SelectError<'expected a field name at ")"'>>
  >();
});

Deno.test("select: a syntax error says where", () => {
  const error = assertThrows(
    () => parseSelect("id,author(name"),
    SelectSyntaxError,
  );
  assertEquals(error.position, 14);
  assertEquals(error.message, 'missing ")" after "author(" (at position 14)');
});

// -----------------------------------------------------------------------------
// Against a schema
// -----------------------------------------------------------------------------

/**
 * `expected` has to be the messages the types give for `text` against
 * `Post`, and the runtime check has to return them.
 */
function sameIssues<const S extends string>(
  text: S,
  ...expected: MessageOf<SelectProblem<Post, S>>[]
): void {
  assertEquals(
    selectionIssues(Post, parseSelect(text)).sort(),
    [...expected].sort(),
  );
}

Deno.test("select: types and runtime find the same problems in a selection", () => {
  sameIssues("id,nope", '"nope" is not a field');
  sameIssues("author(age)", '"author.age" is not a field');
  sameIssues("comments(by(phone))", '"comments.by.phone" is not a field');
  sameIssues("title(length)", '"title" has no fields to select');
  sameIssues("tags(x)", '"tags" has no fields to select');
  sameIssues(
    "nope,author(age),tags(x)",
    '"nope" is not a field',
    '"author.age" is not a field',
    '"tags" has no fields to select',
  );

  // Nothing wrong: no problem type, no issue.
  assertType<
    Equal<SelectProblem<Post, "id,author(name),reviewer(id)">, never>
  >();
  assertEquals(
    selectionIssues(Post, parseSelect("id,author(name),reviewer(id)")),
    [],
  );
  assertType<Equal<SelectProblem<Post, "*,comments(*)">, never>>();
  assertEquals(selectionIssues(Post, parseSelect("*,comments(*)")), []);
  // A string that is not a literal: nothing can be said at compile time.
  assertType<Equal<SelectProblem<Post, string>, never>>();

  // A union of literals is checked member by member.
  assertType<
    Equal<SelectProblem<Post, "id" | "title,author(name)">, never>
  >();
  assertType<
    Equal<
      SelectProblem<Post, "id" | "nope" | "author(">,
      | SelectError<'"nope" is not a field'>
      | SelectError<'expected a field name at ""'>
    >
  >();
});

Deno.test("select: the selected type is what the selected value has", () => {
  const post: Post = {
    id: "p1",
    title: "T",
    body: "B",
    author: { id: "u1", name: "Ada" },
    reviewer: null,
    tags: ["a"],
    comments: [{ text: "hi", by: { id: "u2", name: "Grace" } }],
  };

  /** Apply a selection, typed by the type-level result. */
  const pick = <const S extends string>(
    text: S,
  ): Selected<Post, Extract<ParseSelect<S>, readonly SelectNode[]>> =>
    applySelection(post, parseSelect(text)) as never;

  const a = pick("id,author(name),comments(by(name))");
  assertType<
    Equal<
      typeof a,
      {
        id: string;
        author: { name: string };
        comments: { by: { name: string } }[];
      }
    >
  >();
  assertEquals(a, {
    id: "p1",
    author: { name: "Ada" },
    comments: [{ by: { name: "Grace" } }],
  });

  const b = pick("body,reviewer(name)");
  assertType<
    Equal<
      typeof b,
      { body?: string | undefined; reviewer: { name: string } | null }
    >
  >();
  assertEquals(b, { body: "B", reviewer: null });

  const c = pick("*,author(id)");
  assertEquals(c.author, { id: "u1" });
  assertEquals(c.title, "T");
  assertEquals(Object.keys(c).sort(), Object.keys(post).sort());

  // The order of the string does not matter; duplicate sibling fields merge
  // canonically to match the type-level `Selected<T, TNodes>` semantics.
  assertEquals(pick("title,id"), { id: "p1", title: "T" });

  // Theorem 4b (QueryEvolution.lean): duplicate field selection soundness!
  const dupMerged = pick("author(id),author(name)");
  assertType<
    Equal<typeof dupMerged, { author: { id: string; name: string } }>
  >();
  assertEquals(dupMerged, { author: { id: "u1", name: "Ada" } });

  const dupWholeFirst = pick("author,author(name)");
  assertType<
    Equal<typeof dupWholeFirst, { author: { id: string; name: string } }>
  >();
  assertEquals(dupWholeFirst, { author: { id: "u1", name: "Ada" } });

  const dupWholeSecond = pick("author(name),author");
  assertType<
    Equal<typeof dupWholeSecond, { author: { id: string; name: string } }>
  >();
  assertEquals(dupWholeSecond, { author: { id: "u1", name: "Ada" } });

  const dupNested = pick("comments(by(id)),comments(by(name))");
  assertType<
    Equal<
      typeof dupNested,
      { comments: { by: { id: string; name: string } }[] }
    >
  >();
  assertEquals(dupNested, { comments: [{ by: { id: "u2", name: "Grace" } }] });
});

// -----------------------------------------------------------------------------
// Builders
// -----------------------------------------------------------------------------

Deno.test("selectOf: the query schema refuses a string that does not fit", () => {
  const schema = z.object({ select: selectOf(Post) });

  assertEquals(schema.safeParse({}).success, true);
  assertEquals(schema.safeParse({ select: "id,author(name)" }).success, true);

  const messages = (select: string) => {
    const result = schema.safeParse({ select });
    return result.success ? [] : result.error.issues.map((i) => i.message);
  };
  assertEquals(messages("id,nope"), ['"nope" is not a field']);
  assertEquals(messages("author(age),tags(x)"), [
    '"author.age" is not a field',
    '"tags" has no fields to select',
  ]);
  assertEquals(messages("id,author(name"), [
    'missing ")" after "author(" (at position 14)',
  ]);
});

Deno.test("selection: the schema accepts every selection of the object", () => {
  const schema = selection(Post, "select");
  const random = seededRandom(11);

  /** A random selection of what a schema describes. */
  const pickSome = (shape: Record<string, z.ZodType>): SelectNode[] => {
    const nodes: SelectNode[] = [];
    for (const [name, field] of Object.entries(shape)) {
      if (random() < 0.4) continue;
      let inner: z.ZodType = field;
      while (!(inner instanceof z.ZodObject)) {
        if (inner instanceof z.ZodArray) inner = inner.element as z.ZodType;
        else if (inner instanceof z.ZodNullable) {
          inner = inner.unwrap() as z.ZodType;
        } else break;
      }
      const children = inner instanceof z.ZodObject && random() < 0.7
        ? pickSome(inner.shape)
        : undefined;
      // An empty selection cannot be written.
      nodes.push({
        name,
        children: children && children.length > 0 ? children : undefined,
      });
    }
    return nodes;
  };
  const write = (nodes: readonly SelectNode[]): string =>
    nodes.map((node) =>
      node.children ? `${node.name}(${write(node.children)})` : node.name
    ).join(",");

  for (let i = 0; i < 200; i++) {
    const nodes = pickSome(Post.shape);
    if (nodes.length === 0) continue;
    const text = write(nodes);

    // Written and read back, a selection is itself.
    assertEquals(parseSelect(text), nodes, text);
    assertEquals(selectionIssues(Post, nodes), [], text);

    // Any post, cut down to it, is a valid response.
    const post = Post.parse(arbitrary(Post, { random }));
    const cut = applySelection(post, nodes);
    assertEquals(schema.safeParse(cut).success, true, text);

    // What the handler path does with a complete object is the same.
    assertEquals(
      applyDependentResponse(schema, post, { select: text }),
      cut,
      text,
    );
  }
});

Deno.test("selection: without a select string the response is left as it is", () => {
  const schema = z.object({ data: z.array(selection(Post, "select")) });
  const post = Post.parse(arbitrary(Post, { seed: 3 }));
  assertEquals(applyDependentResponse(schema, { data: [post] }, {}), {
    data: [post],
  });
  assertEquals(
    applyDependentResponse(schema, { data: [post] }, { select: "id" }),
    { data: [{ id: post.id }] },
  );
});

Deno.test("selectOf rejects Object.prototype keys like toString and constructor", () => {
  const s = selectOf(Post);
  assertEquals(s.safeParse("toString").success, false);
  assertEquals(s.safeParse("constructor").success, false);
  assertEquals(s.safeParse("id,hasOwnProperty").success, false);
});

Deno.test("selection: ignores inherited Object.prototype keys and handles own __proto__ safely", () => {
  const plain = { id: "p1", title: "Safe" };
  const pickedInherited = applySelection(
    plain,
    parseSelect("id,toString,constructor,valueOf"),
  ) as Record<string, unknown>;
  assertEquals(Object.keys(pickedInherited), ["id"]);
  assertEquals(Object.hasOwn(pickedInherited, "toString"), false);
  assertEquals(Object.hasOwn(pickedInherited, "constructor"), false);
  assertEquals(Object.hasOwn(pickedInherited, "valueOf"), false);

  // JSON.parse produces an own enumerable "__proto__" data property.
  const withOwnProto = JSON.parse(
    '{"id":"p1","__proto__":{"polluted":true}}',
  ) as Record<string, unknown>;
  const pickedExplicit = applySelection(
    withOwnProto,
    parseSelect("id,__proto__"),
  ) as Record<string, unknown>;
  assertEquals(Object.getPrototypeOf(pickedExplicit), Object.prototype);
  assertEquals(Object.hasOwn(pickedExplicit, "__proto__"), true);
  assertEquals(
    Object.getOwnPropertyDescriptor(pickedExplicit, "__proto__")?.value,
    { polluted: true },
  );
  assertEquals(({} as Record<string, unknown>).polluted, undefined);

  const pickedWildcard = applySelection(
    withOwnProto,
    parseSelect("*,id"),
  ) as Record<string, unknown>;
  assertEquals(Object.getPrototypeOf(pickedWildcard), Object.prototype);
  assertEquals(Object.hasOwn(pickedWildcard, "__proto__"), true);
  assertEquals(
    Object.getOwnPropertyDescriptor(pickedWildcard, "__proto__")?.value,
    { polluted: true },
  );

  // L1: Type-level `SelectProblem` treats TypeScript tuples as opaque leaf values
  // (matching runtime `selectionIssues`), rejecting sub-selection into tuple fields!
  const WithTuple = z.object({
    id: z.string(),
    pair: z.tuple([Author, z.number()]),
  });
  type WithTuple = z.output<typeof WithTuple>;
  assertType<
    Equal<
      SelectProblem<WithTuple, "pair(id)">,
      SelectError<'"pair" has no fields to select'>
    >
  >();
  assertEquals(selectionIssues(WithTuple, parseSelect("pair(id)")), [
    '"pair" has no fields to select',
  ]);
  assertType<Equal<SelectProblem<WithTuple, "id,pair">, never>>();
  assertEquals(selectionIssues(WithTuple, parseSelect("id,pair")), []);
});
