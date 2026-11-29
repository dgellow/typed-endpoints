"""What the generated client does with answers the API would not give.

`test_client.py` runs against servers that keep to the contract. These
answers come from something else: a proxy, a framework's own error page.
"""

import json
import unittest

import httpx

import client_generated as api
import partial_paginated_with_request_headers_client as paged


def client(
    status: int,
    body: bytes,
    kind: str = "application/json",
    headers: dict[str, str] | None = None,
) -> api.Client:
    """Make a client whose every request gets the same answer."""

    def answer(_request: httpx.Request) -> httpx.Response:
        sent = {"content-type": kind, **(headers or {})}
        return httpx.Response(status, content=body, headers=sent)

    return api.Client(
        "http://api", http=httpx.Client(transport=httpx.MockTransport(answer))
    )


class Answers(unittest.TestCase):
    def test_a_declared_status_with_another_body_is_an_api_error(self) -> None:
        # A 404 of a proxy, not of the operation.
        html = client(404, b"<html>Not Found</html>", "text/html")
        with self.assertRaises(api.ApiError) as raised:
            html.notes_retrieve_result("n1")
        self.assertEqual(raised.exception.status, 404)
        self.assertEqual(raised.exception.body, "<html>Not Found</html>")

        # The operation's own 404 is still a value.
        declared = client(404, b'{"error": "not_found", "id": "n1"}')
        result = declared.notes_retrieve_result("n1")
        self.assertIsInstance(result, api.Fail)

    def test_a_success_that_is_not_the_response_is_a_response_error(self) -> None:
        wrong = client(200, b"[1, 2]")
        with self.assertRaises(api.ResponseError) as raised:
            wrong.notes_retrieve("n1")
        self.assertEqual(raised.exception.status, 200)
        self.assertEqual(raised.exception.body, [1, 2])
        # An `ApiError`, so one `except` covers every answer that is not
        # the response.
        self.assertIsInstance(raised.exception, api.ApiError)

    def test_headers_that_are_not_the_declared_ones_are_a_response_error(self) -> None:
        note = b'{"id": "n1", "likes": 0, "title": "t", "tags": []}'
        # A header's name is in any case on the wire.
        tagged = client(200, note, headers={"ETag": '"7"'})
        result = tagged.notes_retrieve_result("n1")
        assert isinstance(result, api.Reply)
        self.assertEqual(result.headers.etag, '"7"')

        # Left out, or not quoted.
        for headers in ({}, {"etag": "7"}):
            wrong = client(200, note, headers=headers)
            with self.assertRaises(api.ResponseError) as raised:
                wrong.notes_retrieve_result("n1")
            self.assertEqual(raised.exception.status, 200)
            # A plain call does not read them.
            self.assertEqual(wrong.notes_retrieve("n1").id, "n1")

    def test_a_member_the_client_does_not_know_is_ignored(self) -> None:
        # A server that is ahead of the client: the response has a member
        # the client's model does not name.
        ahead = client(200, b'{"path": "a", "segments": ["a"], "added": 1}')
        echoed = ahead.echo_retrieve("a")
        self.assertEqual(echoed.model_dump(), {"path": "a", "segments": ["a"]})
        # A member it does know and that is something else is still refused.
        wrong = client(200, b'{"path": "a", "segments": "a"}')
        with self.assertRaises(api.ResponseError):
            wrong.echo_retrieve("a")

    def test_items_of_something_that_is_not_a_page(self) -> None:
        wrong = client(200, b"[1, 2]")
        with self.assertRaises(api.ResponseError):
            list(wrong.notes_list_pages())
        # Not an empty list.
        with self.assertRaises(api.ResponseError):
            list(wrong.notes_list_items())


class Paths(unittest.TestCase):
    def setUp(self) -> None:
        self.requested: list[str] = []

        def record(request: httpx.Request) -> httpx.Response:
            self.requested.append(f"{request.method} {request.url.raw_path.decode()}")
            return httpx.Response(200, json={"path": "a", "segments": ["a"]})

        self.client = api.Client(
            "http://api", http=httpx.Client(transport=httpx.MockTransport(record))
        )

    def test_a_parameter_is_one_segment(self) -> None:
        self.client.echo_retrieve("a b/c?d")
        self.assertEqual(self.requested, ["GET /api/echo/a%20b/c%3Fd"])

    def test_a_segment_that_names_another_path_is_refused(self) -> None:
        # A URL with `..` in it is the URL of another path: no request is sent.
        for value in ("..", ".", ""):
            with self.subTest(value=value), self.assertRaises(api.PathError):
                self.client.notes_retrieve(value)
        for value in ("../../admin", "a/./b", "a/.."):
            with self.subTest(value=value), self.assertRaises(api.PathError):
                self.client.echo_retrieve(value)
        self.assertEqual(self.requested, [])


class Bodies(unittest.TestCase):
    def setUp(self) -> None:
        self.sent: list[object] = []

        def record(request: httpx.Request) -> httpx.Response:
            self.sent.append(json.loads(request.content))
            # Not what the operation answers: the test is about the request.
            return httpx.Response(500)

        self.client = api.Client(
            "http://api", http=httpx.Client(transport=httpx.MockTransport(record))
        )

    def test_none_is_a_member_left_out_unless_null_is_a_value_of_it(self) -> None:
        # `pinned` may be left out and is never null: None is not sent.
        with self.assertRaises(api.ApiError):
            self.client.notes_create(
                api.NotesCreateBody(title="t", tags=[], pinned=None)
            )
        # `maybe` may be left out or be null: None is sent as null when it
        # was set, and not at all when it was not.
        with self.assertRaises(api.ApiError):
            self.client.edges_create(api.EdgesCreateBody(maybe=None, flag=None))
        with self.assertRaises(api.ApiError):
            self.client.edges_create(api.EdgesCreateBody())
        self.assertEqual(self.sent, [{"title": "t", "tags": []}, {"maybe": None}, {}])


class Lifecycle(unittest.TestCase):
    def test_a_client_closes_what_it_made_and_leaves_what_it_was_given(self) -> None:
        given = httpx.Client(
            transport=httpx.MockTransport(lambda _: httpx.Response(204))
        )
        with api.Client("http://api", http=given):
            pass
        self.assertFalse(given.is_closed)
        given.close()

        with api.Client("http://api") as made:
            http = made._http  # pyright: ignore[reportPrivateUsage]
        self.assertTrue(http.is_closed)


class RequestHeaders(unittest.TestCase):
    def test_every_page_is_asked_for_with_the_headers_of_the_call(self) -> None:
        sent: list[tuple[str, list[tuple[str, str]]]] = []

        def answer(request: httpx.Request) -> httpx.Response:
            asked = [
                (name, value)
                for name, value in request.headers.multi_items()
                if name in {"authorization", "x-attempt", "x-client"}
            ]
            sent.append((str(request.url), asked))
            more = "cursor" not in request.url.params
            page: dict[str, object] = {
                "items": [],
                **({"cursor": "c1"} if more else {}),
            }
            return httpx.Response(200, json=page)

        client = paged.Client(
            "http://api",
            http=httpx.Client(transport=httpx.MockTransport(answer)),
            headers={"Authorization": "Bearer of the client", "X-Client": "c"},
        )
        headers = paged.NotesPagesRequestHeaders(authorization="Bearer t", x_attempt=2)
        pages = list(client.notes_pages_pages(headers=headers))
        self.assertEqual(len(pages), 2)
        # The call's authorization in place of the client's, on every page;
        # a number as JavaScript writes it.
        each = [
            ("x-client", "c"),
            ("authorization", "Bearer t"),
            ("x-attempt", "2"),
        ]
        self.assertEqual(
            sent,
            [("http://api/pages", each), ("http://api/pages?cursor=c1", each)],
        )


if __name__ == "__main__":
    unittest.main()
