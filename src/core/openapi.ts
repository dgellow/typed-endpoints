import {
  extendZodWithOpenApi,
  OpenApiGeneratorV31,
  OpenApiGeneratorV32,
  OpenAPIRegistry,
} from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import type { ApiDef, ApiMethodDef, HttpMethod, SseEventDef } from "./types.ts";
import type { AnyPaginationMeta } from "../pagination/types.ts";
import { importRouteApi } from "./module_api.ts";
import { protocolOfModule } from "../protocol/dsl.ts";
import { addProtocolsToSpec } from "../protocol/openapi.ts";
import type { Protocol } from "../protocol/types.ts";
import { denoEval, isDeno, preloadModules } from "./runtime.ts";
import { isOptionalField, unwrapSchema, zodType } from "./zod_internals.ts";
import {
  apiPathToTemplate,
  deriveOperationId,
  filePathToApiPath,
  fileUrlOf,
  HTTP_METHODS,
  type RouteConvention,
  routeSources,
} from "./routes.ts";

/** Extended method def that may include pagination or policy metadata */
interface MethodDefWithPagination extends
  ApiMethodDef<
    z.ZodType | undefined,
    z.ZodType | undefined,
    z.ZodType | undefined
  > {
  readonly __pagination?: AnyPaginationMeta | undefined;
  readonly policy?: { readonly name: string } | undefined;
  readonly stream?: true | undefined;
  readonly accept?: readonly string[] | undefined;
  readonly contentType?: string | undefined;
}

extendZodWithOpenApi(z);

/** The `info` object of the generated spec. */
export interface OpenApiInfo {
  /** API title. Default: `"API"`. */
  readonly title?: string | undefined;
  /** API version. Default: `"1.0.0"`. */
  readonly version?: string | undefined;
  /** API description. */
  readonly description?: string | undefined;
}

/** An entry of the `servers` list of the generated spec. */
export interface OpenApiServer {
  /** Server URL. */
  readonly url: string;
  /** Server description. */
  readonly description?: string | undefined;
  /** Specification extensions (`x-...`), copied as given. */
  readonly [key: `x-${string}`]: unknown;
}

/** Options of `generateOpenApiSpec()`. */
export interface GeneratorOptions {
  /** Directory that holds the route files. Default: `"routes/api"`. */
  readonly routesDir?: string | undefined;
  /**
   * Directories that hold the route files, in place of `routesDir`, as the
   * other generators take them.
   */
  readonly routesDirs?: readonly string[] | undefined;
  /**
   * Path to a `deno.json` whose import map the route files need. On Deno
   * they are then imported in one subprocess that uses it, as the other
   * generators do; elsewhere, and without it, in this process.
   */
  readonly config?: string | undefined;
  /**
   * The framework whose route file layout `routesDir` follows. Default:
   * `"fresh"`. See `RouteConvention`.
   */
  readonly convention?: RouteConvention | undefined;
  /** Contents of the `info` object. */
  readonly info?: OpenApiInfo | undefined;
  /** Contents of the `servers` list. Left out of the spec when empty. */
  readonly servers?: readonly OpenApiServer[] | undefined;
  /**
   * The OpenAPI version of the spec. Default: `"3.1.0"`. The versions
   * differ in how an event stream is described: 3.2 has `itemSchema`, the
   * schema of each event; 3.1 describes the stream as the array of its
   * events.
   */
  readonly openapi?: "3.1.0" | "3.2.0" | undefined;
  /**
   * Fail when a route cannot be described. Default: false.
   *
   * - `false`: a route file that cannot be imported is logged and left out
   *   of the spec; operations whose derived `operationId` collides are
   *   emitted without one.
   * - `true`: both cases throw, with a message that lists every problem.
   */
  readonly strict?: boolean | undefined;
  /**
   * Protocol modules whose protocols the spec lists in `x-protocols`, as
   * `addProtocolsToSpec()` lists them. A protocol module default-exports a
   * protocol, or exports it as `protocol`; it is imported as the route
   * files are, with `config` when one is given. A module that cannot be
   * imported, or that has no protocol, fails the generation in either mode.
   */
  readonly protocols?: readonly string[] | undefined;
}

/** What the generator reads from a route module: `handler.__apiDef`. */
export interface RouteModule {
  /** Handlers created by `createApiHandlers()`, which attaches `__apiDef`. */
  readonly handler?: { __apiDef?: ApiDef | undefined } | undefined;
}

/**
 * Convert file-based route path to OpenAPI path format.
 * e.g. routes/api/users/[id].ts -> /api/users/{id}
 *
 * Everything up to and including the `routes` directory is dropped, so
 * `./routes/...`, `src/routes/...` and absolute paths give the same result.
 * Handles Windows backslashes and route groups like (auth). A catch-all
 * `[...rest]` is described as the single parameter `{rest}`.
 */
export function filePathToOpenApiPath(filePath: string): string {
  return apiPathToTemplate(filePathToApiPath(filePath));
}

function extractPathParams(path: string): string[] {
  const matches = path.match(/\{(\w+)\}/g);
  if (!matches) return [];
  return matches.map((m) => m.slice(1, -1));
}

/**
 * Generate OpenAPI spec by scanning route files.
 * Only includes routes with public: true.
 */
export async function generateOpenApiSpec(
  options?: GeneratorOptions & { readonly openapi?: "3.1.0" | undefined },
): Promise<OpenApiDocument31>;
/** Generate an OpenAPI 3.2 spec by scanning route files. */
export async function generateOpenApiSpec(
  options: GeneratorOptions & { readonly openapi: "3.2.0" },
): Promise<OpenApiDocument32>;
/** Generate an OpenAPI spec of the version `options.openapi` names. */
export async function generateOpenApiSpec(
  options?: GeneratorOptions,
): Promise<OpenApiDocument31 | OpenApiDocument32>;
export async function generateOpenApiSpec(
  options: GeneratorOptions = {},
): Promise<OpenApiDocument31 | OpenApiDocument32> {
  const {
    routesDir = "routes/api",
    info = {},
    servers = [],
    strict = false,
    convention = "fresh",
    openapi = "3.1.0",
    config,
  } = options;
  const routesDirs = options.routesDirs ?? [routesDir];

  if (config !== undefined && isDeno()) {
    return await generateWithConfig({ ...options, routesDirs }, config);
  }

  const registry = new OpenAPIRegistry();

  const problems: string[] = [];
  const operations: Operation[] = [];
  const methodsOfPath = new Map<string, HttpMethod[]>();

  const sources = await routeSources(routesDirs, convention, true);
  await preloadModules(sources.map((source) => source.url));
  for (const source of sources) {
    const { filePath, apiPath } = source;
    let apiDef: ApiDef | undefined;
    try {
      apiDef = await importRouteApi(source) as ApiDef | undefined;
    } catch (error) {
      // The message names the file.
      const problem = error instanceof Error ? error.message : String(error);
      if (!strict) console.warn(problem);
      problems.push(problem);
      continue;
    }
    if (!apiDef) continue;

    for (const method of HTTP_METHODS) {
      const def = apiDef[method];
      if (!def) continue;
      // Every method counts for naming, public or not, so that an id is
      // the same here and in the generated route table.
      methodsOfPath.set(apiPath, [...methodsOfPath.get(apiPath) ?? [], method]);
      if (!def.public) continue;
      operations.push({
        filePath,
        apiPath,
        path: apiPathToTemplate(apiPath),
        method,
        def,
        operationId: def.operationId ?? "",
      });
    }
  }

  // A derived id depends on the other methods of the path (PUT is
  // "replace" next to PATCH), which may be defined in other files.
  for (const op of operations) {
    op.operationId ||= deriveOperationId(
      op.apiPath,
      op.method,
      methodsOfPath.get(op.apiPath),
    );
  }

  // operationId must be unique within a spec.
  const byId = Map.groupBy(operations, (op) => op.operationId);
  for (const [id, group] of byId) {
    if (group.length < 2) continue;
    const where = group
      .map((op) => `${op.method} ${op.path} (${op.filePath})`)
      .join(" and ");
    const problem =
      `operationId "${id}" is used by ${where}; set a distinct \`operationId\` on one of them`;
    if (!strict) {
      console.warn(`${problem}. They are emitted without an operationId.`);
    }
    problems.push(problem);
  }

  if (strict && problems.length > 0) {
    throw new Error(
      `OpenAPI generation failed:\n${problems.map((p) => `  ${p}`).join("\n")}`,
    );
  }

  for (const op of operations) {
    const unique = byId.get(op.operationId)!.length === 1;
    registerEndpoint(
      registry,
      op.path,
      op.method,
      op.def,
      extractPathParams(op.path),
      unique ? op.operationId : undefined,
      openapi,
    );
  }

  const generator = openapi === "3.2.0"
    ? new OpenApiGeneratorV32(registry.definitions)
    : new OpenApiGeneratorV31(registry.definitions);
  const document = generator.generateDocument({
    openapi,
    info: {
      title: info.title ?? "API",
      version: info.version ?? "1.0.0",
      ...(info.description !== undefined &&
        { description: info.description }),
    },
    ...(servers.length > 0 && {
      servers: servers.map(({ description, ...server }) => ({
        ...server,
        ...(description !== undefined && { description }),
      })),
    }),
  });
  if (!options.protocols || options.protocols.length === 0) return document;
  const fresh = `?t=${Date.now()}`;
  // deno-lint-ignore no-explicit-any
  const protocols: Protocol<string, any>[] = [];
  // A protocol is told by its name in `x-protocols`.
  const named = new Map<string, string>();
  for (const path of options.protocols) {
    const url = await fileUrlOf(path) + fresh;
    const proto = protocolOfModule(await import(url), path);
    const other = named.get(proto.name);
    if (other !== undefined) {
      throw new Error(
        `two protocols are named "${proto.name}": ${other} and ${path}`,
      );
    }
    named.set(proto.name, path);
    protocols.push(proto);
  }
  return addProtocolsToSpec(document, protocols);
}

/** Line prefix that marks the result in the subprocess output. */
const RESULT_MARKER = "__TYPED_ENDPOINTS_OPENAPI__";

/**
 * Generate the spec in a subprocess that uses the given config, so that
 * the route files resolve their imports through its import map. It loads
 * this module by URL, so the same code runs here and there. Route modules
 * may print while they are imported; the result is the line that starts
 * with the marker.
 */
async function generateWithConfig(
  options: GeneratorOptions,
  config: string,
): Promise<OpenApiDocument31 | OpenApiDocument32> {
  const moduleUrl = new URL("./openapi.ts", import.meta.url).href;
  const script = `
    const { generateOpenApiSpec } = await import(${JSON.stringify(moduleUrl)});
    try {
      const spec = await generateOpenApiSpec(JSON.parse(Deno.args[0]));
      console.log(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(spec));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      Deno.exit(1);
    }
  `;
  const { config: _, ...rest } = options;
  const { code, stdout, stderr } = await denoEval(config, script, [
    JSON.stringify(rest),
  ]);
  if (code !== 0) throw new Error(stderr.trim());
  const line = stdout.split("\n").findLast((text) =>
    text.startsWith(RESULT_MARKER)
  );
  if (line === undefined) {
    throw new Error("OpenAPI generation subprocess produced no result");
  }
  return JSON.parse(line.slice(RESULT_MARKER.length));
}

/** Body of the 400 answer to a request that failed validation. */
const InvalidRequest = z.object({
  error: z.string(),
  in: z.enum(["body", "query", "params", "headers", "json"]),
  issues: z.array(z.object({
    path: z.array(z.union([z.string(), z.number()])),
    message: z.string(),
    code: z.string(),
  })),
});

const invalidRequestSchemas = new WeakMap<OpenAPIRegistry, z.ZodType>();

/** The `InvalidRequest` component, registered once per spec. */
function invalidRequestSchema(registry: OpenAPIRegistry): z.ZodType {
  let schema = invalidRequestSchemas.get(registry);
  if (!schema) {
    schema = registry.register("InvalidRequest", InvalidRequest);
    invalidRequestSchemas.set(registry, schema);
  }
  return schema;
}

/** A public endpoint method that goes into the spec. */
interface Operation {
  readonly filePath: string;
  /** Path in file-route notation, e.g. `/api/users/[id]`. */
  readonly apiPath: string;
  /** Path template, e.g. `/api/users/{id}`. */
  readonly path: string;
  readonly method: HttpMethod;
  readonly def: MethodDefWithPagination;
  /** Explicit, or derived once every method of the path is known. */
  operationId: string;
}

function registerEndpoint(
  registry: OpenAPIRegistry,
  path: string,
  method: HttpMethod,
  def: MethodDefWithPagination,
  pathParams: string[],
  operationId: string | undefined,
  openapi: "3.1.0" | "3.2.0",
): void {
  const request: Record<string, unknown> = {};

  if (pathParams.length > 0) {
    if (def.params) {
      request.params = def.params;
    } else {
      const paramSchema: Record<string, z.ZodString> = {};
      for (const param of pathParams) {
        paramSchema[param] = z.string();
      }
      request.params = z.object(paramSchema);
    }
  }

  if (def.query) {
    request.query = queryAsSent(def.query);
  }

  // The request headers, as header parameters: the object they parse to.
  const requestHeaders = unwrapSchema(def.headers, "input");
  if (requestHeaders instanceof z.ZodObject) {
    request.headers = requestHeaders;
  }

  // A body is described for every method that declares one, as it is
  // validated for every method that declares one.
  // A schema that refers to itself is described by Zod's own JSON
  // Schema, with its definitions as components; it is named after the
  // operation when it has no name of its own.
  const base = pascalCase(operationId ?? `${method} ${path}`);
  if ((def.body || def.accept) && method !== "GET" && method !== "HEAD") {
    const content: Record<string, { schema: z.ZodType | JsonSchema }> = {};
    const jsonSchema = def.body
      ? describedSchema(
        registry,
        def.body,
        "input",
        def.bodyName,
        `${base}Body`,
      )
      : undefined;
    if (def.accept && def.accept.length > 0) {
      for (const media of def.accept) {
        const clean = media.trim();
        if (!clean) continue;
        if (
          (clean === "application/json" || clean.endsWith("+json")) &&
          jsonSchema
        ) {
          content[clean] = { schema: jsonSchema };
        } else if (clean === "multipart/form-data") {
          content[clean] = { schema: { type: "object" } };
        } else {
          content[clean] = { schema: { type: "string", format: "binary" } };
        }
      }
      if (jsonSchema && !("application/json" in content)) {
        content["application/json"] = { schema: jsonSchema };
      }
    } else if (jsonSchema) {
      content["application/json"] = { schema: jsonSchema };
    }
    if (Object.keys(content).length > 0) {
      request.body = { content };
    }
  }

  const responses: Record<
    string,
    {
      description: string;
      content?:
        | Record<
          string,
          { schema: z.ZodType | JsonSchema } | { itemSchema: JsonSchema }
        >
        | undefined;
      headers?: z.ZodObject | undefined;
    }
  > = {};
  // The headers an answer declares, as OpenAPI lists them: the object
  // they are once parsed, inside any wrapper or pipe.
  const headersOf = (schema: z.ZodType | undefined) => {
    const object = unwrapSchema(schema, "output");
    return object instanceof z.ZodObject ? { headers: object } : {};
  };

  const events = (def as { readonly events?: SseEventDef }).events;
  if (events) {
    // An event stream: 200, and the events it carries.
    const event = eventSchema(events, `${method} ${path}`);
    responses["200"] = {
      description: "A stream of events",
      content: {
        "text/event-stream": openapi === "3.2.0"
          ? { itemSchema: event }
          : { schema: { type: "array", items: event } },
      },
    };
  } else if (def.response || def.contentType) {
    const content: Record<string, { schema: z.ZodType | JsonSchema }> = {};
    if (def.response) {
      const responseSchema = describedSchema(
        registry,
        def.response,
        "output",
        def.responseName,
        `${base}Response`,
      );
      content["application/json"] = { schema: responseSchema };
    }
    if (def.contentType && method !== "HEAD") {
      const clean = def.contentType.trim();
      if (clean && !(clean in content)) {
        content[clean] = clean.startsWith("text/")
          ? { schema: { type: "string" } }
          : { schema: { type: "string", format: "binary" } };
      }
    }
    responses[String(def.status ?? 200)] = {
      description: "Success",
      ...(Object.keys(content).length > 0 && { content }),
      ...headersOf(def.responseHeaders),
    };
  } else if (def.status !== undefined || def.responseHeaders) {
    const status = def.status ?? 204;
    responses[String(status)] = {
      description: status === 204 ? "No Content" : "Success",
      ...headersOf(def.responseHeaders),
    };
  }

  if (def.responses) {
    for (const [status, value] of Object.entries(def.responses)) {
      const isObjectWithSchema = value &&
        typeof value === "object" &&
        "schema" in value &&
        value.schema instanceof z.ZodType;
      const schema = isObjectWithSchema
        ? (value as { schema: z.ZodType; name?: string | undefined }).schema
        : (value as z.ZodType);
      const name = isObjectWithSchema
        ? (value as { schema: z.ZodType; name?: string | undefined }).name
        : undefined;

      const finalSchema = describedSchema(
        registry,
        schema,
        "output",
        name,
        `${base}Response${status}`,
      );

      responses[status] = {
        description: status === "200" ? "Success" : `Response ${status}`,
        content: {
          "application/json": {
            schema: finalSchema,
          },
        },
        ...headersOf(
          isObjectWithSchema
            ? (value as { headers?: z.ZodType | undefined }).headers
            : undefined,
        ),
      };
    }
  }

  // Without a response schema, a handler that returns nothing is answered
  // with 204 and no body, unless `responses` describes a success itself.
  const success = Object.keys(responses).some((status) => /^2/.test(status));
  if (!success) {
    responses["204"] = { description: "No Content" };
  }

  // What the handlers answer when a request fails validation, for every
  // operation that validates something and does not declare its own 400.
  const validates = def.query || def.params || def.headers ||
    (def.body && method !== "GET" && method !== "HEAD");
  if (validates && !responses["400"]) {
    responses["400"] = {
      description: "The request failed validation",
      content: {
        "application/json": { schema: invalidRequestSchema(registry) },
      },
    };
  }

  // Build the path registration object
  // deno-lint-ignore no-explicit-any
  const pathDef: any = {
    method: method.toLowerCase() as Lowercase<HttpMethod>,
    path,
    operationId,
    summary: def.summary,
    description: def.description,
    tags: def.tags,
    request: Object.keys(request).length > 0 ? request : undefined,
    responses,
  };

  // Add pagination extension if present
  if (def.__pagination) {
    pathDef["x-pagination"] = def.__pagination;
  }

  // Add endpoint policy name extension if present
  if (def.policy?.name) {
    pathDef["x-policy"] = def.policy.name;
  }

  registry.registerPath(pathDef);
}

/** An OpenAPI 3.1 document. */
export type OpenApiDocument31 = ReturnType<
  OpenApiGeneratorV31["generateDocument"]
>;
/** An OpenAPI 3.2 document. */
export type OpenApiDocument32 = ReturnType<
  OpenApiGeneratorV32["generateDocument"]
>;

/** A JSON Schema, as zod-to-openapi copies one into the spec. */
type JsonSchema = Record<string, unknown>;

/**
 * A schema as it goes into the spec. zod-to-openapi describes one that
 * refers to itself by recursing until the stack is exhausted, so such a
 * schema is described by Zod's own JSON Schema instead, which breaks each
 * cycle with a reference: its definitions become components, named by
 * their `.meta({ id })` or after `fallback`, and the references point to
 * them. The schema itself is a component when a cycle goes through it, or
 * when it has a `name`. Any other schema is left to zod-to-openapi.
 */
function describedSchema(
  registry: OpenAPIRegistry,
  schema: z.ZodType,
  io: "input" | "output",
  name: string | undefined,
  fallback: string,
): z.ZodType | JsonSchema {
  const { $schema: _, $defs = {}, ...root } = z.toJSONSchema(schema, {
    io,
    target: "draft-2020-12",
    cycles: "ref",
    reused: "inline",
    // What JSON Schema cannot state becomes `{}` instead of an error.
    unrepresentable: "any",
  }) as JsonSchema & { $defs?: Record<string, JsonSchema> };
  if (!hasCycle(root, $defs)) {
    return name ? registry.register(name, schema) : schema;
  }
  // Zod names a definition without an id `__schema0`, `__schema1`, ...
  const rootName = name ?? fallback;
  const names = new Map(
    Object.keys($defs).map((key) => [
      key,
      key.startsWith("__schema")
        ? `${fallback}${key.slice("__schema".length)}`
        : key,
    ]),
  );
  const component = (key: string) =>
    `#/components/schemas/${key === "#" ? rootName : names.get(key)!}`;
  const rewrite = (json: unknown): unknown => {
    if (Array.isArray(json)) return json.map(rewrite);
    if (typeof json !== "object" || json === null) return json;
    return Object.fromEntries(
      Object.entries(json).map(([key, value]) => [
        key,
        key === "$ref" && typeof value === "string"
          ? component(definitionOf(value))
          : rewrite(value),
      ]),
    );
  };
  // The same id on both sides of a schema can be two JSON Schemas (a
  // default, an object's unknown keys): the input side is then named
  // `<id>Input`, so that neither replaces the other.
  const registered = registeredComponents(registry);
  for (const key of names.keys()) {
    const taken = registered.get(names.get(key)!);
    if (taken !== undefined && taken !== JSON.stringify(rewrite($defs[key]))) {
      names.set(
        key,
        `${names.get(key)!}${io === "input" ? "Input" : "Output"}`,
      );
    }
  }
  const register = (componentName: string, json: JsonSchema) => {
    registered.set(componentName, JSON.stringify(json));
    registry.registerComponent("schemas", componentName, json);
  };
  for (const [key, definition] of Object.entries($defs)) {
    register(names.get(key)!, rewrite(definition) as JsonSchema);
  }
  const described = rewrite(root) as JsonSchema;
  if (name === undefined && !refersTo(root, $defs, "#")) return described;
  register(rootName, described);
  return { $ref: component("#") };
}

const componentsOf = new WeakMap<OpenAPIRegistry, Map<string, string>>();

/** The components `describedSchema()` registered, as JSON text by name. */
function registeredComponents(registry: OpenAPIRegistry): Map<string, string> {
  let registered = componentsOf.get(registry);
  if (!registered) {
    registered = new Map();
    componentsOf.set(registry, registered);
  }
  return registered;
}

/** The definition a local `$ref` names: `#` (the root) or a `$defs` key. */
function definitionOf(ref: string): string {
  return ref === "#" ? "#" : decodeURIComponent(ref.slice("#/$defs/".length));
}

/** The local references a JSON Schema makes, by definition. */
function referencesOf(json: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(json)) {
    for (const item of json) referencesOf(item, found);
  } else if (typeof json === "object" && json !== null) {
    for (const [key, value] of Object.entries(json)) {
      if (
        key === "$ref" && typeof value === "string" && value.startsWith("#")
      ) {
        found.add(definitionOf(value));
      } else {
        referencesOf(value, found);
      }
    }
  }
  return found;
}

/** Whether `target` is reached from the root by references. */
function refersTo(
  root: JsonSchema,
  defs: Record<string, JsonSchema>,
  target: string,
): boolean {
  const seen = new Set<string>();
  const pending = [...referencesOf(root)];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (next === target) return true;
    if (seen.has(next) || next === "#") continue;
    seen.add(next);
    pending.push(...referencesOf(defs[next]));
  }
  return false;
}

/** Whether the references of a JSON Schema and its definitions form a cycle. */
function hasCycle(root: JsonSchema, defs: Record<string, JsonSchema>): boolean {
  return refersTo(root, defs, "#") ||
    Object.keys(defs).some((key) =>
      [...referencesOf(defs[key])].some((ref) =>
        ref === key || (ref !== "#" && refersTo(defs[ref]!, defs, key))
      )
    );
}

/** `trees create` or `POST /api/trees` as `TreesCreate`, `PostApiTrees`. */
function pascalCase(text: string): string {
  return text.split(/[^A-Za-z0-9]+/).filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1)).join("");
}

/**
 * The schema of one event of a stream with these events, as OpenAPI 3.2
 * describes an event of `text/event-stream` (4.14.4): an object with the
 * fields of the event. `event` is the event's name, and `data` is a string
 * that holds JSON, which `contentMediaType` and `contentSchema` describe,
 * since the handlers write the data as JSON. `id` and `retry` may be
 * there. Several events are one of their schemas.
 */
function eventSchema(events: SseEventDef, operation: string): JsonSchema {
  const variants = Object.entries(events).map(([name, schema]) => ({
    type: "object",
    required: ["event", "data"],
    properties: {
      event: { const: name },
      data: {
        type: "string",
        contentMediaType: "application/json",
        contentSchema: dataSchema(schema, `${operation} ${name}`),
      },
      id: { type: "string" },
      retry: { type: "integer", minimum: 0 },
    },
  }));
  return variants.length === 1 ? variants[0]! : { oneOf: variants };
}

/**
 * The JSON Schema of the data of an event, as it is sent. A schema that
 * refers to a part of itself (`#` for a schema that refers to itself,
 * `#/$defs/...` for its definitions) gets an `$id` named after the
 * operation and the event: the reference then resolves in it, not in the
 * spec around it (JSON Schema 2020-12, 8.2.1).
 */
function dataSchema(schema: z.ZodType, event: string): JsonSchema {
  const { $schema: _, ...json } = z.toJSONSchema(schema, {
    io: "output",
    target: "draft-2020-12",
    // What JSON Schema cannot state becomes `{}` instead of an error.
    unrepresentable: "any",
  }) as JsonSchema;
  return refersToItself(json)
    ? {
      $id: `urn:typed-endpoints:event-data:${
        event.split(" ").map(encodeURIComponent).join(":")
      }`,
      ...json,
    }
    : json;
}

/** Whether a JSON Schema has a `$ref` within itself (one that starts with `#`). */
function refersToItself(json: unknown): boolean {
  if (Array.isArray(json)) return json.some(refersToItself);
  if (typeof json !== "object" || json === null) return false;
  return Object.entries(json).some(([key, value]) =>
    key === "$ref"
      ? typeof value === "string" && value.startsWith("#")
      : refersToItself(value)
  );
}

/**
 * The query schema as a client may send it. A list field (an array or a
 * set) is read from every occurrence of its key, and none is the empty
 * list (`ApiMethodDef.query`), so it may be left out even when the
 * schema requires it. The other fields are as declared.
 */
function queryAsSent(schema: z.ZodType): z.ZodType {
  const object = unwrapSchema(schema, "input");
  if (!(object instanceof z.ZodObject)) return schema;
  const isRequiredList = (field: z.ZodType) => {
    const type = zodType(unwrapSchema(field, "input"));
    return (type === "array" || type === "set") &&
      !isOptionalField(field, "input");
  };
  const fields = Object.entries(object.shape as Record<string, z.ZodType>);
  if (!fields.some(([, field]) => isRequiredList(field))) return schema;
  return z.object(Object.fromEntries(
    fields.map((
      [name, field],
    ) => [name, isRequiredList(field) ? field.optional() : field]),
  ));
}
