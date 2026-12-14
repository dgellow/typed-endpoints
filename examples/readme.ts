/**
 * The application the README's examples are written against: its schemas
 * and its data access. The examples import what they use from here, so
 * that `deno check --doc-only README.md` (run by `./scripts/lint`) compiles
 * each of them as it is shown. Not part of the package.
 *
 * @module
 */

import { z } from "zod";
import type {
  ProtocolRecord,
  ServerProtocolStore,
} from "@dgellow/typed-endpoints/protocol/server";

// =============================================================================
// Users and posts
// =============================================================================

/** A user. */
export const User = z.object({
  id: z.string(),
  name: z.string(),
  email: z.email(),
});
/** A user. */
export type User = z.output<typeof User>;

/** A post of a user. */
export const Post = z.object({
  id: z.string(),
  userId: z.string(),
  title: z.string(),
});
/** A post of a user. */
export type Post = z.output<typeof Post>;

const users = new Map<string, User>([
  ["1", { id: "1", name: "Ada", email: "ada@example.test" }],
]);

/** The user with this id, if there is one. */
export function getUser(id: string): User | undefined {
  return users.get(id);
}

/** Change the user with this id. */
export function updateUser(
  id: string,
  change: { email: string; name?: string | undefined },
): Promise<void> {
  const user = users.get(id);
  if (user) {
    users.set(id, {
      ...user,
      email: change.email,
      name: change.name ?? user.name,
    });
  }
  return Promise.resolve();
}

/** Every user. */
export function getUsers(): Promise<User[]> {
  return Promise.resolve([...users.values()]);
}

/** A page of users after `cursor`, and the cursor of the next page. */
export function getUserPage(
  cursor: string | undefined,
  limit: number,
): Promise<{ rows: User[]; next: string | undefined }> {
  const all = [...users.values()].filter((user) =>
    cursor === undefined || user.id > cursor
  );
  const rows = all.slice(0, limit);
  return Promise.resolve({
    rows,
    next: all.length > rows.length ? rows.at(-1)?.id : undefined,
  });
}

/** A user with the records it relates to. */
export function getUserWithRelations(id: string): User & {
  team: { id: string; title: string };
  manager: User;
} {
  const user = users.get(id) ?? users.get("1")!;
  return { ...user, team: { id: "t1", title: "Platform" }, manager: user };
}

/** Every post, with its author, reviewer and comments. */
export function getPosts(): Promise<
  {
    id: string;
    title: string;
    author: { id: string; name: string };
    reviewer: { id: string; name: string } | null;
    comments: { text: string; by: { id: string; name: string } }[];
  }[]
> {
  return Promise.resolve([]);
}

// =============================================================================
// Projects
// =============================================================================

/** What a client sends to create a project. */
export const NewProject = z.object({ name: z.string().min(1) });

/** A project. */
export const Project = NewProject.extend({
  id: z.string(),
  owner: z.string().optional(),
});
/** A project. */
export type Project = z.output<typeof Project>;

let projects = 0;

/** Create a project, owned by `owner` if one is given. */
export function createProject(
  project: z.output<typeof NewProject>,
  owner?: string,
): Project {
  return { id: `p${++projects}`, ...project, ...(owner && { owner }) };
}

// =============================================================================
// Items, with declared errors
// =============================================================================

/** An item. */
export const Item = z.object({
  id: z.string(),
  title: z.string(),
  version: z.number().int(),
});
/** An item. */
export type Item = z.output<typeof Item>;

/** The body of a 404. */
export const NotFound = z.object({
  error: z.literal("not_found"),
  id: z.string(),
});

/** The body of a 409: the version the item is at. */
export const Conflict = z.object({
  error: z.literal("conflict"),
  current: z.number().int(),
});

/** The items, by id. */
export const items: Map<string, Item> = new Map();

// =============================================================================
// Notes, with declared successes and headers
// =============================================================================

/** What a client sends to create or replace a note. */
export const NoteBody = z.object({
  title: z.string().min(1),
  tags: z.array(z.string()),
});

/** A note. */
export const Note = NoteBody.extend({ id: z.string() });
/** A note. */
export type Note = z.output<typeof Note>;

/** The body of a 503. */
export const Busy = z.object({ error: z.literal("busy") });

/** The notes, by id. */
export const notes: Map<string, Note> = new Map();

/** Store a note under this id. */
export function save(id: string, body: z.output<typeof NoteBody>): Note {
  const note = { id, ...body };
  notes.set(id, note);
  return note;
}

/** Create a note under a new id. */
export function create(body: z.output<typeof NoteBody>): Note {
  return save(crypto.randomUUID(), body);
}

/** Whether the server has too much to do to take a note. */
export function overloaded(): boolean {
  return false;
}

// =============================================================================
// Project ownership and in-memory server protocol store
// =============================================================================

const projectOwners = new Map<string, string>([["p1", "1"]]);

/** Owner user id of a project, if the project exists. */
export function getProjectOwner(projectId: string): string | undefined {
  return projectOwners.get(projectId);
}

/** Per-key serialized in-memory store for server protocol examples. */
export function memoryProtocolStore<
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
>(): ServerProtocolStore<TKey, TPhase, TBasis, TFacts> {
  const records = new Map<TKey, ProtocolRecord<TPhase, TBasis, TFacts>>();
  const tails = new Map<TKey, Promise<void>>();

  return {
    async transact<TResult>(
      key: TKey,
      fn: (
        current: ProtocolRecord<TPhase, TBasis, TFacts> | null,
      ) =>
        | {
          readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
          readonly result: TResult;
        }
        | Promise<{
          readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
          readonly result: TResult;
        }>,
    ): Promise<TResult> {
      const prior = tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const currentTail = prior.then(() => gate);
      tails.set(key, currentTail);
      await prior;
      try {
        const outcome = await fn(records.get(key) ?? null);
        if (outcome.record === null) {
          records.delete(key);
        } else {
          records.set(key, outcome.record);
        }
        return outcome.result;
      } finally {
        if (tails.get(key) === currentTail) tails.delete(key);
        release();
      }
    },
  };
}
