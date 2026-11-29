import { z } from "zod";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";

export const handler = createApiHandlers({
  // Who the caller is, from the headers it sends.
  GET: endpoint({
    headers: z.object({
      authorization: z.string().startsWith("Bearer "),
      "x-trace": z.string().optional(),
    }),
    response: z.object({ token: z.string(), trace: z.string().nullable() }),
    handler: (_request, { headers }) => ({
      token: headers.authorization.slice("Bearer ".length),
      trace: headers["x-trace"] ?? null,
    }),
  }),
});
