import { z } from "zod";
import { createApiHandlers, sseEndpoint } from "@/integrations/fetch.ts";

interface Thread {
  text: string;
  replies: Thread[];
}

// Refers to itself: its JSON Schema has definitions of its own.
const Thread: z.ZodType<Thread> = z.object({
  text: z.string(),
  get replies() {
    return z.array(Thread);
  },
});

export const handler = createApiHandlers({
  // A stream with several events, one of them recursive.
  GET: sseEndpoint({
    public: true,
    operationId: "feedSubscribe",
    query: z.object({ from: z.string().optional() }),
    events: {
      post: z.object({ id: z.string(), text: z.string() }),
      thread: Thread,
    },
    async *handler() {
      yield { event: "post", data: { id: "1", text: "hello" } };
    },
  }),
});
