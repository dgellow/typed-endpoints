import { z } from "zod";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";

export const handler = createApiHandlers({
  // Who is asking: the token of a bearer credential, which has to be
  // there, and two headers that may be. Header names are lower-case, as
  // a server has them whatever case they were sent in.
  GET: endpoint({
    headers: z.object({
      authorization: z.string().regex(/^Bearer \S+$/),
      // Text, read as a number.
      "x-attempt": z.coerce.number().int().min(1).default(1),
      "x-trace-id": z.uuid().optional(),
    }),
    response: z.object({
      token: z.string(),
      attempt: z.number().int(),
      traceId: z.string().optional(),
    }),
    handler: (_request, { headers }) => ({
      token: headers.authorization.slice("Bearer ".length),
      attempt: headers["x-attempt"],
      ...(headers["x-trace-id"] !== undefined &&
        { traceId: headers["x-trace-id"] }),
    }),
  }),
});
