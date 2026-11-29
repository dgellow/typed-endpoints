import { z } from "zod";
import { withHeaders } from "@/core/handlers.ts";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";

export const handler = createApiHandlers({
  // A 201 that says where the thing is, and a 503 that may say when to
  // come back.
  POST: endpoint({
    public: true,
    // Request headers: one required, one that may be left out.
    headers: z.object({
      authorization: z.string(),
      "idempotency-key": z.string().optional(),
    }),
    response: z.object({ id: z.string() }),
    status: 201,
    responseHeaders: z.object({ location: z.string() }),
    responses: {
      503: {
        schema: z.object({ error: z.string() }),
        // Wrapped: the headers are the object inside.
        headers: z.object({ "retry-after": z.string().optional() }).readonly(),
      },
    },
    handler: () => withHeaders({ id: "1" }, { location: "/api/things/1" }),
  }),
  // Headers given in one shape and sent in another: the ones sent are the
  // output of the pipe.
  GET: endpoint({
    public: true,
    response: z.object({ count: z.number() }),
    responseHeaders: z.object({ count: z.number().int() })
      .transform(({ count }) => ({ "x-count": count }))
      .pipe(z.object({ "x-count": z.number() })),
    handler: () => withHeaders({ count: 2 }, { count: 2 }),
  }),
});
