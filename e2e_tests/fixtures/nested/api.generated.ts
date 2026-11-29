// Auto-generated API types for use with createClient()
// Do not edit manually

export interface Api {
  files: {
    retrieve: {
      path: "/api/files/{+path}";
      params: { path: string; };
      response: { path: string; };
      status: 200;
    };
  };
  me: {
    list: {
      path: "/api/me";
      requestHeaders: { authorization: string; "x-trace"?: string | undefined; };
      response: { token: string; trace: string | null; };
      status: 200;
    };
  };
  session: {
    update: {
      path: "/api/session";
      body: { theme: string; };
      response: { theme: string; };
      status: 200;
    };
    delete: {
      path: "/api/session";
      response: { signedOut: boolean; };
      status: 200;
    };
  };
  users: {
    events: {
      subscribe: {
        path: "/api/users/{id}/events";
        params: { id: string; };
        events: {
          seen: { userId: string; };
        };
      };
    };
    exports: {
      create: {
        path: "/api/users/{id}/exports";
        params: { id: string; };
        response: undefined;
        status: 202;
        headers: { 202: { location: string; }; };
      };
      delete: {
        path: "/api/users/{id}/exports";
        params: { id: string; };
        response: undefined;
        status: 204;
      };
    };
    posts: {
      list: {
        path: "/api/users/{id}/posts";
        params: { id: string; };
        query: { limit?: number | undefined; };
        response: { id: string; userId: string; title: string; }[];
        status: 200;
      };
      create: {
        path: "/api/users/{id}/posts";
        params: { id: string; };
        body: { title: string; };
        response: { id: string; userId: string; title: string; };
        status: 200;
      };
      retrieve: {
        path: "/api/users/{id}/posts/{postId}";
        params: { id: string; postId: string; };
        response: { id: string; userId: string; title: string; };
        status: 200;
      };
      replace: {
        path: "/api/users/{id}/posts/{postId}";
        params: { id: string; postId: string; };
        body: { title: string; };
        response: { via: string; post: { id: string; userId: string; title: string; }; };
        status: 200;
      };
      delete: {
        path: "/api/users/{id}/posts/{postId}";
        params: { id: string; postId: string; };
        response: { deleted: string; };
        status: 200;
      };
      update: {
        path: "/api/users/{id}/posts/{postId}";
        params: { id: string; postId: string; };
        body: { title?: string | undefined; };
        response: { via: string; post: { id: string; userId: string; title: string; }; };
        status: 200;
      };
      publish: {
        create: {
          path: "/api/users/{id}/posts/{postId}/publish";
          params: { id: string; postId: string; };
          query: { notify?: string | undefined; };
          response: { postId: string; how: string; notify: boolean; };
          status: 200;
        };
        replace: {
          path: "/api/users/{id}/posts/{postId}/publish";
          params: { id: string; postId: string; };
          response: { postId: string; how: string; notify: boolean; };
          status: 200;
        };
        update: {
          path: "/api/users/{id}/posts/{postId}/publish";
          params: { id: string; postId: string; };
          response: { postId: string; how: string; notify: boolean; };
          status: 200;
        };
      };
    };
    tags: {
      delete: {
        path: "/api/users/{id}/tags";
        params: { id: string; };
        body: { tags: string[]; };
        response: { remaining: string[]; };
        status: 200;
      };
    };
  };
  health: {
    list: {
      path: "/health";
      response: { ok: boolean; };
      status: 200;
    };
  };
}

/** Pass to `createClient<Api>({ baseUrl, routes })`. */
export const routes = {
  "files.retrieve": { method: "GET", path: "/api/files/{+path}" },
  "me.list": { method: "GET", path: "/api/me" },
  "session.update": { method: "PUT", path: "/api/session" },
  "session.delete": { method: "DELETE", path: "/api/session" },
  "users.events.subscribe": { method: "GET", path: "/api/users/{id}/events" },
  "users.exports.create": { method: "POST", path: "/api/users/{id}/exports", body: false },
  "users.exports.delete": { method: "DELETE", path: "/api/users/{id}/exports" },
  "users.posts.list": { method: "GET", path: "/api/users/{id}/posts" },
  "users.posts.create": { method: "POST", path: "/api/users/{id}/posts" },
  "users.posts.retrieve": { method: "GET", path: "/api/users/{id}/posts/{postId}" },
  "users.posts.replace": { method: "PUT", path: "/api/users/{id}/posts/{postId}" },
  "users.posts.delete": { method: "DELETE", path: "/api/users/{id}/posts/{postId}" },
  "users.posts.update": { method: "PATCH", path: "/api/users/{id}/posts/{postId}" },
  "users.posts.publish.create": { method: "POST", path: "/api/users/{id}/posts/{postId}/publish", body: false },
  "users.posts.publish.replace": { method: "PUT", path: "/api/users/{id}/posts/{postId}/publish", body: false },
  "users.posts.publish.update": { method: "PATCH", path: "/api/users/{id}/posts/{postId}/publish", body: false },
  "users.tags.delete": { method: "DELETE", path: "/api/users/{id}/tags", body: true },
  "health.list": { method: "GET", path: "/health" },
} as const;
