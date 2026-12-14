/**
 * Endpoint policies and unforgeable capability witnesses.
 *
 * Separates authorization into three stages aligned with request parsing:
 * 1. `authenticate(context)` runs before reading or validating the body,
 *    refusing unauthenticated callers or wrong static roles without exposing
 *    a schema-validation oracle.
 * 2. Request `params`, `query`, `headers`, and `body` are parsed once with Zod.
 * 3. Optional `authorize(capability, validated, context)` (composed via
 *    `scopePolicy()` or declared inline on `endpoint()`) runs after Zod
 *    parsing against typed, defaulted inputs and returns a narrowed capability
 *    witness passed directly to the handler.
 *
 * Capabilities minted via `createCapabilityMint()` carry both a compile-time
 * phantom symbol brand (`Capability<TTag, TValue>`) and a runtime `WeakSet`
 * provenance check (`mint.is(value)` / `mint.verify(value)`), so domain sinks
 * can demand unforgeable proof of authority across HTTP, WebSocket, MCP, and
 * background queue entrypoints.
 *
 * @module
 */

/** Runtime marker on `PolicyRefusal` across module copies. */
const POLICY_REFUSAL: unique symbol = Symbol.for(
  "typed-endpoints.policy_refusal",
) as never;

/** Internal symbol holding composed post-Zod authorizers while keeping `TCapability` covariant. */
export const POLICY_AUTHORIZE: unique symbol = Symbol.for(
  "typed-endpoints.policy_authorize",
) as never;

/** Compile-time phantom symbol preventing object-literal capability forgery. */
declare const CAPABILITY_BRAND: unique symbol;

/**
 * An unforgeable capability witness of tag `TTag` carrying `TValue`.
 *
 * Constructible only through the `CapabilityMint<TTag, TValue>` that owns
 * `TTag`. Passing a plain string or object literal where a `Capability` is
 * expected is a compile error; passing an `as unknown as` cast fails
 * `mint.verify()` at runtime.
 */
export type Capability<TTag extends string, TValue = Record<never, never>> =
  & Readonly<TValue>
  & {
    readonly kind: TTag;
    readonly [CAPABILITY_BRAND]: TTag;
  };

/** Mints and verifies capabilities of one tag `TTag`. */
export interface CapabilityMint<
  TTag extends string,
  TValue extends Record<string, unknown> = Record<never, never>,
> {
  /** Tag of capabilities minted here. */
  readonly tag: TTag;
  /** Mint a genuine capability instance registered in this mint's `WeakSet`. */
  mint(
    ...args: keyof TValue extends never ? [value?: TValue] : [value: TValue]
  ): Capability<TTag, TValue>;
  /** True only for capability objects genuinely minted by this mint instance. */
  is(value: unknown): value is Capability<TTag, TValue>;
  /**
   * Verifies at runtime that `value` was genuinely minted by this mint
   * instance, returning it typed as `Capability<TTag, TValue>` or throwing a
   * `TypeError` (without triggering TypeScript's TS2775 assertion-target
   * annotation restriction).
   */
  verify(value: unknown): Capability<TTag, TValue>;
}

/**
 * Create an isolated mint for capabilities of tag `tag`.
 *
 * Keep the mint private to the trust boundary that establishes `tag` (for
 * example an authentication module) and export only `type OwnerCap = ...` plus
 * `verifyOwnerCap` if runtime checks are desired at sinks.
 */
export function createCapabilityMint<
  const TTag extends string,
  TValue extends Record<string, unknown> = Record<never, never>,
>(tag: TTag): CapabilityMint<TTag, TValue> {
  const issued = new WeakSet<object>();

  const is = (value: unknown): value is Capability<TTag, TValue> =>
    typeof value === "object" && value !== null && issued.has(value);

  return {
    tag,
    mint(...args) {
      const payload = (args[0] ?? {}) as TValue;
      const cap = Object.freeze({
        ...payload,
        kind: tag,
      }) as unknown as Capability<TTag, TValue>;
      issued.add(cap as unknown as object);
      return cap;
    },
    is,
    verify(value: unknown): Capability<TTag, TValue> {
      if (!is(value)) {
        throw new TypeError(
          `Forged or invalid "${tag}" capability witness`,
        );
      }
      return value;
    },
  };
}

/**
 * A refusal returned by `authenticate` or `authorize` to short-circuit the
 * request with an explicit HTTP status, JSON body, and optional headers.
 */
export class PolicyRefusal<
  out TStatus extends number = number,
  out TBody = unknown,
> {
  readonly [POLICY_REFUSAL] = true;

  constructor(
    /** HTTP status code (typically `401` or `403`). */
    readonly status: TStatus,
    /** JSON-serializable error body. */
    readonly body: TBody,
    /** Optional response headers. */
    readonly headers?: Readonly<Record<string, string>> | undefined,
  ) {}
}

/** Any `PolicyRefusal`, regardless of status or body shape. */
export type AnyPolicyRefusal = PolicyRefusal<number, unknown>;

/** Short-circuit a policy check with `status` and JSON `body`. */
export function refusePolicy<
  const TStatus extends number,
  const TBody = { readonly error: string },
>(
  status: TStatus,
  body: TBody,
  headers?: Readonly<Record<string, string>>,
): PolicyRefusal<TStatus, TBody> {
  return new PolicyRefusal(status, body, headers);
}

/** Whether `value` is a `PolicyRefusal`. */
export function isPolicyRefusal(value: unknown): value is AnyPolicyRefusal {
  return typeof value === "object" && value !== null && POLICY_REFUSAL in value;
}

/** Convert a `PolicyRefusal` into a standard JSON `Response`. */
export function policyRefusalResponse(refusal: AnyPolicyRefusal): Response {
  return new Response(JSON.stringify(refusal.body), {
    status: refusal.status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      ...refusal.headers,
    },
  });
}

/** Internal post-Zod authorizer step stored on a scoped `EndpointPolicy`. */
export type PostZodAuthorizer<TContext, TValidated> = (
  capability: unknown,
  validated: TValidated,
  context: TContext,
) => unknown | Promise<unknown>;

/**
 * Pre-body authentication and optional post-validation authorization policy
 * attached to an endpoint.
 *
 * Strictly contravariant in `TContext` and `TValidated`, and covariant in
 * `TCapability`.
 */
export interface EndpointPolicy<
  in TContext,
  out TCapability,
  in TValidated = unknown,
> {
  /** Human-readable name for OpenAPI security / audit introspection. */
  readonly name: string;
  /**
   * Stage 1 (pre-body): resolves the caller's base capability or refuses
   * (`401`/`403`) before the request body is read or schema-validated.
   */
  readonly authenticate: (
    context: TContext,
  ) =>
    | TCapability
    | AnyPolicyRefusal
    | Promise<TCapability | AnyPolicyRefusal>;
  /** Internal chain of post-Zod scope authorizers attached via `scopePolicy()`. */
  readonly [POLICY_AUTHORIZE]?:
    | readonly PostZodAuthorizer<TContext, TValidated>[]
    | undefined;
}

/** Helper to define a named `EndpointPolicy` with full type inference. */
export function definePolicy<
  TContext,
  TCapability,
>(
  policy: {
    readonly name: string;
    readonly authenticate: (
      context: TContext,
    ) =>
      | TCapability
      | AnyPolicyRefusal
      | Promise<TCapability | AnyPolicyRefusal>;
  },
): EndpointPolicy<TContext, TCapability, unknown> {
  return policy;
}

/**
 * Refine an existing `EndpointPolicy` with a post-Zod `authorize` check over
 * validated inputs, narrowing or minting a new capability type `TNext`.
 */
export function scopePolicy<
  TContext,
  TBaseCap,
  TValidated,
  TResult,
>(
  base: EndpointPolicy<TContext, TBaseCap, TValidated>,
  authorize: (
    capability: TBaseCap,
    validated: TValidated,
    context: TContext,
  ) => TResult,
  name?: string,
): EndpointPolicy<
  TContext,
  Exclude<Awaited<TResult>, AnyPolicyRefusal>,
  TValidated
> {
  const existing = base[POLICY_AUTHORIZE] ?? [];
  const nextStep: PostZodAuthorizer<TContext, TValidated> = (
    cap,
    validated,
    ctx,
  ) => authorize(cap as TBaseCap, validated, ctx);
  return {
    name: name ?? base.name,
    authenticate: base.authenticate as unknown as (
      context: TContext,
    ) =>
      | Exclude<Awaited<TResult>, AnyPolicyRefusal>
      | AnyPolicyRefusal
      | Promise<
        Exclude<Awaited<TResult>, AnyPolicyRefusal> | AnyPolicyRefusal
      >,
    [POLICY_AUTHORIZE]: [...existing, nextStep],
  };
}

/**
 * Evaluate an `EndpointPolicy` across a non-HTTP transport (such as an MCP
 * tool, CLI command, or WebSocket handler) against already-validated inputs.
 *
 * Runs Stage 1 (`authenticate(context)`) and, if not refused, every composed
 * Stage 3 (`scopePolicy`) authorizer in order.
 */
export async function evaluatePolicy<TContext, TCapability, TValidated>(
  policy: EndpointPolicy<TContext, TCapability, TValidated>,
  context: TContext,
  validated: TValidated,
): Promise<TCapability | AnyPolicyRefusal> {
  let current: unknown = await policy.authenticate(context);
  if (isPolicyRefusal(current)) return current;
  const authorizers = policy[POLICY_AUTHORIZE];
  if (authorizers) {
    for (const step of authorizers) {
      current = await step(current, validated, context);
      if (isPolicyRefusal(current)) return current;
    }
  }
  return current as TCapability;
}

/**
 * The capability type an endpoint's `handler` receives as its third argument:
 * - When `authorize` is provided on the endpoint, its non-refusal return type.
 * - Else when `policy` is provided, the policy's `TCapability`.
 * - Else `undefined`.
 */
export type ResolvedCapability<TPolicy, TAuthorized = undefined> =
  [TAuthorized] extends [undefined]
    ? TPolicy extends EndpointPolicy<never, infer TCap, never> ? TCap
    : undefined
    : Exclude<Awaited<TAuthorized>, AnyPolicyRefusal>;
