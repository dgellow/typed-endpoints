// Auto-generated API types for use with createClient()
// Do not edit manually

import type { Dependent, Selection } from "@/client/index.ts";

// Named types
export type Author = { id: string; name: string; email: string; };
export type Author2 = {
  id?: string | undefined;
  name?: string | undefined;
  email?: string | undefined;
};

export interface Api {
  posts: {
    list: {
      path: "/api/posts";
      query: { select?: string | undefined; limit?: number | undefined; };
      response: {
        data: Dependent<
          Selection<{
            id: string;
            title: string;
            body?: string | undefined;
            author: Author;
            reviewer: Author | null;
            tags: string[];
            comments: { id: string; text: string; by: Author; }[];
          }, "select">,
          {
            id?: string | undefined;
            title?: string | undefined;
            body?: string | undefined;
            author?: Author2 | undefined;
            reviewer?: Author2 | null | undefined;
            tags?: string[] | undefined;
            comments?: {
              id?: string | undefined;
              text?: string | undefined;
              by?: Author2 | undefined;
            }[] | undefined;
          }
        >[];
        total: number;
      };
      dependent: true;
      status: 200;
    };
  };
}

/** Pass to `createClient<Api>({ baseUrl, routes })`. */
export const routes = {
  "posts.list": { method: "GET", path: "/api/posts" },
} as const;
