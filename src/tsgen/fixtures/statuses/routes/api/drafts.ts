import { z } from "zod";
import { ok } from "@/core/handlers.ts";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";

const Draft = z.object({ id: z.string(), text: z.string() });

export const handler = createApiHandlers({
  // An upsert: 200 when it replaces, 201 when it creates.
  PUT: endpoint({
    body: Draft,
    response: Draft,
    responses: { 201: Draft.extend({ created: z.literal(true) }) },
    handler: (_request, { body }) => ok(201, { ...body, created: true }),
  }),
  // A status of its own and nothing else.
  POST: endpoint({
    body: Draft,
    response: Draft,
    status: 201,
    handler: (_request, { body }) => body,
  }),
  // No body: the call resolves with nothing.
  DELETE: endpoint({ status: 204, handler: () => {} }),
});
