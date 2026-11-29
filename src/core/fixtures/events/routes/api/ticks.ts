import { z } from "zod";
import { createApiHandlers, sseEndpoint } from "@/integrations/fetch.ts";

export const handler = createApiHandlers({
  // A stream with one event.
  GET: sseEndpoint({
    public: true,
    events: { tick: z.object({ n: z.number().int() }) },
    async *handler() {
      yield { event: "tick", data: { n: 1 } };
    },
  }),
});
