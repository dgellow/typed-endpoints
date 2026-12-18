// Auto-generated API types for use with createClient()
// Do not edit manually

import type { Dependent, Expansion, Projection } from "@/client/index.ts";

// Named types
export type Manager = {
  id: string;
  name: string;
  email: string;
  age?: number | undefined;
};

export interface Api {
  users: {
    list: {
      path: "/api/users";
      query: {
        fields?: ("id" | "name" | "email" | "age")[] | undefined;
        limit?: number | undefined;
      };
      response: {
        data: Dependent<
          Projection<Manager, "fields">,
          {
            id?: string | undefined;
            name?: string | undefined;
            email?: string | undefined;
            age?: number | undefined;
          }
        >[];
        total: number;
      };
      dependent: true;
      status: 200;
    };
    retrieve: {
      path: "/api/users/{id}";
      params: { id: string; };
      query: { expand?: ("team" | "manager")[] | undefined; };
      response: Dependent<
        Expansion<Manager, "expand", {
          team: { id: string; title: string; };
          manager: Manager;
        }>,
        {
          id: string;
          name: string;
          email: string;
          age?: number | undefined;
          team?: { id: string; title: string; } | undefined;
          manager?: Manager | undefined;
        }
      >;
      dependent: true;
      status: 200;
    };
  };
}

/** Pass to `createClient<Api>({ baseUrl, routes })`. */
export const routes = {
  "users.list": { method: "GET", path: "/api/users" },
  "users.retrieve": { method: "GET", path: "/api/users/{id}" },
} as const;
