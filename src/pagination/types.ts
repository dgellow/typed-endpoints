import type { z } from "zod";

/** Mutable shape type for config (z.ZodRawShape is readonly in Zod 4) */
export type MutableZodShape = { [k: string]: z.ZodType };

/**
 * Converts a dot-notation path string into a nested object type.
 * @example
 * PathToObject<"items", number[]> // { items: number[] }
 * PathToObject<"links.next", string> // { links: { next: string } }
 * PathToObject<"meta.pagination.cursor", string> // { meta: { pagination: { cursor: string } } }
 */
export type PathToObject<Path extends string, T> = Path extends
  `${infer K}.${infer R}` ? { [Key in K]: PathToObject<R, T> }
  : { [Key in Path]: T };

/**
 * Deeply merges multiple PathToObject types into a single nested object.
 * @example
 * MergeDeep<{ a: { b: string } }, { a: { c: number } }> // { a: { b: string; c: number } }
 */
export type MergeDeep<T, U> = T extends object ? U extends object ? {
      [K in keyof T | keyof U]: K extends keyof T
        ? K extends keyof U ? MergeDeep<T[K], U[K]>
        : T[K]
        : K extends keyof U ? U[K]
        : never;
    }
  : U
  : U;

/**
 * Flattens a nested object path to its value type.
 * Inverse of PathToObject.
 * @example
 * PathValue<{ links: { next: string } }, "links.next"> // string
 */
export type PathValue<T, Path extends string> = Path extends
  `${infer K}.${infer R}` ? K extends keyof T ? PathValue<T[K], R>
  : never
  : Path extends keyof T ? T[Path]
  : never;

/**
 * Converts a dot-notation path to a nested Zod object shape.
 * Similar to PathToObject but for Zod schema types.
 * @example
 * PathToZodShape<"items", z.ZodArray<...>> // { items: z.ZodArray<...> }
 * PathToZodShape<"links.next", z.ZodString> // { links: z.ZodObject<{ next: z.ZodString }> }
 */
export type PathToZodShape<Path extends string, T extends z.ZodType> =
  Path extends `${infer K}.${infer R}`
    ? { [Key in K]: z.ZodObject<PathToZodShape<R, T>> }
    : { [Key in Path]: T };

/**
 * Deeply merges Zod shapes, combining nested ZodObjects.
 */
export type MergeZodShapes<T, U> = {
  [K in keyof T | keyof U]: K extends keyof T
    ? K extends keyof U
      ? T[K] extends z.ZodObject<infer TA>
        ? U[K] extends z.ZodObject<infer UA>
          ? z.ZodObject<MergeZodShapes<TA, UA>>
        : U[K]
      : U[K]
    : T[K]
    : K extends keyof U ? U[K]
    : never;
};

/** Pagination styles supported */
export type PaginationStyle =
  | "cursor"
  | "cursorId"
  | "offset"
  | "page"
  | "url";

/** Base pagination metadata attached to endpoints */
export interface PaginationMeta {
  /** Pagination style. */
  readonly style: PaginationStyle;
  /** Name of the response field that holds the items. */
  readonly items: string;
  /** Name of the query parameter that sets the page size. */
  readonly limitParam?: string | undefined;
}

/** Cursor-based pagination metadata */
export interface CursorPaginationMeta extends PaginationMeta {
  /** Pagination style. */
  readonly style: "cursor";
  /** Name of the response field that holds the next cursor. */
  readonly cursor: string;
  /** Name of the query parameter that takes the cursor. */
  readonly cursorParam: string;
}

/** Cursor ID pagination (last item ID becomes cursor) */
export interface CursorIdPaginationMeta extends PaginationMeta {
  /** Pagination style. */
  readonly style: "cursorId";
  /** Name of the query parameter that takes the id of the last item seen. */
  readonly cursorIdParam: string;
  /** Name of the item field that holds its id. */
  readonly idField: string;
}

/** Offset-based pagination metadata */
export interface OffsetPaginationMeta extends PaginationMeta {
  /** Pagination style. */
  readonly style: "offset";
  /** Name of the response field that holds the total item count. */
  readonly total: string;
  /** Name of the query parameter that takes the offset. */
  readonly offsetParam: string;
}

/** Page number pagination metadata */
export interface PagePaginationMeta extends PaginationMeta {
  /** Pagination style. */
  readonly style: "page";
  /** Name of the response field that holds the total item count. */
  readonly total?: string | undefined;
  /** Name of the response field that holds the page count. */
  readonly totalPages?: string | undefined;
  /** Name of the query parameter that takes the page number. */
  readonly pageParam: string;
  /** Name of the query parameter that sets the page size. */
  readonly perPageParam?: string | undefined;
}

/** URL-based pagination (like GitHub API) */
export interface UrlPaginationMeta extends PaginationMeta {
  /** Pagination style. */
  readonly style: "url";
  /**
   * Path of the response field that holds the next page URL. Dot-notation
   * for a nested field.
   */
  readonly nextUrl: string;
  /**
   * Path of the response field that holds the previous page URL.
   * Dot-notation for a nested field.
   */
  readonly prevUrl?: string | undefined;
}

/** Union of all pagination metadata types */
export type AnyPaginationMeta =
  | CursorPaginationMeta
  | CursorIdPaginationMeta
  | OffsetPaginationMeta
  | PagePaginationMeta
  | UrlPaginationMeta;

/** Field names for cursor pagination */
export interface CursorPaginationNames {
  /** Response field containing items array (default: "items") */
  readonly items?: string | undefined;
  /** Response field containing next cursor (default: "cursor") */
  readonly cursor?: string | undefined;
  /** Query param for cursor (default: "cursor") */
  readonly cursorParam?: string | undefined;
  /** Query param for limit (default: "limit") */
  readonly limitParam?: string | undefined;
}

/** Field names for cursor ID pagination */
export interface CursorIdPaginationNames {
  /** Response field containing items array (default: "items") */
  readonly items?: string | undefined;
  /** Query param for cursor ID (default: "after") */
  readonly cursorIdParam?: string | undefined;
  /** Field on item used as cursor ID (default: "id") */
  readonly idField?: string | undefined;
  /** Query param for limit (default: "limit") */
  readonly limitParam?: string | undefined;
}

/** Field names for offset pagination */
export interface OffsetPaginationNames {
  /** Response field containing items array (default: "items") */
  readonly items?: string | undefined;
  /** Response field containing total count (default: "total") */
  readonly total?: string | undefined;
  /** Query param for offset (default: "offset") */
  readonly offsetParam?: string | undefined;
  /** Query param for limit (default: "limit") */
  readonly limitParam?: string | undefined;
}

/** Field names for page pagination */
export interface PagePaginationNames {
  /** Response field containing items array (default: "items") */
  readonly items?: string | undefined;
  /** Response field containing total count */
  readonly total?: string | undefined;
  /** Response field containing total pages */
  readonly totalPages?: string | undefined;
  /** Query param for page number (default: "page") */
  readonly pageParam?: string | undefined;
  /** Query param for per page (default: "perPage") */
  readonly perPageParam?: string | undefined;
}

/** Field names for URL pagination */
export interface UrlPaginationNames {
  /** Response field containing items array (default: "items") */
  readonly items?: string | undefined;
  /** Response field containing next URL (default: "next") */
  readonly nextUrl?: string | undefined;
  /** Response field containing previous URL (default: "prev") */
  readonly prevUrl?: string | undefined;
}

/** Configuration for cursor pagination */
export interface CursorPaginationConfig<
  TItem extends z.ZodType,
  TExtraQuery extends MutableZodShape | undefined = undefined,
  TExtraResponse extends MutableZodShape | undefined = undefined,
> {
  /** Schema for each item in the paginated list */
  readonly item: TItem;
  /** Custom field names (all have sensible defaults) */
  readonly names?: CursorPaginationNames | undefined;
  /** Additional query parameters */
  readonly extraQuery?: TExtraQuery | undefined;
  /** Additional response fields */
  readonly extraResponse?: TExtraResponse | undefined;
  /** Default limit value (default: 20) */
  readonly defaultLimit?: number | undefined;
  /** Maximum limit value (default: 100) */
  readonly maxLimit?: number | undefined;
}

/** Configuration for cursor ID pagination */
export interface CursorIdPaginationConfig<
  TItem extends z.ZodType,
  TExtraQuery extends MutableZodShape | undefined = undefined,
  TExtraResponse extends MutableZodShape | undefined = undefined,
> {
  /** Schema for each item in the paginated list */
  readonly item: TItem;
  /** Custom field names (all have sensible defaults) */
  readonly names?: CursorIdPaginationNames | undefined;
  /** Additional query parameters */
  readonly extraQuery?: TExtraQuery | undefined;
  /** Additional response fields */
  readonly extraResponse?: TExtraResponse | undefined;
  /** Default limit value (default: 20) */
  readonly defaultLimit?: number | undefined;
  /** Maximum limit value (default: 100) */
  readonly maxLimit?: number | undefined;
}

/** Configuration for offset pagination */
export interface OffsetPaginationConfig<
  TItem extends z.ZodType,
  TExtraQuery extends MutableZodShape | undefined = undefined,
  TExtraResponse extends MutableZodShape | undefined = undefined,
> {
  /** Schema for each item in the paginated list */
  readonly item: TItem;
  /** Custom field names (all have sensible defaults) */
  readonly names?: OffsetPaginationNames | undefined;
  /** Additional query parameters */
  readonly extraQuery?: TExtraQuery | undefined;
  /** Additional response fields */
  readonly extraResponse?: TExtraResponse | undefined;
  /** Default limit value (default: 20) */
  readonly defaultLimit?: number | undefined;
  /** Maximum limit value (default: 100) */
  readonly maxLimit?: number | undefined;
}

/** Configuration for page pagination */
export interface PagePaginationConfig<
  TItem extends z.ZodType,
  TExtraQuery extends MutableZodShape | undefined = undefined,
  TExtraResponse extends MutableZodShape | undefined = undefined,
> {
  /** Schema for each item in the paginated list */
  readonly item: TItem;
  /** Custom field names (all have sensible defaults) */
  readonly names?: PagePaginationNames | undefined;
  /** Additional query parameters */
  readonly extraQuery?: TExtraQuery | undefined;
  /** Additional response fields */
  readonly extraResponse?: TExtraResponse | undefined;
  /** Default per page value (default: 20) */
  readonly defaultPerPage?: number | undefined;
  /** Maximum per page value (default: 100) */
  readonly maxPerPage?: number | undefined;
}

/** Configuration for URL pagination */
export interface UrlPaginationConfig<
  TItem extends z.ZodType,
  TExtraResponse extends MutableZodShape | undefined = undefined,
> {
  /** Schema for each item in the paginated list */
  readonly item: TItem;
  /** Custom field names (all have sensible defaults) */
  readonly names?: UrlPaginationNames | undefined;
  /** Additional response fields */
  readonly extraResponse?: TExtraResponse | undefined;
}

/** Result of a pagination helper - spread into endpoint() */
export interface PaginatedEndpointDef<
  TQuery extends z.ZodType,
  TResponse extends z.ZodType,
  TMeta extends AnyPaginationMeta,
> {
  /** Query schema with the pagination parameters. */
  readonly query: TQuery;
  /** Response schema with the items and the pagination fields. */
  readonly response: TResponse;
  /**
   * Pagination metadata. Emitted as `x-pagination` in the OpenAPI spec and
   * as `pagination` in the generated client types.
   */
  readonly __pagination: TMeta;
}
