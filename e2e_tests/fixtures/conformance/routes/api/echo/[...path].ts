import { z } from "zod";
import {
  createApiHandlers,
  endpoint,
  withHeaders,
} from "@/integrations/fetch.ts";

export const handler = createApiHandlers({
  // A catch-all: the parameter keeps its slashes. The headers say what the
  // path has, as text: a number, a fraction, a boolean and, for a path that
  // starts with `say/`, the rest of it. For a path that starts with `as/`,
  // the rest is the media type of the body.
  GET: endpoint({
    params: z.object({ path: z.string() }),
    response: z.object({ path: z.string(), segments: z.array(z.string()) }),
    responseHeaders: z.object({
      "x-segments": z.number().int(),
      "x-share": z.number(),
      "x-nested": z.boolean(),
      "x-said": z.string().optional(),
      "content-type": z.string().optional(),
    }),
    handler: (_request, { params }) => {
      // A failure that is not part of the contract.
      if (params.path === "fail") throw new Error("the backend is down");
      const segments = params.path.split("/");
      return withHeaders({ path: params.path, segments }, {
        "x-segments": segments.length,
        "x-share": 1 / segments.length,
        "x-nested": segments.length > 1,
        ...(segments[0] === "say" && { "x-said": segments.slice(1).join("/") }),
        ...(segments[0] === "as" && {
          "content-type": segments.slice(1).join("/"),
        }),
      });
    },
  }),
});
