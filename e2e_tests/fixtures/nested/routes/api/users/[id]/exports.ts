import { z } from "zod";
import {
  createApiHandlers,
  endpoint,
  withHeaders,
} from "@/integrations/fetch.ts";

const Params = z.object({ id: z.string() });

// Answers without a body: work accepted, and where to look for it (202);
// work cancelled (204, the default).
export const handler = createApiHandlers({
  POST: endpoint({
    params: Params,
    status: 202,
    responseHeaders: z.object({ location: z.string() }),
    handler: (_request, { params }) =>
      withHeaders(undefined, { location: `/api/users/${params.id}/exports/1` }),
  }),
  DELETE: endpoint({
    params: Params,
    handler: () => {},
  }),
});
