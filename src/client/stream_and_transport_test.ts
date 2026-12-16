import { assertEquals, assertRejects } from "@std/assert";
import { ClientError, createClient } from "./index.ts";

Deno.test("createClient: preserves FormData, ReadableStream (duplex: half), binary Uint8Array downloads, HEAD, and .raw() 304", async () => {
  const binaryFixture = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
  const calls: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    bodyKind: string;
    credentials?: RequestCredentials | undefined;
    redirect?: RequestRedirect | undefined;
    duplex?: string | undefined;
  }> = [];

  const routes = {
    "uploads.create": { method: "POST", path: "/api/projects/{id}/uploads" },
    "backup.list": { method: "GET", path: "/api/admin/backup/sqlite" },
    "releases.head": {
      method: "HEAD",
      path: "/api/releases/{slug}/{filename}",
    },
    "runners.create": { method: "POST", path: "/api/runners/upload" },
  } as const;

  interface TestApi {
    uploads: {
      create: {
        path: "/api/projects/{id}/uploads";
        params: { id: string };
        body: FormData | { name: string };
        response: { ok: boolean; kind: string };
        status: 201;
      };
    };
    backup: {
      list: {
        path: "/api/admin/backup/sqlite";
        response: Uint8Array;
        status: 200;
      };
    };
    releases: {
      head: {
        path: "/api/releases/{slug}/{filename}";
        params: { slug: string; filename: string };
        response: undefined;
        status: 200;
        headers: { 200: { etag: string } };
      };
    };
    runners: {
      create: {
        path: "/api/runners/upload";
        body: ReadableStream<Uint8Array>;
        response: { received: number };
        status: 201;
      };
    };
  }

  let tokenCounter = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const reqInit = (init ?? {}) as RequestInit & { duplex?: string };
    const headers = reqInit.headers as Record<string, string>;
    const body = reqInit.body;
    const bodyKind = body instanceof FormData
      ? "FormData"
      : body instanceof ReadableStream
      ? "ReadableStream"
      : typeof body === "string"
      ? "string"
      : body === undefined
      ? "none"
      : "other";

    calls.push({
      url,
      method: reqInit.method ?? "GET",
      headers,
      bodyKind,
      credentials: reqInit.credentials,
      redirect: reqInit.redirect,
      duplex: reqInit.duplex,
    });

    if (reqInit.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { etag: '"sha256-abc"' },
      });
    }
    if (url.endsWith("/uploads")) {
      // FormData MUST NOT have Content-Type forced to application/json
      assertEquals(
        body instanceof FormData ? headers["Content-Type"] : "application/json",
        body instanceof FormData ? undefined : "application/json",
      );
      return Response.json({ ok: true, kind: bodyKind }, { status: 201 });
    }
    if (url.endsWith("/upload") && body instanceof ReadableStream) {
      const reader = body.getReader();
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
      }
      return Response.json({ received: total }, { status: 201 });
    }
    if (headers["if-none-match"] === '"etag-1"') {
      return new Response(null, {
        status: 304,
        statusText: "Not Modified",
        headers: { etag: '"etag-1"' },
      });
    }
    return new Response(binaryFixture, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.sqlite3",
        etag: '"etag-1"',
      },
    });
  };

  const client = createClient<TestApi>({
    baseUrl: "http://localhost:8100",
    routes,
    credentials: "same-origin",
    redirect: "error",
    headers: () => ({ Authorization: `Bearer tok_${++tokenCounter}` }),
    fetch: mockFetch,
  });

  // 1. FormData upload
  const fd = new FormData();
  fd.set("file", new Blob(["hello"]), "hello.txt");
  const up1 = await client.uploads.create(fd, { params: { id: "proj_1" } });
  assertEquals(up1, { ok: true, kind: "FormData" });
  assertEquals(calls[0]!.credentials, "same-origin");
  assertEquals(calls[0]!.redirect, "error");
  assertEquals(calls[0]!.headers.Authorization, "Bearer tok_1");

  // 2. JSON branch on dual-media-type endpoint
  const up2 = await client.uploads.create(
    { name: "inline.txt" },
    { params: { id: "proj_1" } },
  );
  assertEquals(up2, { ok: true, kind: "string" });
  assertEquals(calls[1]!.headers.Authorization, "Bearer tok_2");

  // 3. ReadableStream upload with duplex: "half"
  const uploadStream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array([10, 20, 30]));
      c.enqueue(new Uint8Array([40, 50]));
      c.close();
    },
  });
  const streamRes = await client.runners.create(uploadStream);
  assertEquals(streamRes, { received: 5 });
  assertEquals(calls[2]!.duplex, "half");

  // 4. Lossless binary Uint8Array download (non-UTF8 bytes never replaced with U+FFFD!)
  const downloaded = await client.backup.list();
  assertEquals(downloaded, binaryFixture);

  // 5. Unbuffered .raw() download & 304 Not Modified without throwing ClientError
  const notModified = await client.backup.list.raw({
    headers: { "if-none-match": '"etag-1"' },
  });
  assertEquals(notModified.status, 304);
  assertEquals(notModified.ok, false);
  assertEquals(notModified.headers.etag, '"etag-1"');

  const rawStreamRes = await client.backup.list.raw();
  assertEquals(rawStreamRes.status, 200);
  const chunks: number[] = [];
  for await (const chunk of rawStreamRes.body!) {
    chunks.push(...chunk);
  }
  assertEquals(new Uint8Array(chunks), binaryFixture);

  // 6. HEAD method + typed headers via .result()
  const headOutcome = await client.releases.head.result("app.tar.gz", {
    params: { slug: "rathaus" },
  });
  assertEquals(headOutcome.ok, true);
  if (headOutcome.ok) {
    assertEquals(headOutcome.headers.etag, '"sha256-abc"');
  }
});

Deno.test("createClient: pagesOf supports relative empty baseUrl and rejects external origins", async () => {
  const routes = {
    "items.list": {
      method: "GET",
      path: "/api/items",
      pagination: { style: "url", items: "items", nextUrl: "next" },
    },
  } as const;

  interface PagedApi {
    items: {
      list: {
        path: "/api/items";
        response: { items: number[]; next: string | null };
        status: 200;
        pagination: { style: "url"; items: "items"; nextUrl: "next" };
      };
    };
  }

  let evilNext = false;
  const client = createClient<PagedApi>({
    baseUrl: "",
    routes,
    fetch: (input) => {
      const url = String(input);
      if (url === "/api/items") {
        return Promise.resolve(
          Response.json({
            items: [1, 2],
            next: evilNext
              ? "https://attacker.example/steal"
              : "/api/items?page=2",
          }),
        );
      }
      return Promise.resolve(Response.json({ items: [3], next: null }));
    },
  });

  const collected: number[] = [];
  for await (const item of client.items.list.items()) {
    collected.push(item);
  }
  assertEquals(collected, [1, 2, 3]);

  evilNext = true;
  await assertRejects(
    async () => {
      for await (const _ of client.items.list.items()) {
        // consumes page 1 then rejects evil next URL
      }
    },
    Error,
    "not relative to empty baseUrl",
  );
});

Deno.test("createClient.subscribe: reconnectOnClose survives clean server restart EOF, fires onOpen/onDisconnect, caps backoff, and stops on 204 or 401", async () => {
  interface BusApi {
    stream: {
      subscribe: {
        path: "/api/stream";
        events: { ping: { seq: number } };
      };
    };
  }

  let connCount = 0;
  const lifecycle: string[] = [];
  const seenCreds: (RequestCredentials | undefined)[] = [];

  const client = createClient<BusApi>({
    baseUrl: "http://localhost:8100",
    credentials: "same-origin",
    routes: {
      "stream.subscribe": { method: "GET", path: "/api/stream" },
    },
    fetch: (_url, init) => {
      connCount++;
      seenCreds.push(init?.credentials);
      if (connCount === 1) {
        // Connection 1: yields seq 1, then closes cleanly (graceful server restart)
        return Promise.resolve(
          new Response('event: ping\ndata: {"seq":1}\n\n', {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        );
      }
      if (connCount === 2) {
        // Connection 2: server still restarting (503)
        return Promise.resolve(new Response("restarting", { status: 503 }));
      }
      if (connCount === 3) {
        // Connection 3: yields seq 2, then closes cleanly
        return Promise.resolve(
          new Response('event: ping\ndata: {"seq":2}\n\n', {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        );
      }
      // Connection 4: HTTP 204 tells EventSource to stop permanently
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  });

  const seqs: number[] = [];
  for await (
    const ev of client.stream.subscribe({
      reconnectOnClose: true,
      maxReconnectAttempts: Infinity,
      reconnectDelay: 2,
      maxReconnectDelay: 5,
      onOpen: () => lifecycle.push(`open:${connCount}`),
      onDisconnect: () => lifecycle.push(`disconnect:${connCount}`),
    })
  ) {
    seqs.push(ev.data.seq);
  }

  assertEquals(seqs, [1, 2]);
  assertEquals(connCount, 4);
  assertEquals(seenCreds, [
    "same-origin",
    "same-origin",
    "same-origin",
    "same-origin",
  ]);
  assertEquals(lifecycle, [
    "open:1",
    "disconnect:1",
    "disconnect:2",
    "open:3",
    "disconnect:3",
  ]);

  // 401 session expiry stops immediately without retrying
  let authCalls = 0;
  const expiredClient = createClient<BusApi>({
    baseUrl: "http://localhost:8100",
    fetch: () => {
      authCalls++;
      return Promise.resolve(
        new Response('{"error":"Expired"}', {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
      );
    },
  });

  const authErr = await assertRejects(async () => {
    for await (
      const _ of expiredClient.stream.subscribe({
        reconnectOnClose: true,
        maxReconnectAttempts: Infinity,
        reconnectDelay: 1,
      })
    ) {
      // never yields
    }
  }, ClientError);
  assertEquals(authErr.status, 401);
  assertEquals(authCalls, 1);
});

Deno.test("createClient: default fetch delegates lazily to globalThis.fetch on each request", async () => {
  interface PingApi {
    ping: {
      list: {
        path: "/api/ping";
        response: { source: string };
      };
    };
  }

  const client = createClient<PingApi>({
    baseUrl: "http://localhost:8100",
    routes: {
      "ping.list": { method: "GET", path: "/api/ping" },
    },
  });

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ source: "swapped-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )) as typeof fetch;
    const first = await client.ping.list();
    assertEquals(first, { source: "swapped-1" });

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ source: "swapped-2" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )) as typeof fetch;
    const second = await client.ping.list();
    assertEquals(second, { source: "swapped-2" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
