/**
 * The contract: the routes as language-neutral data.
 *
 * The TypeScript generators render a route's schemas as TypeScript type
 * text. A generator for another language needs them as data. A contract
 * lists every operation of the routes with its method, path template and
 * a JSON Schema (draft 2020-12) for each part, plus what JSON Schema does
 * not carry: the status of a success, which other successes and which
 * error statuses the operation declares, and how its list is paginated.
 *
 * Request parts (path parameters, query, body) describe what a client
 * sends: the input side of the Zod schema. The response, the declared
 * error bodies and SSE events describe what JSON carries: the output
 * side. A part JSON Schema cannot state (the result of a `transform()`, a
 * `Date`) is `{}`, which accepts anything: the function that produces it
 * is TypeScript code and does not cross to another language.
 *
 * @module
 */

import { writeFile } from "node:fs/promises";

import { apiPathToClientTemplate, deriveOperationId } from "../core/routes.ts";
import type { AnyPaginationMeta } from "../pagination/types.ts";
import type { JsonSchema } from "../tsgen/extract.ts";
import { loadEndpoints, type RouteOptions } from "../tsgen/generate.ts";

export type { JsonSchema } from "../tsgen/extract.ts";

/** A parameter of a path template. */
export interface ContractPathParam {
  /** Name of the parameter, as in the template. */
  readonly name: string;
  /** Whether it takes the rest of the path, slashes included (`{+name}`). */
  readonly catchAll: boolean;
}

/** One HTTP method of one path. */
export interface ContractOperation {
  /**
   * Identifier of the operation: the one the endpoint sets, else the one
   * derived from path and method. The OpenAPI spec and the generated route
   * table use the same.
   */
  readonly operationId: string;
  /** HTTP method, upper case. */
  readonly method: string;
  /**
   * Path as a URI template: `/api/users/{id}`; a catch-all is
   * `/api/files/{+path}` (RFC 6570 reserved expansion).
   */
  readonly path: string;
  /** The parameters of the path, in order. */
  readonly pathParams: readonly ContractPathParam[];
  /** Schema of the path parameters, if the endpoint declares one. */
  readonly params?: JsonSchema | undefined;
  /** Schema of the query parameters. */
  readonly query?: JsonSchema | undefined;
  /**
   * Schema of the request headers: an object of lower-case names, each a
   * header's text.
   */
  readonly requestHeaders?: JsonSchema | undefined;
  /** Schema of the JSON request body. */
  readonly body?: JsonSchema | undefined;
  /** Schema of the JSON response body of a success. */
  readonly response?: JsonSchema | undefined;
  /**
   * The status of a success, when the endpoint sets one. Absent: 200 with
   * a `response`, 204 without.
   */
  readonly status?: number | undefined;
  /**
   * Schemas of the successes declared besides `response`, by status (200
   * to 203): a handler answers with one of them by `ok()`.
   */
  readonly successes?: Readonly<Record<string, JsonSchema>> | undefined;
  /**
   * Schemas of the headers each answer declares, by status: the success of
   * `response` under its status, the others under theirs. An object whose
   * keys are lower-case header names; each value is written as text.
   */
  readonly headers?: Readonly<Record<string, JsonSchema>> | undefined;
  /** Schemas of the declared error bodies, by status (400 and above). */
  readonly errors?: Readonly<Record<string, JsonSchema>> | undefined;
  /** For a server-sent event stream: the schema of each event's data. */
  readonly events?: Readonly<Record<string, JsonSchema>> | undefined;
  /**
   * For an event stream: after this many milliseconds without an event,
   * the server writes a comment so that intermediaries keep the
   * connection open.
   */
  readonly keepAlive?: number | undefined;
  /** How the list this operation returns is paginated. */
  readonly pagination?: AnyPaginationMeta | undefined;
  /** One-line summary. */
  readonly summary?: string | undefined;
  /** Description. */
  readonly description?: string | undefined;
  /** Tags. */
  readonly tags?: readonly string[] | undefined;
  /** Name of the `EndpointPolicy` declared on the operation, if any. */
  readonly policy?: string | undefined;
  /** True when defined with `streamEndpoint()`. */
  readonly stream?: true | undefined;
  /** Request media types accepted by a `streamEndpoint()`. */
  readonly accept?: readonly string[] | undefined;
  /** Non-JSON response media type produced by a `streamEndpoint()`. */
  readonly contentType?: string | undefined;
}

/** Every operation of a set of routes. */
export interface Contract {
  /** Version of this format. */
  readonly version: 1;
  /** The operations, ordered by path, then by method. */
  readonly operations: readonly ContractOperation[];
}

/** Options of `generateContract()`. */
export interface ContractOptions extends RouteOptions {
  /** File to write the contract to, as JSON. */
  readonly output?: string | undefined;
}

/**
 * Describe the routes of a directory as a contract.
 *
 * @example
 * ```ts
 * const contract = await generateContract({ routesDirs: ["routes/api"] });
 * contract.operations[0].operationId; // "usersList"
 * ```
 */
export async function generateContract(
  options: ContractOptions = {},
): Promise<Contract> {
  const { endpoints } = await loadEndpoints(options, {
    jsonSchema: true,
    tsTypes: false,
  });

  const operations: ContractOperation[] = [];
  const seen = new Map<string, string>();

  for (const endpoint of endpoints) {
    const operationId = endpoint.operationId ??
      deriveOperationId(endpoint.path, endpoint.method, endpoint.siblings);
    const where = `${endpoint.method} ${endpoint.path}`;
    const other = seen.get(operationId);
    if (other !== undefined) {
      throw new Error(
        `Two operations have the id "${operationId}": ${other} and ${where}. Set a distinct \`operationId\` on one of them.`,
      );
    }
    seen.set(operationId, where);

    const path = apiPathToClientTemplate(endpoint.path);
    const schemas = endpoint.schemas ?? {};
    operations.push({
      operationId,
      method: endpoint.method,
      path,
      pathParams: [...path.matchAll(/\{(\+?)(\w+)\}/g)].map((match) => ({
        name: match[2]!,
        catchAll: match[1] === "+",
      })),
      ...(schemas.params && { params: schemas.params }),
      ...(schemas.query && { query: schemas.query }),
      ...(schemas.requestHeaders &&
        { requestHeaders: schemas.requestHeaders }),
      ...(schemas.body && { body: schemas.body }),
      ...(schemas.response && { response: schemas.response }),
      ...(endpoint.status !== undefined && { status: endpoint.status }),
      ...(schemas.successes && { successes: schemas.successes }),
      ...(schemas.headers && { headers: schemas.headers }),
      ...(schemas.errors && { errors: schemas.errors }),
      ...(schemas.events && { events: schemas.events }),
      ...(endpoint.keepAlive !== undefined &&
        { keepAlive: endpoint.keepAlive }),
      ...(endpoint.pagination && { pagination: endpoint.pagination }),
      ...(endpoint.summary && { summary: endpoint.summary }),
      ...(endpoint.description && { description: endpoint.description }),
      ...(endpoint.tags && { tags: endpoint.tags }),
      ...(endpoint.policy && { policy: endpoint.policy }),
      ...(endpoint.stream && { stream: true as const }),
      ...(endpoint.accept && { accept: endpoint.accept }),
      ...(endpoint.contentType && { contentType: endpoint.contentType }),
    });
  }

  operations.sort((a, b) =>
    a.path === b.path
      ? a.method.localeCompare(b.method)
      : a.path.localeCompare(b.path)
  );

  const contract: Contract = { version: 1, operations };
  checkOperationIds(contract);
  if (options.output) {
    await writeFile(options.output, JSON.stringify(contract, null, 2) + "\n");
  }
  return contract;
}

/**
 * The ids the schemas of a contract were given (`.meta({ id })`), in the
 * order they are first met: the names of `$defs` in every document,
 * except the ones Zod makes up itself (`__schema0`). A generator keeps
 * them for those schemas before it names anything else.
 */
export function schemaIds(contract: Contract): string[] {
  const ids = new Set<string>();
  const add = (schema: JsonSchema | undefined) => {
    const defs = schema?.$defs as Record<string, unknown> | undefined;
    for (const key of Object.keys(defs ?? {})) {
      if (!/^__schema\d+$/.test(key)) ids.add(key);
    }
  };
  for (const operation of contract.operations) {
    add(operation.params);
    add(operation.query);
    add(operation.requestHeaders);
    add(operation.body);
    add(operation.response);
    for (
      const part of [
        operation.successes,
        operation.headers,
        operation.errors,
        operation.events,
      ]
    ) {
      for (const schema of Object.values(part ?? {})) add(schema);
    }
  }
  return [...ids];
}

/** The words of an id, lower case: `fooBar` and `foo_bar` are `foo bar`. */
function words(id: string): string {
  return id
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase())
    .join(" ");
}

/**
 * Refuse operation ids that are one name once a generator writes them in
 * its case: `fooBar` and `foo_bar` are both `foo_bar` in Python and Rust,
 * and `FooBar` in their types, so neither could have the name its id
 * asks for. `generateContract()` calls it, and so does every renderer,
 * which may be given a contract made by hand.
 */
export function checkOperationIds(contract: Contract): void {
  const seen = new Map<string, ContractOperation>();
  for (const operation of contract.operations) {
    const key = words(operation.operationId);
    const other = seen.get(key);
    if (other !== undefined) {
      throw new Error(
        `The operation ids "${other.operationId}" (${other.method} ${other.path}) and "${operation.operationId}" (${operation.method} ${operation.path}) are one name once written in snake_case or PascalCase. Give one of them another \`operationId\`.`,
      );
    }
    seen.set(key, operation);
  }
}

/**
 * The schema of the items of a paginated response.
 *
 * @param response The schema of the response.
 * @param path Where the items are in it: a field, or a dotted path.
 */
export function itemsSchema(
  response: JsonSchema,
  path: string,
): JsonSchema | undefined {
  const defs = (response.$defs ?? {}) as Record<string, JsonSchema>;
  const resolve = (schema: JsonSchema | undefined): JsonSchema | undefined => {
    if (schema && typeof schema.$ref === "string") {
      return schema.$ref === "#"
        ? response
        : defs[schema.$ref.replace(/^#\/\$defs\//, "")];
    }
    return schema;
  };

  let current = resolve(response);
  for (const key of path.split(".")) {
    const properties = current?.properties as
      | Record<string, JsonSchema>
      | undefined;
    current = resolve(properties?.[key]);
  }
  const items = current?.items;
  if (!items || typeof items !== "object") return undefined;
  return { ...(items as JsonSchema), $defs: defs };
}

export { generateDuplexContract } from "./duplex.ts";
export type {
  DuplexContract,
  DuplexContractFieldSummary,
  DuplexFrameContract,
  DuplexOperationContract,
  GenerateDuplexContractOptions,
} from "./duplex.ts";
