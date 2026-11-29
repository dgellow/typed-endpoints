import { z } from "zod";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";

interface Tree {
  name: string;
  children: Tree[];
}

// Refers to itself through a getter, without a name.
const Tree: z.ZodType<Tree> = z.object({
  name: z.string(),
  get children() {
    return z.array(Tree);
  },
});

interface Comment {
  text: string;
  likes?: number | undefined;
  replies: Comment[];
}

// Refers to itself, under a name of its own. `likes` has a default, so
// the two sides of the schema differ.
const Comment: z.ZodType<Comment> = z.object({
  text: z.string(),
  likes: z.number().int().default(0),
  get replies() {
    return z.array(Comment);
  },
}).meta({ id: "Comment" });

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

// Refers to itself through z.lazy(), and is not an object.
const Json: z.ZodType<Json> = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.lazy(() => Json)),
  z.record(z.string(), z.lazy(() => Json)),
]);

export const handler = createApiHandlers({
  POST: endpoint({
    public: true,
    query: z.object({ tag: z.array(z.string()) }),
    body: Tree,
    // Not recursive itself: it holds recursive schemas.
    response: z.object({ root: Tree, depth: z.number().int(), extra: Json }),
    handler: (_request, { body }) => ({ root: body, depth: 1, extra: null }),
  }),
  PUT: endpoint({
    public: true,
    body: Comment,
    response: Comment,
    handler: (_request, { body }) => body,
  }),
});
