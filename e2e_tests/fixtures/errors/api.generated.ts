// Auto-generated API types for use with createClient()
// Do not edit manually

// Named types
export type SharedType = { error: "not_found"; id: string; };

export interface Api {
  items: {
    retrieve: {
      path: "/api/items/{id}";
      params: { id: string; };
      response: { id: string; title: string; version: number; };
      status: 200;
      errors: { 404: SharedType; };
    };
    update: {
      path: "/api/items/{id}";
      params: { id: string; };
      body: { title: string; version: number; };
      response: { id: string; title: string; version: number; };
      status: 200;
      errors: { 404: SharedType; 409: { error: "conflict"; current: number; }; };
    };
    delete: {
      path: "/api/items/{id}";
      params: { id: string; };
      response: undefined;
      status: 204;
      errors: { 404: SharedType; };
    };
  };
}

/** Pass to `createClient<Api>({ baseUrl, routes })`. */
export const routes = {
  "items.retrieve": { method: "GET", path: "/api/items/{id}", errors: [404] },
  "items.update": { method: "PUT", path: "/api/items/{id}", errors: [404, 409] },
  "items.delete": { method: "DELETE", path: "/api/items/{id}", errors: [404] },
} as const;
