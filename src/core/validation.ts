import type { z } from "zod";
import type { ApiMethodDef, ResponsesDef, ValidatedRequest } from "./types.ts";
import { isJsonMediaType } from "./media_type.ts";
import {
  isOptionalField,
  unwrapSchema,
  zodDef,
  zodType,
} from "./zod_internals.ts";

/** Format Zod validation errors into a readable string */
function formatZodErrors(error: z.ZodError): string {
  return error.issues
    // An issue at the root has no path to prefix.
    .map((e) =>
      e.path.length > 0 ? `${e.path.join(".")}: ${e.message}` : e.message
    )
    .join(", ");
}

/** A request that passed validation. */
export interface ValidationResult<TBody, TQuery, TParams, THeaders = unknown> {
  /** Discriminant: validation passed. */
  readonly success: true;
  /** The parsed body, query, path parameters and headers. */
  readonly data: ValidatedRequest<TBody, TQuery, TParams, THeaders>;
}

/** One thing a request got wrong, as the schema reports it. */
export interface ValidationIssue {
  /** Where in the body, query or path parameters; empty for the root. */
  readonly path: readonly (string | number)[];
  /** What is wrong there. */
  readonly message: string;
  /** Zod's issue code, e.g. `invalid_type`, `too_small`. */
  readonly code: string;
}

/** A request that failed validation. */
export interface ValidationError {
  /** Discriminant: validation failed. */
  readonly success: false;
  /** Message that lists each failing field. */
  readonly error: string;
  /**
   * The part that failed. `"json"`: the body is not valid JSON.
   * `"content-type"`: the body is not JSON and its content type says so.
   */
  readonly type:
    | "body"
    | "query"
    | "params"
    | "headers"
    | "json"
    | "content-type";
  /** Each failing field. Empty for `"json"` and `"content-type"`. */
  readonly issues: readonly ValidationIssue[];
}

/** Result of `validateRequest()`. */
export type ValidationOutcome<TBody, TQuery, TParams, THeaders = unknown> =
  | ValidationResult<TBody, TQuery, TParams, THeaders>
  | ValidationError;

/** The parts of a request that validation reads. Not tied to a framework. */
export interface RawRequest {
  /** Reads and parses the JSON body. */
  readonly json: () => Promise<unknown>;
  /**
   * Reads the body as text. When given, it is used instead of `json`, and
   * a request without a body is validated as `undefined`, which a schema
   * that allows no body accepts.
   */
  readonly text?: (() => Promise<string>) | undefined;
  /** Value of the `Content-Type` header, if the request has one. */
  readonly contentType?: string | null | undefined;
  /** Full request URL. The query string is read from it. */
  readonly url: string;
  /** Path parameters, as the router extracted them. */
  readonly params?: Record<string, string> | undefined;
  /** The request headers. Read when the method declares `headers`. */
  readonly headers?: Headers | undefined;
}

function issuesOf(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.filter((part) => typeof part !== "symbol") as (
      | string
      | number
    )[],
    message: issue.message,
    code: issue.code ?? "custom",
  }));
}

/**
 * The refusal of a body whose `Content-Type` does not say it is JSON, or
 * `undefined` for a JSON media type (`application/json`, a `+json`
 * subtype). A body without a `Content-Type` is taken to be
 * `application/octet-stream` (RFC 9110, 8.3), not guessed at: what looks
 * like JSON under another type is refused too, so that a page on another
 * origin cannot send a body these handlers read under one of the types
 * that need no CORS preflight (`text/plain`, a form).
 */
function unsupportedMediaType(
  contentType: string | null | undefined,
): ValidationError | undefined {
  if (contentType && isJsonMediaType(contentType)) return undefined;
  return {
    success: false,
    error: contentType
      ? `Unsupported content type "${contentType}": the body has to be JSON`
      : "No content type: the body has to be JSON",
    type: "content-type",
    issues: [],
  };
}

/**
 * Parse URLSearchParams preserving array values for duplicate keys.
 * Single values remain strings, duplicate keys become arrays.
 */
export function parseSearchParams(
  searchParams: URLSearchParams,
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const key of new Set(searchParams.keys())) {
    const values = searchParams.getAll(key);
    const [only] = values;
    result[key] = values.length === 1 && only !== undefined ? only : values;
  }
  return result;
}

// A query string cannot say whether `?tag=a` is a string or a one-element
// list, and cannot express an empty list at all. The schema knows which one
// is meant, so the raw query is shaped by it before validation.

/**
 * Shape raw query values by the query schema: a field declared as a list
 * receives a list for zero, one or several occurrences of its key.
 *
 * Scalar fields are left as parsed, so a scalar key that occurs several
 * times still fails validation with a message naming the field.
 */
export function shapeQueryBySchema(
  raw: Record<string, string | string[]>,
  schema: unknown,
): Record<string, string | string[]> {
  const root = zodDef(unwrapSchema(schema, "input"));
  if (root.type !== "object") return raw;

  const result = { ...raw };
  for (
    const [key, field] of Object.entries(root.shape as Record<string, unknown>)
  ) {
    const type = zodType(unwrapSchema(field, "input"));
    if (type !== "array" && type !== "set") continue;

    const value = raw[key];
    if (typeof value === "string") {
      result[key] = [value];
    } else if (value === undefined && !isOptionalField(field, "input")) {
      result[key] = [];
    }
  }
  return result;
}

/**
 * Validates a request against an API method definition.
 * Framework-agnostic - works with any request that provides json(), url, and params.
 */
export async function validateRequest<
  TBodySchema extends z.ZodType | undefined,
  TQuerySchema extends z.ZodType | undefined,
  TParamsSchema extends z.ZodType | undefined,
  THeadersSchema extends z.ZodType | undefined = undefined,
>(
  req: RawRequest,
  def: ApiMethodDef<
    TBodySchema,
    TQuerySchema,
    TParamsSchema,
    z.ZodType | undefined,
    ResponsesDef | undefined,
    z.ZodType | undefined,
    THeadersSchema
  >,
  method: string,
): Promise<
  ValidationOutcome<
    TBodySchema extends z.ZodType ? z.infer<TBodySchema> : unknown,
    TQuerySchema extends z.ZodType ? z.infer<TQuerySchema> : unknown,
    TParamsSchema extends z.ZodType ? z.infer<TParamsSchema> : unknown,
    THeadersSchema extends z.ZodType ? z.infer<THeadersSchema> : unknown
  >
> {
  // Validate body, for every method that can carry one. GET and HEAD
  // requests cannot: a body schema there is not read.
  let body: unknown = undefined;
  if (def.body && method !== "GET" && method !== "HEAD") {
    let rawBody: unknown;
    const invalidJson: ValidationError = {
      success: false,
      error: "Invalid JSON body",
      type: "json",
      issues: [],
    };
    if (req.text) {
      // An empty body is no body, whatever its content type says.
      const text = await req.text();
      if (text.trim() !== "") {
        const refused = unsupportedMediaType(req.contentType);
        if (refused) return refused;
        try {
          rawBody = JSON.parse(text);
        } catch {
          return invalidJson;
        }
      }
    } else {
      // Without the text, a content type that is given has to be JSON.
      if (req.contentType !== undefined) {
        const refused = unsupportedMediaType(req.contentType);
        if (refused) return refused;
      }
      try {
        rawBody = await req.json();
      } catch {
        return invalidJson;
      }
    }

    let result: z.ZodSafeParseResult<unknown>;
    try {
      result = def.body.safeParse(rawBody);
    } catch (error) {
      // JSON nested deeper than the checker can recurse: a body this
      // server cannot read, as a parser with a nesting limit would refuse
      // it (RFC 8259, 9), and as the generated servers answer it.
      if (!isStackOverflow(error)) throw error;
      return {
        success: false,
        error: "Invalid JSON body",
        type: "json",
        issues: [],
      };
    }
    if (!result.success) {
      return {
        success: false,
        error: `Validation error: ${formatZodErrors(result.error)}`,
        type: "body",
        issues: issuesOf(result.error),
      };
    }
    body = result.data;
  }

  // Validate query
  let query: unknown = undefined;
  if (def.query) {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return {
        success: false,
        error: "Invalid request URL",
        type: "query",
        issues: [],
      };
    }
    const rawQuery = shapeQueryBySchema(
      parseSearchParams(url.searchParams),
      def.query,
    );
    const result = def.query.safeParse(rawQuery);
    if (!result.success) {
      return {
        success: false,
        error: `Query validation error: ${formatZodErrors(result.error)}`,
        type: "query",
        issues: issuesOf(result.error),
      };
    }
    query = result.data;
  }

  // Validate params
  let params: unknown = req.params;
  if (def.params) {
    const result = def.params.safeParse(req.params);
    if (!result.success) {
      return {
        success: false,
        error: `Params validation error: ${formatZodErrors(result.error)}`,
        type: "params",
        issues: issuesOf(result.error),
      };
    }
    params = result.data;
  }

  // Validate headers: by lower-case name, as `Headers` gives them.
  let headers: unknown = undefined;
  if (def.headers) {
    const raw = Object.fromEntries(req.headers ?? new Headers());
    const result = def.headers.safeParse(raw);
    if (!result.success) {
      return {
        success: false,
        error: `Header validation error: ${formatZodErrors(result.error)}`,
        type: "headers",
        issues: issuesOf(result.error),
      };
    }
    headers = result.data;
  }

  return {
    success: true,
    data: { body, query, params, headers } as ValidatedRequest<
      TBodySchema extends z.ZodType ? z.infer<TBodySchema> : unknown,
      TQuerySchema extends z.ZodType ? z.infer<TQuerySchema> : unknown,
      TParamsSchema extends z.ZodType ? z.infer<TParamsSchema> : unknown,
      THeadersSchema extends z.ZodType ? z.infer<THeadersSchema> : unknown
    >,
  };
}

/**
 * Whether a thrown value is the engine running out of stack: a RangeError
 * that V8 and JavaScriptCore both word "Maximum call stack size exceeded".
 * Another RangeError (one a refinement throws) is not.
 */
function isStackOverflow(error: unknown): boolean {
  return error instanceof RangeError &&
    /maximum call stack size exceeded/i.test(error.message);
}
