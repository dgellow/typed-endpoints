import { z } from "zod";
import { fail, ok, withHeaders } from "@/core/handlers.ts";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";
import {
  ETag,
  etagOf,
  Note,
  NoteBody,
  notes,
  NotFound,
  save,
} from "../../../model.ts";

const Params = z.object({ id: z.string() });

export const handler = createApiHandlers({
  // The note, and its ETag, which changes when the note does.
  GET: endpoint({
    params: Params,
    response: Note,
    responseHeaders: ETag,
    responses: { 404: NotFound },
    handler: (_request, { params }) => {
      const note = notes.get(params.id);
      if (!note) return fail(404, { error: "not_found", id: params.id });
      return withHeaders(note, { etag: etagOf(params.id) });
    },
  }),
  // Replaces what the body speaks about; keeps `likes`: 200. Creates the
  // note if there is none: 201.
  PUT: endpoint({
    params: Params,
    body: NoteBody,
    response: Note,
    responses: { 201: Note },
    handler: (_request, { params, body }) => {
      const current = notes.get(params.id);
      const note = { id: params.id, likes: current?.likes ?? 0, ...body };
      save(note);
      return current ? note : ok(201, note);
    },
  }),
  // A DELETE that says why in its body.
  DELETE: endpoint({
    params: Params,
    body: z.object({ reason: z.string().min(3) }),
    response: z.object({ deleted: z.literal(true), reason: z.string() }),
    responses: { 404: NotFound },
    handler: (_request, { params, body }) =>
      notes.delete(params.id)
        ? { deleted: true as const, reason: body.reason }
        : fail(404, { error: "not_found", id: params.id }),
  }),
});
