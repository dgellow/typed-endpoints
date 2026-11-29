"""The fixture API of e2e_tests/fixtures/conformance, in Python.

The handlers do what the TypeScript handlers of the fixture do. Models,
`Handlers` and `create_app()` come from `api_generated.py`, which the
generator writes from the TypeScript routes.
"""

import asyncio
from collections.abc import AsyncIterator
from typing import Any

import api_generated as api

Note = api.Note


class BackendError(RuntimeError):
    """A failure that is not part of the contract."""


class Notes:
    """Implements `api.Handlers` with the notes in memory."""

    def __init__(self) -> None:
        """Start with no notes."""
        self.notes: dict[str, Note] = {}
        self.created = 0
        # Counted up on every write, so that a note's ETag changes with it.
        self.revisions: dict[str, int] = {}
        self.revision = 0

    async def notes_list(self, query: api.NotesListQuery) -> api.NotesListResult:
        """List the notes that carry every given tag, a page at a time."""
        wanted = query.tag or []
        matching = sorted(
            (
                note
                for note in self.notes.values()
                if all(tag in note.tags for tag in wanted)
                and (query.cursor is None or note.id > query.cursor)
            ),
            key=lambda note: note.id,
        )
        items = matching[: query.limit]
        # No cursor on the last page: None, which is not written.
        more = len(matching) > len(items)
        return api.NotesListResponse(items=items, cursor=items[-1].id if more else None)

    async def notes_create(self, body: api.NotesCreateBody) -> api.NotesCreateResult:
        """Create a note; a title is taken once."""
        for note in self.notes.values():
            if note.title == body.title:
                return api.Fail(
                    409, api.NotesCreateError409(error="conflict", title=body.title)
                )
        self.created += 1
        note = self._store(f"n{self.created}", 0, body)
        location = api.NotesCreateHeaders(location=f"/api/notes/{note.id}")
        return api.Reply(note, location)

    async def notes_retrieve(
        self, params: api.NotesRetrieveParams
    ) -> api.NotesRetrieveResult:
        """Give the note of that id, or say that there is none."""
        note = self.notes.get(params.id)
        if note is None:
            return api.Fail(404, api.NotFound(error="not_found", id=params.id))
        # The revision, quoted (RFC 9110, 8.8.3).
        etag = f'"{self.revisions[params.id]}"'
        return api.Reply(note, api.NotesRetrieveHeaders(etag=etag))

    async def notes_update(
        self, params: api.NotesUpdateParams, body: api.NotesUpdateBody
    ) -> api.NotesUpdateResult:
        """Replace what the body speaks about, keeping the likes, or create."""
        current = self.notes.get(params.id)
        if current is None:
            return api.Ok(201, self._store(params.id, 0, body))
        return self._store(params.id, current.likes, body)

    async def notes_delete(
        self, params: api.NotesDeleteParams, body: api.NotesDeleteBody
    ) -> api.NotesDeleteResult:
        """Delete the note of that id, for the reason given."""
        if self.notes.pop(params.id, None) is None:
            return api.Fail(404, api.NotFound(error="not_found", id=params.id))
        return api.NotesDeleteResponse(deleted=True, reason=body.reason)

    async def notes_likes_create(
        self, params: api.NotesLikesCreateParams
    ) -> api.NotesLikesCreateResult:
        """Add a like to the note of that id; nothing to answer with."""
        note = self.notes.get(params.id)
        if note is None:
            return api.Fail(404, api.NotFound(error="not_found", id=params.id))
        self._save(note.model_copy(update={"likes": note.likes + 1}))
        return None

    async def echo_retrieve(
        self, params: api.EchoRetrieveParams
    ) -> api.EchoRetrieveResult:
        """Give back the path, whole and in segments; what it has, as headers.

        For a path that starts with as/, the rest is the media type of the body.
        """
        if params.path == "fail":
            message = "the backend is down"
            raise BackendError(message)
        segments = params.path.split("/")
        headers = api.EchoRetrieveHeaders(
            x_segments=len(segments),
            x_share=1 / len(segments),
            x_nested=len(segments) > 1,
        )
        if segments[0] == "say":
            headers.x_said = "/".join(segments[1:])
        if segments[0] == "as":
            headers.content_type = "/".join(segments[1:])
        return api.Reply(
            api.EchoRetrieveResponse(path=params.path, segments=segments), headers
        )

    async def shapes_create(self, body: api.ShapesCreateBody) -> api.ShapesCreateResult:
        """Give the area of a shape."""
        shape = body.shape
        if isinstance(shape, api.ShapesCreateBodyShapeCircle):
            area = 3 * shape.radius * shape.radius
        else:
            area = shape.width * shape.height
        return api.ShapesCreateResponse(
            area=area,
            kind=shape.kind,
            from_=body.from_,
            # The same class in the request and in the response.
            meta=body.meta,
            unit=body.unit,
            note=body.note,
        )

    async def odd_create(self, body: api.OddCreateBody) -> api.OddCreateResult:
        """Give back what was sent."""
        # What was sent, and the default the body's model filled in.
        sent = body.model_dump(by_alias=True, exclude_unset=True)
        return api.OddCreateResponse.model_validate({**sent, "limit": body.limit})

    async def trees_create(self, body: api.TreesCreateBody) -> api.TreesCreateResult:
        """Give the depth of a tree, and the tree."""

        def depth(tree: api.TreesCreateBody) -> int:
            return 1 + max((depth(child) for child in tree.children), default=0)

        return api.TreesCreateResponse(depth=depth(body), root=body)

    async def ticks_list(
        self, query: api.TicksListQuery, last_event_id: str | None
    ) -> AsyncIterator[api.TicksListEvent]:
        """Count up to `query.count`, an event per number, then say the total."""
        if query.pause is not None:
            await asyncio.sleep(query.pause / 1000)
        # A client that reconnects continues after the event it has.
        start = 0
        if last_event_id is not None:
            # An id that is not one of this stream's: nothing follows it.
            start = int(last_event_id) + 1 if last_event_id.isdecimal() else query.count
        for n in range(start, query.count):
            if last_event_id is None and n == query.fail_at:
                message = "backend went away"
                raise BackendError(message)
            if n == query.bad_at:
                # Built unchecked: an event its model rejects.
                yield api.TicksListTickEvent(
                    data=api.TicksListTickData.model_construct(n="not a number")
                )
            yield api.TicksListTickEvent(data=api.TicksListTickData(n=n), id=str(n))
        yield api.TicksListDoneEvent(data=api.TicksListDoneData(total=query.count))

    async def whoami_list(
        self, headers: api.WhoamiListRequestHeaders
    ) -> api.WhoamiListResult:
        """Say who is asking: the token of the credential, and the attempt."""
        return api.WhoamiListResponse(
            token=headers.authorization.removeprefix("Bearer "),
            attempt=headers.x_attempt,
            trace_id=headers.x_trace_id,
        )

    async def edges_list(self, query: api.EdgesListQuery) -> api.EdgesListResult:
        """Give back the labels of the query."""
        return api.EdgesListResponse(labels=query.label)

    async def edges_create(self, body: api.EdgesCreateBody) -> api.EdgesCreateResult:
        """Say which members arrived; give `maybe` and `count` back."""
        answer: dict[str, Any] = {"received": sorted(body.model_fields_set)}
        if "maybe" in body.model_fields_set:
            answer["maybe"] = body.maybe
        if body.count is not None:
            answer["count"] = body.count
        return api.EdgesCreateResponse.model_validate(answer)

    def _store(self, note_id: str, likes: int, body: api.NotesCreateBody) -> Note:
        # A `pinned` the body left out is None, and the note leaves it out.
        note = Note(
            id=note_id,
            likes=likes,
            title=body.title,
            tags=body.tags,
            pinned=body.pinned,
        )
        self._save(note)
        return note

    def _save(self, note: Note) -> None:
        """Store a note, under a new revision."""
        self.revision += 1
        self.notes[note.id] = note
        self.revisions[note.id] = self.revision


app = api.create_app(Notes())
