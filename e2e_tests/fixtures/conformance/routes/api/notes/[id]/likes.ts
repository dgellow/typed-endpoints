import { z } from "zod";
import { fail } from "@/core/handlers.ts";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";
import { notes, NotFound } from "../../../../model.ts";

export const handler = createApiHandlers({
  // Adds a like. There is nothing to answer with: 204, no body.
  POST: endpoint({
    params: z.object({ id: z.string() }),
    responses: { 404: NotFound },
    handler: (_request, { params }) => {
      const note = notes.get(params.id);
      if (!note) return fail(404, { error: "not_found", id: params.id });
      notes.set(params.id, { ...note, likes: note.likes + 1 });
    },
  }),
});
