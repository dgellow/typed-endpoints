import { z } from "zod";
import { withHeaders } from "@/core/handlers.ts";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";

export const handler = createApiHandlers({
  // A 201 that says where the thing is, and a 503 that may say when to
  // come back.
  POST: endpoint({
    public: true,
    response: z.object({ id: z.string() }),
    status: 201,
    responseHeaders: z.object({ location: z.string() }),
    responses: {
      503: {
        schema: z.object({ error: z.string() }),
        headers: z.object({ "retry-after": z.string().optional() }),
      },
    },
    handler: () => withHeaders({ id: "1" }, { location: "/api/things/1" }),
  }),
});
