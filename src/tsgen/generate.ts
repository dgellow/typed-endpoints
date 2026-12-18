import { writeFile } from "node:fs/promises";
import { denoEval, isDeno } from "../core/runtime.ts";
import type { AnyPaginationMeta } from "../pagination/types.ts";
import {
  apiPathToClientTemplate,
  apiPathToTemplate,
  capitalize,
  deriveOperationId,
  HTTP_METHODS,
  httpMethodToResourceMethod,
  pathToResourceSegments,
  type RouteConvention,
  routeSources,
} from "../core/routes.ts";
import { pathToTypeName } from "./path.ts";
import {
  isIdentifier,
  type TsTypeGraph,
  type TsTypeNode,
  type TypeId,
} from "./ir.ts";
import {
  pascalCase,
  planTypes,
  type RootEntry,
  singularize,
  type TypePlan,
} from "./plan.ts";
import { attachRhs, formatType } from "./format.ts";
import {
  type Extraction,
  type ExtractOptions,
  extractRoutes,
  type MethodSchemas,
  type RouteSource,
} from "./extract.ts";

/** Options of `generateTypes()`. */
export interface TypeGenOptions {
  /** Directories containing route files. Defaults to ["routes/api"] */
  readonly routesDirs?: readonly string[] | undefined;
  /** Output file path. If provided, writes generated types to this file */
  readonly output?: string | undefined;
  /**
   * Path to deno.json config file. When provided, route files are imported
   * in a subprocess that uses the config's import map. This is needed when
   * running the CLI as an external package.
   *
   * Deno only. Bun and Node resolve a route file's imports from the file
   * itself, so the option has no effect there.
   */
  readonly config?: string | undefined;
  /**
   * Output format. Defaults to "types" for backwards compatibility.
   * - "types": Flat type exports (UsersGetResponse, etc.)
   * - "client": Resource-based Api interface for use with createClient()
   * - "routes": Runtime route metadata for use with createHttpExecutor()
   */
  readonly format?: "types" | "client" | "routes" | undefined;
  /**
   * The framework whose route file layout `routesDirs` follows. Defaults
   * to "fresh" (`routes/api/users/[id].ts`), which is also what the Bun,
   * Hono and fetch integrations read. See `RouteConvention`.
   */
  readonly convention?: RouteConvention | undefined;
  /**
   * Module the generated client types import their helper types from.
   * Only used by the "client" format, and only when an endpoint's response
   * type depends on the request (`projection()`, `expansion()`).
   * Defaults to "@dgellow/typed-endpoints/client".
   */
  readonly clientImport?: string | undefined;
}

// =============================================================================
// Extraction
// =============================================================================

/** Line prefix that marks the result in the subprocess output. */
const RESULT_MARKER = "__TYPED_ENDPOINTS_RESULT__";

/**
 * Run the extraction in a subprocess that uses the given config.
 *
 * One subprocess imports all route files. It loads `extract.ts` by URL, so
 * the same code runs here and there. Route modules may print while they are
 * imported; the result is the line that starts with the marker.
 */
async function extractWithConfig(
  sources: RouteSource[],
  configPath: string,
  extractOptions: ExtractOptions,
): Promise<Extraction> {
  const extractUrl = new URL("./extract.ts", import.meta.url).href;
  const script = `
    const { extractRoutes } = await import(${JSON.stringify(extractUrl)});
    try {
      const result = await extractRoutes(
        JSON.parse(Deno.args[0]),
        JSON.parse(Deno.args[1]),
      );
      console.log(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(result));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      Deno.exit(1);
    }
  `;

  const { code, stdout, stderr } = await denoEval(configPath, script, [
    JSON.stringify(sources),
    JSON.stringify(extractOptions),
  ]);

  if (code !== 0) {
    throw new Error(stderr.trim());
  }

  const resultLine = stdout.split("\n")
    .findLast((line) => line.startsWith(RESULT_MARKER));
  if (resultLine === undefined) {
    throw new Error("Route extraction subprocess produced no result");
  }
  return JSON.parse(resultLine.slice(RESULT_MARKER.length));
}

// =============================================================================
// Endpoints
// =============================================================================

/** One method of one route, as the generators see it. */
export interface EndpointType {
  /** Base of the generated type names, e.g. `UsersByIdGet`. */
  readonly name: string;
  /** URL path in file-route notation, e.g. `/api/users/[id]`. */
  readonly path: string;
  readonly method: string;
  /** Every method the path defines, across files. */
  readonly siblings: readonly string[];
  readonly filePath: string;
  readonly request?: TypeId | undefined;
  readonly query?: TypeId | undefined;
  readonly params?: TypeId | undefined;
  /** The request headers the endpoint declares, input side. */
  readonly requestHeaders?: TypeId | undefined;
  readonly response?: TypeId | undefined;
  /** The response with request-dependent places as `Dependent<...>`. */
  readonly dependentResponse?: TypeId | undefined;
  readonly events?: Readonly<Record<string, TypeId>> | undefined;
  /** Bodies of the successes declared besides `response`, by status. */
  readonly successes?: Readonly<Record<string, TypeId>> | undefined;
  /** The headers each answer declares, by status. */
  readonly headers?: Readonly<Record<string, TypeId>> | undefined;
  /** Bodies of the declared error responses, by status. */
  readonly errors?: Readonly<Record<string, TypeId>> | undefined;
  readonly pagination?: AnyPaginationMeta | undefined;
  readonly operationId?: string | undefined;
  /** The parts as JSON Schema, when the extraction was asked for them. */
  readonly schemas?: MethodSchemas | undefined;
  readonly summary?: string | undefined;
  readonly description?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  /** For an event stream: milliseconds of silence before a keep-alive. */
  readonly keepAlive?: number | undefined;
  /** The status of a success, when the endpoint sets one. */
  readonly status?: number | undefined;
  /** Name of the `EndpointPolicy` declared on the endpoint, if any. */
  readonly policy?: string | undefined;
  /** True when defined with `streamEndpoint()`. */
  readonly stream?: true | undefined;
  /** Request media types accepted by a `streamEndpoint()`. */
  readonly accept?: readonly string[] | undefined;
  /** Non-JSON response media type produced by a `streamEndpoint()`. */
  readonly contentType?: string | undefined;
  /** Explicit resource path segments for `format: "client"`. */
  readonly resourcePath?: readonly string[] | undefined;
  /** Explicit resource method name for `format: "client"`. */
  readonly clientMethod?: string | undefined;
}

function describe(endpoint: EndpointType): string {
  return `${endpoint.method} ${endpoint.path} (${endpoint.filePath})`;
}

/**
 * Fail when two endpoints derive the same generated name.
 *
 * `entries` pairs each generated name with the endpoint it came from.
 */
function assertNoCollisions(
  what: string,
  entries: readonly (readonly [string, EndpointType])[],
  hint: string,
): void {
  const byName = new Map<string, EndpointType[]>();
  for (const [name, endpoint] of entries) {
    const list = byName.get(name);
    if (list) list.push(endpoint);
    else byName.set(name, [endpoint]);
  }

  const collisions = [...byName].filter(([, list]) => list.length > 1);
  if (collisions.length === 0) return;

  const lines = collisions.map(([name, list]) =>
    `  ${name}: ${list.map(describe).join(" and ")}`
  );
  throw new Error(
    `Several endpoints generate the same ${what}:\n${
      lines.join("\n")
    }\n${hint}`,
  );
}

function buildEndpoints(extraction: Extraction): EndpointType[] {
  const endpoints: EndpointType[] = [];

  // How many methods a path has, across files: one file per method is a
  // layout too (Nitro's `users.get.ts` next to `users.post.ts`).
  const methodsOfPath = new Map<string, string[]>();
  for (const { apiPath, methods } of extraction.routes) {
    const defined = HTTP_METHODS.filter((m) => methods[m]);
    methodsOfPath.set(apiPath, [
      ...methodsOfPath.get(apiPath) ?? [],
      ...defined,
    ]);
  }

  for (const { filePath, apiPath, methods } of extraction.routes) {
    const baseName = pathToTypeName(apiPath);
    const defined = HTTP_METHODS.filter((m) => methods[m]);

    for (const method of defined) {
      const def = methods[method];
      if (!def) continue;
      // Disambiguate if multiple methods on same endpoint
      const name = methodsOfPath.get(apiPath)!.length > 1
        ? `${baseName}${capitalize(method.toLowerCase())}`
        : baseName;

      endpoints.push({
        name,
        path: apiPath,
        method,
        siblings: methodsOfPath.get(apiPath)!,
        filePath,
        request: def.body,
        query: def.query,
        params: def.params,
        requestHeaders: def.requestHeaders,
        response: def.response,
        dependentResponse: def.dependentResponse,
        events: def.events,
        successes: def.successes,
        headers: def.headers,
        errors: def.errors,
        pagination: def.pagination as AnyPaginationMeta | undefined,
        operationId: def.operationId,
        schemas: def.schemas,
        summary: def.summary,
        description: def.description,
        tags: def.tags,
        keepAlive: def.keepAlive,
        status: def.status,
        policy: def.policy,
        stream: def.stream,
        accept: def.accept,
        contentType: def.contentType,
        resourcePath: def.resourcePath,
        clientMethod: def.clientMethod,
      });
    }
  }

  return endpoints;
}

/** What every generator needs from the routes: which, and from where. */
export interface RouteOptions {
  /** Directories containing route files. Defaults to ["routes/api"] */
  readonly routesDirs?: readonly string[] | undefined;
  /** Path to a deno.json whose import map the route files use (Deno). */
  readonly config?: string | undefined;
  /** The framework whose route file layout `routesDirs` follows. */
  readonly convention?: RouteConvention | undefined;
}

/**
 * Import the route files and describe their endpoints.
 *
 * Shared by the TypeScript generator and by the generators for other
 * languages, which ask for JSON Schema (`extractOptions.jsonSchema`).
 */
export async function loadEndpoints(
  options: RouteOptions,
  extractOptions: ExtractOptions = {},
): Promise<{ endpoints: EndpointType[]; extraction: Extraction }> {
  const {
    routesDirs = ["routes/api"],
    config,
    convention = "fresh",
  } = options;

  // On Deno, a config means the route files resolve their imports through
  // its import map, which takes a subprocess. Bun and Node resolve from the
  // importing file, so there the modules are imported into this process.
  const inSubprocess = config !== undefined && isDeno();
  const sources = await routeSources(routesDirs, convention, !inSubprocess);

  const extraction = inSubprocess
    ? await extractWithConfig(sources, config, extractOptions)
    : await extractRoutes(sources, extractOptions);

  return { endpoints: buildEndpoints(extraction), extraction };
}

/**
 * Generate TypeScript types from API route Zod schemas.
 * Returns the generated types as a string.
 * If `output` is provided, also writes to that file.
 */
export async function generateTypes(
  options: TypeGenOptions = {},
): Promise<string> {
  const { output } = options;
  const format = options.format ?? "types";
  const { endpoints, extraction } = await loadEndpoints(options, {
    tsTypes: format !== "routes",
  });

  const graph: TsTypeGraph = extraction.graph ?? { nodes: [], meta: {} };

  let content: string;
  switch (format) {
    case "client":
      content = generateClientFormat(
        endpoints,
        graph,
        options.clientImport ?? "@dgellow/typed-endpoints/client",
      );
      break;
    case "routes":
      content = generateRoutesFormat(endpoints);
      break;
    default:
      content = generateTypesFormat(endpoints, graph);
  }

  if (output) {
    await writeFile(output, content);
  }

  return content;
}

// =============================================================================
// Shared rendering
// =============================================================================

/** Named/shared types hoisted by the planner, rendered alphabetically. */
function renderDeclarations(
  graph: TsTypeGraph,
  plan: TypePlan,
): string[] {
  if (plan.declarations.length === 0) return [];
  const lines: string[] = ["// Named types"];
  for (const { id, name } of plan.declarations) {
    const prefix = `export type ${name} =`;
    const body = formatType(graph, plan, id, {
      indent: "",
      linePrefixLength: prefix.length + 1,
      expandRoot: true,
    });
    lines.push(`${attachRhs(prefix, body)};`);
  }
  lines.push("");
  return lines;
}

/** Add an object node mapping keys (or numeric HTTP status codes) to `TypeId`s. */
function appendRecordObject(
  nodes: TsTypeNode[],
  entries: Readonly<Record<string, TypeId>>,
  numericKeys = false,
): TypeId {
  const id = nodes.length;
  nodes.push({
    kind: "object",
    props: Object.entries(entries).map(([key, type]) => ({
      key,
      type,
      optional: false,
      ...(numericKeys ? { numericKey: true } : {}),
    })),
  });
  return id;
}

/** Domain-friendly singular hint derived from an endpoint's resource path. */
function resourceHint(endpoint: EndpointType): string {
  const segments = endpoint.resourcePath
    ? [...endpoint.resourcePath]
    : pathToResourceSegments(endpoint.path);
  const last = segments[segments.length - 1];
  return last ? singularize(pascalCase(last)) : endpoint.name;
}

// =============================================================================
// "types" format
// =============================================================================

/**
 * Generate flat type exports (`UsersGetResponse`, etc.), sharing common
 * nested schemas via hoisted `export type` declarations.
 */
function generateTypesFormat(
  endpoints: EndpointType[],
  baseGraph: TsTypeGraph,
): string {
  assertNoCollisions(
    "type name",
    endpoints.map((e) => [e.name, e] as const),
    "Type names are derived from the route path; rename one of the routes.",
  );

  const nodes: TsTypeNode[] = [...baseGraph.nodes];
  const graph: TsTypeGraph = { nodes, meta: baseGraph.meta };
  const roots: RootEntry[] = [];
  const forbid = new Set<string>();
  const eventObjects = new Map<EndpointType, TypeId>();

  const register = (
    exportName: string,
    id: TypeId,
    hint = exportName,
  ): void => {
    forbid.add(exportName);
    roots.push({ id, hint, role: "part" });
  };

  for (const endpoint of endpoints) {
    const { name } = endpoint;
    const res = resourceHint(endpoint);
    if (endpoint.params !== undefined) {
      register(`${name}Params`, endpoint.params, `${res}Params`);
    }
    if (endpoint.query !== undefined) {
      register(`${name}Query`, endpoint.query, `${res}Query`);
    }
    if (endpoint.requestHeaders !== undefined) {
      register(
        `${name}RequestHeaders`,
        endpoint.requestHeaders,
        `${res}RequestHeaders`,
      );
    }
    if (endpoint.request !== undefined) {
      register(`${name}Request`, endpoint.request, `${res}Input`);
    }
    if (endpoint.response !== undefined) {
      register(`${name}Response`, endpoint.response, res);
    }
    if (endpoint.events) {
      const evId = appendRecordObject(nodes, endpoint.events);
      eventObjects.set(endpoint, evId);
      register(`${name}Events`, evId, `${res}Events`);
    }
    for (const [status, id] of Object.entries(endpoint.successes ?? {})) {
      register(`${name}Response${status}`, id, res);
    }
    for (const [status, id] of Object.entries(endpoint.errors ?? {})) {
      register(`${name}Error${status}`, id, "ApiError");
    }
    for (const [status, id] of Object.entries(endpoint.headers ?? {})) {
      register(`${name}Headers${status}`, id, "ResponseHeaders");
    }
  }

  const plan = planTypes(graph, roots, { forbid });

  const lines: string[] = [
    "// Auto-generated from API route Zod schemas",
    "// Do not edit manually",
    "",
    ...renderDeclarations(graph, plan),
  ];

  const emitExport = (exportName: string, id: TypeId): void => {
    const prefix = `export type ${exportName} =`;
    const body = formatType(graph, plan, id, {
      indent: "",
      linePrefixLength: prefix.length + 1,
    });
    lines.push(`${attachRhs(prefix, body)};`);
  };

  for (const endpoint of endpoints) {
    const { name } = endpoint;
    lines.push(`// ${endpoint.method} ${endpoint.path}`);

    if (endpoint.params !== undefined) {
      emitExport(`${name}Params`, endpoint.params);
    }
    if (endpoint.query !== undefined) {
      emitExport(`${name}Query`, endpoint.query);
    }
    if (endpoint.requestHeaders !== undefined) {
      emitExport(`${name}RequestHeaders`, endpoint.requestHeaders);
    }
    if (endpoint.request !== undefined) {
      emitExport(`${name}Request`, endpoint.request);
    }
    if (endpoint.response !== undefined) {
      emitExport(`${name}Response`, endpoint.response);
    }
    const evId = eventObjects.get(endpoint);
    if (evId !== undefined) {
      emitExport(`${name}Events`, evId);
    }
    for (const [status, id] of Object.entries(endpoint.successes ?? {})) {
      emitExport(`${name}Response${status}`, id);
    }
    for (const [status, id] of Object.entries(endpoint.errors ?? {})) {
      emitExport(`${name}Error${status}`, id);
    }
    for (const [status, id] of Object.entries(endpoint.headers ?? {})) {
      emitExport(`${name}Headers${status}`, id);
    }

    lines.push("");
  }

  return lines.join("\n");
}

// =============================================================================
// "routes" format
// =============================================================================

/**
 * Generate runtime route metadata for use with createHttpExecutor().
 *
 * Output example:
 * ```typescript
 * export const apiRoutes = {
 *   login: { method: "POST", path: "/api/auth/login" },
 *   usersRetrieve: { method: "GET", path: "/api/users/{id}" },
 * } as const;
 * export type ApiRoutes = typeof apiRoutes;
 * export type RouteId = keyof ApiRoutes;
 * ```
 */
function generateRoutesFormat(endpoints: EndpointType[]): string {
  // Use explicit operationId if available, otherwise derive from path/method
  const ids = endpoints.map((endpoint) =>
    [
      endpoint.operationId ??
        deriveOperationId(endpoint.path, endpoint.method, endpoint.siblings),
      endpoint,
    ] as const
  );

  assertNoCollisions(
    "route id",
    ids,
    "Set a distinct `operationId` on one endpoint of each pair.",
  );

  const lines: string[] = [
    "// Auto-generated route metadata for use with createHttpExecutor()",
    "// Do not edit manually",
    "",
    "export const apiRoutes = {",
  ];

  for (const [id, endpoint] of ids) {
    // Convert Fresh-style [param] to {param} for HTTP executor
    const httpPath = apiPathToTemplate(endpoint.path);
    const key = isIdentifier(id) ? id : JSON.stringify(id);

    lines.push(
      `  ${key}: { method: "${endpoint.method}", path: ${
        JSON.stringify(httpPath)
      } },`,
    );
  }

  lines.push("} as const;");
  lines.push("");
  lines.push("export type ApiRoutes = typeof apiRoutes;");
  lines.push("export type RouteId = keyof ApiRoutes;");
  lines.push("");

  return lines.join("\n");
}

// =============================================================================
// "client" format
// =============================================================================

interface ResourceMethod {
  readonly endpoint: EndpointType;
  readonly successesId?: TypeId | undefined;
  readonly headersId?: TypeId | undefined;
  readonly errorsId?: TypeId | undefined;
}

interface ResourceNode {
  readonly methods: Record<string, ResourceMethod>;
  readonly children: Record<string, ResourceNode>;
}

/** Style-specific pagination fields, in output order. */
const PAGINATION_FIELDS: Record<AnyPaginationMeta["style"], string[]> = {
  cursor: ["cursor", "cursorParam"],
  cursorId: ["cursorIdParam", "idField"],
  offset: ["total", "offsetParam"],
  page: ["pageParam", "perPageParam", "total", "totalPages"],
  url: ["nextUrl", "prevUrl"],
};

/** The fields of pagination metadata that have a value, in output order. */
function paginationEntries(meta: AnyPaginationMeta): [string, string][] {
  const values = meta as unknown as Record<string, string | undefined>;
  return ["style", "items", "limitParam", ...PAGINATION_FIELDS[meta.style]]
    .filter((field) => values[field])
    .map((field) => [field, values[field] as string]);
}

function renderPagination(meta: AnyPaginationMeta, indent: string): string[] {
  return [
    `${indent}pagination: {`,
    ...paginationEntries(meta).map(([field, value]) =>
      `${indent}  ${field}: ${JSON.stringify(value)};`
    ),
    `${indent}};`,
  ];
}

/** Pagination metadata as a value, for the route table. */
function paginationValue(meta: AnyPaginationMeta): string {
  return `{ ${
    paginationEntries(meta).map(([field, value]) =>
      `${field}: ${JSON.stringify(value)}`
    ).join(", ")
  } }`;
}

/**
 * Client methods that take a body unless the route table says otherwise
 * (`BODY_METHODS` in `client/index.ts`).
 */
const BODY_METHOD_NAMES: ReadonlySet<string> = new Set([
  "create",
  "update",
  "replace",
]);

/**
 * Generate resource-based Api interface and runtime route table for use with
 * `createClient()`.
 */
function generateClientFormat(
  endpoints: EndpointType[],
  baseGraph: TsTypeGraph,
  clientImport: string,
): string {
  // Each endpoint becomes `<segments>.<method>` in the interface.
  const placed = endpoints.map((endpoint) => {
    const segments = endpoint.resourcePath
      ? [...endpoint.resourcePath]
      : pathToResourceSegments(endpoint.path);
    // SSE endpoints use "subscribe" method unless explicitly overridden
    const methodName = endpoint.clientMethod ?? (
      endpoint.events ? "subscribe" : httpMethodToResourceMethod(
        endpoint.method,
        endpoint.path,
        endpoint.siblings,
      )
    );
    return { endpoint, segments, methodName };
  });

  assertNoCollisions(
    "client method",
    placed.map((p) => [[...p.segments, p.methodName].join("."), p.endpoint]),
    "The client names methods by HTTP method and path shape; these endpoints cannot both be in one generated client.",
  );

  // Synthesise status-map object nodes (`errors`, `headers`, `successes`) into
  // a shallow copy of the arena so identical maps (e.g. shared `ApiErrors`)
  // deduplicate through the exact same planner pass.
  const nodes: TsTypeNode[] = [...baseGraph.nodes];
  const graph: TsTypeGraph = { nodes, meta: baseGraph.meta };
  const roots: RootEntry[] = [];

  // Build resource tree
  const root: ResourceNode = { methods: {}, children: {} };
  for (const { endpoint, segments, methodName } of placed) {
    let node = root;
    for (const segment of segments) {
      node = node.children[segment] ??= { methods: {}, children: {} };
    }

    const successesId = endpoint.successes
      ? appendRecordObject(nodes, endpoint.successes, true)
      : undefined;
    const headersId = endpoint.headers
      ? appendRecordObject(nodes, endpoint.headers, true)
      : undefined;
    const errorsId = endpoint.errors
      ? appendRecordObject(nodes, endpoint.errors, true)
      : undefined;

    node.methods[methodName] = { endpoint, successesId, headersId, errorsId };
    const res = resourceHint(endpoint);

    if (endpoint.params !== undefined) {
      roots.push({
        id: endpoint.params,
        hint: `${res}Params`,
        role: "part",
      });
    }
    if (endpoint.query !== undefined) {
      roots.push({
        id: endpoint.query,
        hint: `${res}Query`,
        role: "part",
      });
    }
    if (endpoint.requestHeaders !== undefined) {
      roots.push({
        id: endpoint.requestHeaders,
        hint: `${res}RequestHeaders`,
        role: "part",
      });
    }
    if (endpoint.request !== undefined) {
      roots.push({
        id: endpoint.request,
        hint: `${res}Input`,
        role: "part",
      });
    }
    const responseId = endpoint.dependentResponse ?? endpoint.response;
    if (responseId !== undefined) {
      roots.push({
        id: responseId,
        hint: res,
        role: "part",
      });
    }
    if (successesId !== undefined) {
      roots.push({
        id: successesId,
        hint: `${res}Successes`,
        role: "part",
      });
    }
    if (headersId !== undefined) {
      roots.push({
        id: headersId,
        hint: "ResponseHeaders",
        role: "headers",
      });
    }
    if (errorsId !== undefined) {
      roots.push({
        id: errorsId,
        hint: "ApiErrors",
        role: "errors",
      });
    }
    for (const [eventName, eventId] of Object.entries(endpoint.events ?? {})) {
      roots.push({
        id: eventId,
        hint: `${eventName}Event`,
        role: "event",
      });
    }
  }

  // A resource and a method of the same parent cannot share a name.
  const shadowed: [string, EndpointType][] = [];
  const findShadowed = (node: ResourceNode, path: string[]): void => {
    for (const [name, child] of Object.entries(node.children)) {
      const method = node.methods[name];
      if (method) shadowed.push([[...path, name].join("."), method.endpoint]);
      findShadowed(child, [...path, name]);
    }
  };
  findShadowed(root, []);
  if (shadowed.length > 0) {
    throw new Error(
      `A client method and a nested resource have the same name:\n${
        shadowed.map(([name, e]) => `  ${name}: ${describe(e)}`).join("\n")
      }`,
    );
  }

  const plan = planTypes(graph, roots);

  // Generate TypeScript interface
  const lines: string[] = [
    "// Auto-generated API types for use with createClient()",
    "// Do not edit manually",
    "",
    // Types that compute a response type from the arguments of a call.
    ...(plan.helpers.length > 0
      ? [
        `import type { ${plan.helpers.join(", ")} } from ${
          JSON.stringify(clientImport)
        };`,
        "",
      ]
      : []),
    ...renderDeclarations(graph, plan),
    "export interface Api {",
  ];

  const emitField = (indent: string, key: string, id: TypeId): void => {
    const prefix = `${indent}${key}:`;
    const body = formatType(graph, plan, id, {
      indent,
      linePrefixLength: key.length + 2,
    });
    lines.push(`${attachRhs(prefix, body)};`);
  };

  function renderNode(node: ResourceNode, indent: string): void {
    for (
      const [methodName, { endpoint, successesId, headersId, errorsId }]
        of Object.entries(node.methods)
    ) {
      lines.push(`${indent}${methodName}: {`);
      const fieldIndent = `${indent}  `;
      // The path template tells the client types which path parameters a
      // call supplies: the trailing one as `id`, the others in `params`.
      lines.push(
        `${fieldIndent}path: ${
          JSON.stringify(apiPathToClientTemplate(endpoint.path))
        };`,
      );
      if (endpoint.params !== undefined) {
        emitField(fieldIndent, "params", endpoint.params);
      }
      if (endpoint.query !== undefined) {
        emitField(fieldIndent, "query", endpoint.query);
      }
      if (endpoint.requestHeaders !== undefined) {
        // What a call sends in `options.headers`.
        emitField(fieldIndent, "requestHeaders", endpoint.requestHeaders);
      }
      if (endpoint.request !== undefined) {
        emitField(fieldIndent, "body", endpoint.request);
      }
      if (endpoint.dependentResponse !== undefined) {
        // The client applies the families in this type to each call.
        emitField(fieldIndent, "response", endpoint.dependentResponse);
        lines.push(`${fieldIndent}dependent: true;`);
      } else if (endpoint.response !== undefined) {
        emitField(fieldIndent, "response", endpoint.response);
      } else if (!endpoint.events) {
        // An answer without a response schema has no body (a 204 by
        // default, or the status the endpoint sets): the call resolves
        // with nothing.
        lines.push(`${fieldIndent}response: undefined;`);
      }
      if (!endpoint.events) {
        // The status of the success of `response`: what `method.result()`
        // gives for it, which it tells apart from the other successes and
        // finds the headers of.
        lines.push(
          `${fieldIndent}status: ${
            endpoint.status ??
              (endpoint.method === "HEAD" || endpoint.response !== undefined
                ? 200
                : 204)
          };`,
        );
      }
      if (successesId !== undefined) {
        emitField(fieldIndent, "successes", successesId);
      }
      if (headersId !== undefined) {
        // The headers `method.result()` gives with each answer.
        emitField(fieldIndent, "headers", headersId);
      }
      if (endpoint.events) {
        lines.push(`${fieldIndent}events: {`);
        const eventIndent = `${fieldIndent}  `;
        for (const [eventName, eventId] of Object.entries(endpoint.events)) {
          const key = isIdentifier(eventName)
            ? eventName
            : JSON.stringify(eventName);
          emitField(eventIndent, key, eventId);
        }
        lines.push(`${fieldIndent}};`);
      }
      if (errorsId !== undefined) {
        // What `method.result()` returns as a value, not an exception.
        emitField(fieldIndent, "errors", errorsId);
      }
      if (endpoint.pagination) {
        lines.push(...renderPagination(endpoint.pagination, fieldIndent));
      }
      lines.push(`${indent}};`);
    }

    for (const [name, child] of Object.entries(node.children)) {
      const key = isIdentifier(name) ? name : JSON.stringify(name);
      lines.push(`${indent}${key}: {`);
      renderNode(child, indent + "  ");
      lines.push(`${indent}};`);
    }
  }

  renderNode(root, "  ");

  lines.push("}");
  lines.push("");

  // Hoist repeated `errors: [...]` arrays in the runtime route table so a
  // shared error set is allocated once and written once.
  const errorListCounts = new Map<string, number>();
  for (const { endpoint } of placed) {
    if (!endpoint.errors) continue;
    const literal = `[${Object.keys(endpoint.errors).join(", ")}]`;
    errorListCounts.set(literal, (errorListCounts.get(literal) ?? 0) + 1);
  }
  const hoistedErrorLists = [...errorListCounts.entries()]
    .filter(([literal, count]) =>
      count >= 2 && (count - 1) * literal.length > count * 8 + 24
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const errorConstNames = new Map<string, string>();
  if (hoistedErrorLists.length === 1) {
    const [literal] = hoistedErrorLists[0]!;
    errorConstNames.set(literal, "_errors");
    lines.push(`const _errors = ${literal} as const;`);
    lines.push("");
  } else if (hoistedErrorLists.length > 1) {
    hoistedErrorLists.forEach(([literal], idx) => {
      const name = `_errors${idx + 1}`;
      errorConstNames.set(literal, name);
      lines.push(`const ${name} = ${literal} as const;`);
    });
    lines.push("");
  }

  // The same routes as a value: how the client turns `users.posts.list`
  // into a method and a URL, and how it finds the next page of a paginated
  // endpoint. Types are erased, so it cannot read `Api`.
  lines.push("/** Pass to `createClient<Api>({ baseUrl, routes })`. */");
  lines.push("export const routes = {");
  for (const { endpoint, segments, methodName } of placed) {
    const pagination = endpoint.pagination
      ? `, pagination: ${paginationValue(endpoint.pagination)}`
      : "";
    let errors = "";
    if (endpoint.errors) {
      const literal = `[${Object.keys(endpoint.errors).join(", ")}]`;
      const constName = errorConstNames.get(literal);
      errors = `, errors: ${constName ?? literal}`;
    }
    // Whether the call takes a body, where the method name does not say
    // so: a `delete` that carries one, a `create`, `update` or `replace`
    // that carries none.
    const takesBody = endpoint.request !== undefined;
    const body = !BODY_METHOD_NAMES.has(methodName)
      ? takesBody ? ", body: true" : ""
      : !takesBody
      ? ", body: false"
      : "";
    lines.push(
      `  ${JSON.stringify([...segments, methodName].join("."))}: { method: ${
        JSON.stringify(endpoint.method)
      }, path: ${
        JSON.stringify(apiPathToClientTemplate(endpoint.path))
      }${body}${errors}${pagination} },`,
    );
  }
  lines.push("} as const;");
  lines.push("");

  return lines.join("\n");
}
