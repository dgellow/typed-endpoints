import { z } from "zod";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";

const Params = z.object({ id: z.string(), postId: z.string() });
const Published = z.object({
  postId: z.string(),
  how: z.string(),
  notify: z.boolean(),
});

// Methods that carry no body: the call takes none, and its options are
// not read as one.
export const handler = createApiHandlers({
  POST: endpoint({
    params: Params,
    query: z.object({ notify: z.stringbool().default(false) }),
    response: Published,
    handler: (_request, { params, query }) => ({
      postId: params.postId,
      how: "published",
      notify: query.notify,
    }),
  }),
  PUT: endpoint({
    params: Params,
    response: Published,
    handler: (_request, { params }) => ({
      postId: params.postId,
      how: "republished",
      notify: false,
    }),
  }),
  PATCH: endpoint({
    params: Params,
    response: Published,
    handler: (_request, { params }) => ({
      postId: params.postId,
      how: "touched",
      notify: false,
    }),
  }),
});
