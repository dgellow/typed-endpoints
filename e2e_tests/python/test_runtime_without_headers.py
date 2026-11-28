"""What the router of a module without declared headers does with a result.

The fixture's module declares headers, so its router is the one that reads
them. A module whose operations declare none is written with the router it
had before: this is that router, in the module that `./scripts/test-python`
generates for an upsert that declares a second success and an error.
"""

import asyncio
import json
import logging
import unittest
from typing import Any

from fastapi.responses import Response
from pydantic import TypeAdapter

import partial_successes_and_errors_api as api

NOTE: TypeAdapter[Any] = TypeAdapter(api.NotesReplaceResponse)
DECLARED: dict[int, TypeAdapter[Any]] = {
    201: TypeAdapter(api.NotesReplaceResponse201),
    404: TypeAdapter(api.NotesReplaceError404),
}
INTERNAL = (500, {"error": "Internal Server Error"})


async def _value(value: object) -> object:
    return value


def respond(
    value: object,
    response: TypeAdapter[Any] | None = NOTE,
    status: int | None = None,
) -> tuple[int, Any]:
    """Status and body of what the router answers for a handler's result."""
    sent = asyncio.run(
        api._respond(  # pyright: ignore[reportPrivateUsage]
            "PUT /notes/1", _value(value), response, DECLARED, status
        )
    )
    body = bytes(sent.body)
    return sent.status_code, json.loads(body) if body else None


class Respond(unittest.TestCase):
    def setUp(self) -> None:
        logging.disable(logging.ERROR)

    def tearDown(self) -> None:
        logging.disable(logging.NOTSET)

    def test_a_value_is_parsed_by_the_response_model(self) -> None:
        note = {"id": "1", "title": "t"}
        self.assertEqual(respond({**note, "secret": "x"}), (200, note))
        self.assertEqual(respond({"id": "1"}), INTERNAL)

    def test_a_declared_answer_is_sent_with_its_status(self) -> None:
        note = {"id": "1", "title": "t"}
        self.assertEqual(respond(api.Ok(201, note)), (201, note))
        missing = {"error": "not_found"}
        self.assertEqual(respond(api.Fail(404, missing)), (404, missing))

    def test_an_answer_the_operation_does_not_declare_is_a_500(self) -> None:
        note = {"id": "1", "title": "t"}
        # A status not declared, a body its model rejects, and an answer of
        # the other kind under a declared status.
        self.assertEqual(respond(api.Ok(202, note)), INTERNAL)
        self.assertEqual(respond(api.Fail(409, {"error": "x"})), INTERNAL)
        self.assertEqual(respond(api.Ok(201, {"id": "1"})), INTERNAL)
        self.assertEqual(respond(api.Ok(404, {"error": "not_found"})), INTERNAL)
        self.assertEqual(respond(api.Fail(201, note)), INTERNAL)

    def test_the_status_the_operation_sets(self) -> None:
        note = {"id": "1", "title": "t"}
        self.assertEqual(respond(note, status=203), (203, note))
        # Without a response: nothing to send, 204 or the status set.
        self.assertEqual(respond(None, response=None), (204, None))
        self.assertEqual(respond(None, response=None, status=202), (202, None))
        self.assertEqual(respond(note, response=None, status=204), INTERNAL)

    def test_a_response_is_sent_as_it_is(self) -> None:
        sent = Response(content=b'{"raw": true}', status_code=299)
        self.assertEqual(respond(sent), (299, {"raw": True}))


if __name__ == "__main__":
    unittest.main()
