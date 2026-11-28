"""What the generated module does with what a handler returns.

The conformance tests cover handlers that keep to their types. These cover
handlers that do not: the generated router answers 500 and logs, and never
sends a body the operation does not declare.
"""

import asyncio
import json
import logging
import unittest
from typing import Any

from fastapi.responses import Response
from pydantic import TypeAdapter

import api_generated as api
import app

NOTE: TypeAdapter[Any] = TypeAdapter(api.Note)
ERRORS: dict[int, TypeAdapter[Any]] = {404: TypeAdapter(api.NotFound)}


async def _value(value: object) -> object:
    return value


def answer(
    value: object,
    response: TypeAdapter[Any] | None = NOTE,
    errors: dict[int, TypeAdapter[Any]] = ERRORS,
    headers: dict[int, TypeAdapter[Any]] | None = None,
) -> Response:
    """Answer a handler's result as the router does."""
    answers = api._Answers(  # pyright: ignore[reportPrivateUsage]
        response=response, declared=errors, headers=headers or {}
    )
    return asyncio.run(
        api._respond("GET /test", _value(value), answers)  # pyright: ignore[reportPrivateUsage]
    )


def respond(
    value: object,
    response: TypeAdapter[Any] | None = NOTE,
    errors: dict[int, TypeAdapter[Any]] = ERRORS,
    headers: dict[int, TypeAdapter[Any]] | None = None,
) -> tuple[int, Any]:
    """Status and body of what the router answers for a handler's result."""
    sent = answer(value, response, errors, headers)
    body = bytes(sent.body)
    return sent.status_code, json.loads(body) if body else None


class Respond(unittest.TestCase):
    def setUp(self) -> None:
        logging.disable(logging.ERROR)

    def tearDown(self) -> None:
        logging.disable(logging.NOTSET)

    def test_a_value_is_parsed_by_the_response_model(self) -> None:
        note = {"id": "1", "likes": 0, "title": "t", "tags": ["a"]}
        self.assertEqual(respond(note), (200, note))
        # A model instance is sent without the fields that were not set.
        self.assertEqual(respond(api.Note.model_validate(note)), (200, note))

    def test_none_is_a_member_left_out_unless_null_is_a_value_of_it(self) -> None:
        note: dict[str, object] = {"id": "1", "likes": 0, "title": "t", "tags": []}
        # `pinned` may be left out and is never null: None says "left out",
        # also when it was passed, and nothing is written.
        self.assertEqual(
            respond(api.Note(id="1", likes=0, title="t", tags=[], pinned=None)),
            (200, note),
        )
        # `maybe` may be left out or be null: set to None it is null, and not
        # set it is left out.
        edges: TypeAdapter[Any] = TypeAdapter(api.EdgesCreateResponse)
        self.assertEqual(
            respond(api.EdgesCreateResponse(received=[], maybe=None), edges),
            (200, {"received": [], "maybe": None}),
        )
        self.assertEqual(
            respond(api.EdgesCreateResponse(received=[], count=None), edges),
            (200, {"received": []}),
        )

    def test_a_value_the_model_rejects_is_a_500(self) -> None:
        rejected: list[Any] = [
            {"id": "1", "likes": 0, "title": "", "tags": []},
            {"id": "1", "likes": "0", "title": "t", "tags": []},
            None,
        ]
        for wrong in rejected:
            self.assertEqual(respond(wrong), (500, {"error": "Internal Server Error"}))

    def test_a_member_the_response_does_not_name_is_not_sent(self) -> None:
        # Dropped, as the TypeScript handlers drop it: not a 500.
        note: dict[str, object] = {"id": "1", "likes": 0, "title": "t", "tags": []}
        self.assertEqual(respond({**note, "secret": "x"}), (200, note))

    def test_a_model_instance_is_checked_again(self) -> None:
        # Pydantic trusts an instance. One built unchecked, or changed
        # after it was built, is not what its model describes.
        unchecked = api.Note.model_construct(id="1", likes=0, title="", tags=[])
        self.assertEqual(respond(unchecked), (500, {"error": "Internal Server Error"}))

        changed = api.Note(id="1", likes=0, title="t", tags=[])
        changed.title = ""
        self.assertEqual(respond(changed), (500, {"error": "Internal Server Error"}))

        failure = api.NotFound.model_construct(error="gone", id="1")
        self.assertEqual(
            respond(api.Fail(404, failure)), (500, {"error": "Internal Server Error"})
        )

    def test_a_declared_failure_is_sent_with_its_status(self) -> None:
        body = {"error": "not_found", "id": "1"}
        self.assertEqual(respond(api.Fail(404, body)), (404, body))
        self.assertEqual(
            respond(api.Fail(404, api.NotFound(error="not_found", id="1"))),
            (404, body),
        )

    def test_a_failure_the_operation_does_not_declare_is_a_500(self) -> None:
        body = {"error": "not_found", "id": "1"}
        self.assertEqual(
            respond(api.Fail(410, body)), (500, {"error": "Internal Server Error"})
        )
        # A declared status with a body its model rejects.
        self.assertEqual(
            respond(api.Fail(404, {"error": "gone"})),
            (500, {"error": "Internal Server Error"}),
        )

    def test_a_response_is_sent_as_it_is(self) -> None:
        status, body = respond(Response(content=b'{"raw": true}', status_code=202))
        self.assertEqual((status, body), (202, {"raw": True}))

    def test_without_a_response_model(self) -> None:
        self.assertEqual(respond(None, response=None), (204, None))
        self.assertEqual(respond({"any": 1}, response=None), (200, {"any": 1}))


class Headers(unittest.TestCase):
    """The headers of an answer: declared, checked, and written as text."""

    def setUp(self) -> None:
        self.note: dict[str, object] = {"id": "1", "likes": 0, "title": "t", "tags": []}
        self.etag: dict[int, TypeAdapter[Any]] = {
            200: TypeAdapter(api.NotesRetrieveHeaders)
        }

    def refused(self, value: object, headers: dict[int, TypeAdapter[Any]]) -> None:
        """Assert that the router answers 500, and says why in the log."""
        with self.assertLogs("typed_endpoints", logging.ERROR):
            self.assertEqual(
                respond(value, headers=headers),
                (500, {"error": "Internal Server Error"}),
            )

    def test_declared_headers_are_sent_with_the_body(self) -> None:
        tag = api.NotesRetrieveHeaders(etag='"1"')
        sent = answer(api.Reply(self.note, tag), headers=self.etag)
        self.assertEqual(sent.status_code, 200)
        self.assertEqual(sent.headers["etag"], '"1"')
        self.assertEqual(json.loads(bytes(sent.body)), self.note)

    def test_headers_their_model_rejects_are_a_500(self) -> None:
        # Built unchecked: a tag without its quotes.
        unchecked = api.NotesRetrieveHeaders.model_construct(etag="1")
        self.refused(api.Reply(self.note, unchecked), self.etag)
        # A required header, left out.
        self.refused(self.note, self.etag)

    def test_headers_the_operation_does_not_declare_are_a_500(self) -> None:
        tag = api.NotesRetrieveHeaders(etag='"1"')
        self.refused(api.Reply(self.note, tag), {})
        # Declared for the success, not for the failure.
        missing = api.NotFound(error="not_found", id="1")
        self.refused(api.Fail(404, api.Reply(missing, tag)), self.etag)

    def test_a_failure_is_sent_with_the_headers_of_its_status(self) -> None:
        retry: dict[int, TypeAdapter[Any]] = {404: TypeAdapter(dict[str, int])}
        missing = api.NotFound(error="not_found", id="1")
        sent = answer(
            api.Fail(404, api.Reply(missing, {"retry-after": 5})), headers=retry
        )
        self.assertEqual(sent.status_code, 404)
        self.assertEqual(sent.headers["retry-after"], "5")

    def test_a_value_is_written_as_text(self) -> None:
        values: dict[int, TypeAdapter[Any]] = {200: TypeAdapter(dict[str, object])}
        given: dict[str, object] = {
            "a": "a\tb c",
            "b": 1.5,
            "c": True,
            "d": 2.0,
            "e": 0.000015,
            "f": 1e-7,
            "g": 1e21,
            "h": -3,
        }
        sent = answer(api.Reply(self.note, given), headers=values)
        # As the TypeScript handlers write them: numbers as JavaScript does.
        self.assertEqual(
            [sent.headers[name] for name in "abcdefgh"],
            ["a\tb c", "1.5", "true", "2", "0.000015", "1e-7", "1e+21", "-3"],
        )

    def test_a_header_that_cannot_be_sent_is_a_500(self) -> None:
        text: dict[int, TypeAdapter[Any]] = {200: TypeAdapter(dict[str, object])}
        # A line break would end the header, and with it the response.
        self.refused(api.Reply(self.note, {"x-note": "a\r\nlocation: /"}), text)
        # Not visible ASCII: an encoding a client would have to guess.
        self.refused(api.Reply(self.note, {"x-note": "été"}), text)
        self.refused(api.Reply(self.note, {"x-note": "€"}), text)
        # Whitespace at an end, which a client strips (RFC 9110, 5.5).
        self.refused(api.Reply(self.note, {"x-note": " a"}), text)
        self.refused(api.Reply(self.note, {"x-note": "a\t"}), text)
        # Not a string, a number or a boolean.
        for value in (None, [1, 2], {"a": 1}):
            self.refused(api.Reply(self.note, {"x-note": value}), text)


class Description(unittest.TestCase):
    """What FastAPI's own OpenAPI document says about the application."""

    def setUp(self) -> None:
        self.paths: dict[str, Any] = app.app.openapi()["paths"]

    def schema(self, path: str, method: str, status: str) -> dict[str, Any]:
        response = self.paths[path][method]["responses"][status]
        return response["content"]["application/json"]["schema"]

    def test_an_operation_lists_what_it_answers(self) -> None:
        retrieve = self.paths["/api/notes/{id}"]["get"]["responses"]
        # The success, the 400 of a failed validation, the declared error;
        # not the 422 FastAPI would send by itself, which is never sent.
        self.assertEqual(sorted(retrieve), ["200", "400", "404"])
        self.assertEqual(
            self.schema("/api/notes/{id}", "get", "404"),
            {"$ref": "#/components/schemas/NotFound"},
        )
        self.assertEqual(
            self.schema("/api/notes/{id}", "get", "400"),
            {"$ref": "#/components/schemas/InvalidRequest"},
        )
        self.assertIn("$ref", self.schema("/api/notes/{id}", "get", "200"))
        # With a body: also the 415 of one that does not claim to be JSON.
        # The success is the 201 the operation sets, and no 200.
        self.assertEqual(
            sorted(self.paths["/api/notes"]["post"]["responses"]),
            ["201", "400", "409", "415"],
        )
        self.assertIn("$ref", self.schema("/api/notes", "post", "201"))

    def test_an_operation_without_a_response_is_a_204(self) -> None:
        # What the router answers when the handler returns None: no 200, and
        # no body.
        likes = self.paths["/api/notes/{id}/likes"]["post"]["responses"]
        self.assertEqual(sorted(likes), ["204", "400", "404"])
        self.assertNotIn("content", likes["204"])

    def test_an_answer_lists_the_headers_it_declares(self) -> None:
        created = self.paths["/api/notes"]["post"]["responses"]["201"]
        self.assertEqual(
            created["headers"],
            {
                "location": {
                    "schema": {
                        "type": "string",
                        "format": "starts_with",
                        "pattern": "^\\/api\\/notes\\/.*",
                    },
                    "required": True,
                }
            },
        )
        self.assertIn("content", created)
        retrieved = self.paths["/api/notes/{id}"]["get"]["responses"]
        self.assertEqual(list(retrieved["200"]["headers"]), ["etag"])
        self.assertNotIn("headers", retrieved["404"])

    def test_an_event_stream_says_what_it_sends(self) -> None:
        stream = self.paths["/api/ticks"]["get"]["responses"]["200"]
        self.assertEqual(list(stream["content"]), ["text/event-stream"])

    def test_no_operation_documents_a_422(self) -> None:
        for path in self.paths.values():
            for operation in path.values():
                self.assertNotIn("422", operation["responses"])


if __name__ == "__main__":
    unittest.main()
