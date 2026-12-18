// Auto-generated API types for use with createClient()
// Do not edit manually

// Named types
export type Chain = { name: string; next?: Chain | undefined; origin: Chain | null; };
export type Expr = number | { op: "neg"; of: Expr; } | { op: "add"; args: Expr[]; };
export type Json = string | number | boolean | Json[] | { [key: string]: Json; } | null;
export type NotFound = { error: "not_found"; id: string; };
export type Note = {
  title: string;
  tags: string[];
  pinned?: boolean | undefined;
  id: string;
  likes: number;
};
export type NoteInput = { title: string; tags: string[]; pinned?: boolean | undefined; };
export type Root = { name: string; children: Root[]; };

export interface Api {
  echo: {
    retrieve: {
      path: "/api/echo/{+path}";
      params: { path: string; };
      response: { path: string; segments: string[]; };
      status: 200;
      headers: {
        200: {
          "x-segments": string;
          "x-share": string;
          "x-nested": string;
          "x-said"?: string | undefined;
          "content-type"?: string | undefined;
        };
      };
    };
  };
  edges: {
    list: {
      path: "/api/edges";
      query: { label: string[]; };
      response: { labels: string[]; };
      status: 200;
    };
    create: {
      path: "/api/edges";
      body: {
        short?: string | undefined;
        digits?: string | undefined;
        plain?: string | undefined;
        word?: string | undefined;
        count?: number | undefined;
        step?: number | undefined;
        huge?: number | undefined;
        flag?: boolean | undefined;
        maybe?: string | null | undefined;
        when?: string | undefined;
        id?: string | undefined;
        email?: string | undefined;
      };
      response: {
        received: string[];
        maybe?: string | null | undefined;
        count?: number | undefined;
      };
      status: 200;
    };
  };
  notes: {
    list: {
      path: "/api/notes";
      query: {
        cursor?: string | undefined;
        limit?: number | undefined;
        tag?: string[] | undefined;
      };
      response: { items: Note[]; cursor?: string | undefined; };
      status: 200;
      pagination: {
        style: "cursor";
        items: "items";
        limitParam: "limit";
        cursor: "cursor";
        cursorParam: "cursor";
      };
    };
    create: {
      path: "/api/notes";
      body: NoteInput;
      response: Note;
      status: 201;
      headers: { 201: { location: string; }; };
      errors: { 409: { error: "conflict"; title: string; }; };
    };
    retrieve: {
      path: "/api/notes/{id}";
      params: { id: string; };
      response: Note;
      status: 200;
      headers: { 200: { etag: string; }; };
      errors: { 404: NotFound; };
    };
    update: {
      path: "/api/notes/{id}";
      params: { id: string; };
      body: NoteInput;
      response: Note;
      status: 200;
      successes: { 201: Note; };
    };
    delete: {
      path: "/api/notes/{id}";
      params: { id: string; };
      body: { reason: string; };
      response: { deleted: true; reason: string; };
      status: 200;
      errors: { 404: NotFound; };
    };
    likes: {
      create: {
        path: "/api/notes/{id}/likes";
        params: { id: string; };
        response: undefined;
        status: 204;
        errors: { 404: NotFound; };
      };
    };
  };
  odd: {
    create: {
      path: "/api/odd";
      body: {
        type: string;
        createdAt: string;
        created_at: string;
        "2fa": boolean;
        pair: [string, number];
        scores: Record<string, number>;
        loose: string | number | string[];
        looseOrNull: string | number | null;
        version: 2;
        level: "very-high" | "low";
        anything: unknown;
        chain: Chain;
        json: Json;
        jsonIfAny?: Json | undefined;
        expr: Expr;
        limit?: number | null | undefined;
      };
      response: {
        type: string;
        createdAt: string;
        created_at: string;
        "2fa": boolean;
        pair: [string, number];
        scores: Record<string, number>;
        loose: string | number | string[];
        looseOrNull: string | number | null;
        version: 2;
        level: "very-high" | "low";
        anything: unknown;
        chain: Chain;
        json: Json;
        jsonIfAny?: Json | undefined;
        expr: Expr;
        limit: number | null;
      };
      status: 200;
    };
  };
  shapes: {
    create: {
      path: "/api/shapes";
      body: {
        shape:
          | { kind: "circle"; radius: number; }
          | { kind: "rect"; width: number; height: number; };
        from: string;
        meta: { "data-id": string; class?: string | undefined; };
        unit?: "mm" | "cm" | undefined;
        note: string | null;
      };
      response: {
        area: number;
        kind: "circle" | "rect";
        from: string;
        meta: { "data-id": string; class?: string | undefined; };
        unit: "mm" | "cm";
        note: string | null;
      };
      status: 200;
    };
  };
  ticks: {
    subscribe: {
      path: "/api/ticks";
      query: {
        count?: number | undefined;
        failAt?: number | undefined;
        badAt?: number | undefined;
        pause?: number | undefined;
      };
      events: {
        tick: { n: number; };
        done: { total: number; };
      };
    };
  };
  trees: {
    create: {
      path: "/api/trees";
      body: Root;
      response: { depth: number; root: Root; };
      status: 200;
    };
  };
  whoami: {
    list: {
      path: "/api/whoami";
      requestHeaders: {
        authorization: string;
        "x-attempt"?: number | undefined;
        "x-trace-id"?: string | undefined;
      };
      response: { token: string; attempt: number; traceId?: string | undefined; };
      status: 200;
    };
  };
}

/** Pass to `createClient<Api>({ baseUrl, routes })`. */
export const routes = {
  "echo.retrieve": { method: "GET", path: "/api/echo/{+path}" },
  "edges.list": { method: "GET", path: "/api/edges" },
  "edges.create": { method: "POST", path: "/api/edges" },
  "notes.list": { method: "GET", path: "/api/notes", pagination: { style: "cursor", items: "items", limitParam: "limit", cursor: "cursor", cursorParam: "cursor" } },
  "notes.create": { method: "POST", path: "/api/notes", errors: [409] },
  "notes.retrieve": { method: "GET", path: "/api/notes/{id}", errors: [404] },
  "notes.update": { method: "PUT", path: "/api/notes/{id}" },
  "notes.delete": { method: "DELETE", path: "/api/notes/{id}", body: true, errors: [404] },
  "notes.likes.create": { method: "POST", path: "/api/notes/{id}/likes", body: false, errors: [404] },
  "odd.create": { method: "POST", path: "/api/odd" },
  "shapes.create": { method: "POST", path: "/api/shapes" },
  "ticks.subscribe": { method: "GET", path: "/api/ticks" },
  "trees.create": { method: "POST", path: "/api/trees" },
  "whoami.list": { method: "GET", path: "/api/whoami" },
} as const;
