/**
 * Language-neutral contract generation for `defineDuplexProtocol()` WebSocket protocols.
 *
 * Emits protocol negotiation/close-code metadata, Zod v4 JSON Schemas (`draft-2020-12` +
 * `x-checks`), normalized `TypeGraph` structural AST definitions (`ObjectDefinition`,
 * `TypeNode`, explicit nullability & wire-required flags), and verified positive + negative
 * golden wire frames for cross-language verifiers (Go, Rust, Python).
 *
 * @module
 */

import { writeFile } from "node:fs/promises";
import { type JsonSchema, jsonSchemaOf } from "../tsgen/extract.ts";
import type {
  AnyDuplexOperationDef,
  DuplexCloseCodeMap,
  DuplexFieldVersionRule,
  DuplexFrameCatalog,
  DuplexFrameDef,
  DuplexInvalidGoldenExample,
  DuplexProtocolDef,
} from "../protocol/duplex.ts";
import { type UnportableChecks, unportableChecks } from "./checks.ts";
import {
  type Definition,
  type ObjectDefinition,
  pascalCase,
  TypeGraph,
  type TypeNode,
  withoutNull,
} from "./types.ts";

/** Normalized wire-level field descriptor for cross-language struct tag verification. */
export interface DuplexContractFieldSummary {
  readonly name: string;
  /** True when the JSON property must be present on the wire (even before defaults). */
  readonly requiredOnWire: boolean;
  /** True when omitting the property on the wire fills a default value on parse. */
  readonly hasDefault: boolean;
  /** True ONLY when JSON `null` is a legal wire value (never true for `.optional()` alone). */
  readonly nullable: boolean;
  /** Non-null inner `TypeNode` from `definitions`. */
  readonly type: TypeNode;
  readonly sinceVersion?: number | undefined;
  readonly onOlderPeer?: "omit" | "omit_if_default" | "reject" | undefined;
}

/** One discriminated message frame in a `DuplexContract`. */
export interface DuplexFrameContract {
  readonly type: string;
  readonly direction: "clientToServer" | "serverToClient";
  readonly definitionName: string;
  readonly closed: boolean;
  readonly sinceVersion: number;
  readonly onOlderPeer?: "reject" | undefined;
  readonly fieldRules?:
    | Readonly<Record<string, DuplexFieldVersionRule>>
    | undefined;
  readonly description?: string | undefined;
  readonly fields: readonly DuplexContractFieldSummary[];
  readonly rootType: TypeNode;
  readonly jsonSchema: JsonSchema;
  readonly goldenValid: readonly Readonly<Record<string, unknown>>[];
  readonly goldenInvalid: readonly {
    readonly name: string;
    readonly reason: string;
    readonly frame: Readonly<Record<string, unknown>>;
  }[];
}

/** Declarative summary of one multiplexed operation's wire message roles. */
export type DuplexOperationContract =
  | {
    readonly kind: "ephemeral_rpc";
    readonly requestType: string;
    readonly responseType: string;
    readonly errorType?: string | undefined;
    readonly progressType?: string | undefined;
    readonly cancelType?: string | undefined;
  }
  | {
    readonly kind: "resumable_rpc";
    readonly requestType: string;
    readonly responseType: string;
    readonly errorType?: string | undefined;
    readonly cancelType?: string | undefined;
  }
  | {
    readonly kind: "resumable_stream";
    readonly requestType: string;
    readonly eventType: string;
    readonly completeType: string;
    readonly errorType?: string | undefined;
    readonly ackType: string;
    readonly cancelType?: string | undefined;
    readonly replaySyncType?: string | undefined;
    readonly childRpc?:
      | {
        readonly requestType: string;
        readonly responseType: string;
      }
      | undefined;
  }
  | {
    readonly kind: "durable_outbox";
    readonly dispatchType: string;
    readonly resultType: string;
    readonly ackType: string;
  };

/** Language-neutral contract for a `DuplexProtocolDef`. */
export interface DuplexContract {
  readonly version: 1;
  readonly kind: "duplex_websocket";
  readonly protocol: {
    readonly name: string;
    readonly discriminator: string;
    readonly minVersion: number;
    readonly maxVersion: number;
    readonly maxFrameBytes: number;
    readonly helloType: string;
    readonly welcomeType: string;
    readonly pingType?: string | undefined;
    readonly pongType?: string | undefined;
    readonly closeCodes: DuplexCloseCodeMap;
  };
  readonly definitions: readonly Definition[];
  readonly clientToServer: Readonly<Record<string, DuplexFrameContract>>;
  readonly serverToClient: Readonly<Record<string, DuplexFrameContract>>;
  readonly operations: Readonly<Record<string, DuplexOperationContract>>;
}

export interface GenerateDuplexContractOptions {
  /** Optional path to write deterministic formatted JSON output. */
  readonly output?: string | undefined;
  /** How to treat unportable checks (e.g. `.refine()`): `"refuse"` (default) or `"ignore"`. */
  readonly unportableChecks?: UnportableChecks | undefined;
}

function synthesizeValidValue(
  node: TypeNode,
  graph: TypeGraph,
  mode: "minimal" | "maximal",
  seenRefs: ReadonlySet<string> = new Set(),
): unknown {
  switch (node.kind) {
    case "null":
      return null;
    case "boolean":
      return true;
    case "literal":
      return node.values[0];
    case "integer":
    case "number": {
      if (node.exclusiveMinimum !== undefined) {
        return node.kind === "integer"
          ? Math.floor(node.exclusiveMinimum) + 1
          : node.exclusiveMinimum + 1;
      }
      if (node.minimum !== undefined) {
        return Math.max(
          node.minimum,
          node.minimum <= 1 && (node.maximum === undefined || node.maximum >= 1)
            ? 1
            : node.minimum,
        );
      }
      if (node.maximum !== undefined && node.maximum < 1) {
        return node.maximum;
      }
      return 1;
    }
    case "string": {
      const minLen = node.minLength ?? 0;
      if (node.pattern === "^[0-9a-f]{64}$") {
        return "a".repeat(64);
      }
      if (node.pattern === "^[0-9a-f]{40}$") {
        return "a".repeat(40);
      }
      if (node.format === "date-time") {
        return "2026-01-01T00:00:00.000Z";
      }
      if (node.format === "uri" || node.format === "url") {
        return "https://example.invalid/artifact.tar.gz";
      }
      if (node.format === "uuid") {
        return "00000000-0000-4000-8000-000000000000";
      }
      const base = minLen <= 0
        ? (mode === "minimal" ? "" : "sample")
        : "x".repeat(Math.max(minLen, 4));
      if (node.maxLength !== undefined && base.length > node.maxLength) {
        return base.slice(0, node.maxLength);
      }
      return base;
    }
    case "array": {
      const count = mode === "maximal"
        ? Math.max(1, node.minItems ?? 1)
        : (node.minItems ?? 0);
      if (node.maxItems !== undefined && count > node.maxItems) {
        return [];
      }
      const out: unknown[] = [];
      for (let i = 0; i < count; i++) {
        out.push(synthesizeValidValue(node.items, graph, mode, seenRefs));
      }
      return out;
    }
    case "tuple":
      return node.items.map((item) =>
        synthesizeValidValue(item, graph, mode, seenRefs)
      );
    case "map": {
      if (mode === "minimal") return {};
      return {
        sampleKey: synthesizeValidValue(
          node.values,
          graph,
          "minimal",
          seenRefs,
        ),
      };
    }
    case "union": {
      const nonNull = node.variants.find((v) => v.kind !== "null") ??
        node.variants[0]!;
      return synthesizeValidValue(nonNull, graph, mode, seenRefs);
    }
    case "ref": {
      if (seenRefs.has(node.name)) return {};
      const nextSeen = new Set(seenRefs);
      nextSeen.add(node.name);
      const def = graph.definition(node.name);
      if (!def) return {};
      if (def.kind === "alias") {
        return synthesizeValidValue(
          { kind: "ref", name: def.target },
          graph,
          mode,
          nextSeen,
        );
      }
      if (def.kind === "named") {
        return synthesizeValidValue(def.type, graph, mode, nextSeen);
      }
      return synthesizeObjectValue(def, graph, mode, nextSeen);
    }
    case "any":
      return "sample";
  }
}

function synthesizeObjectValue(
  obj: ObjectDefinition,
  graph: TypeGraph,
  mode: "minimal" | "maximal",
  seenRefs: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const field of obj.fields) {
    if (mode === "minimal" && !field.required) continue;
    record[field.name] = synthesizeValidValue(
      field.type,
      graph,
      mode,
      seenRefs,
    );
  }
  return record;
}

function buildWrongTypeValue(inner: TypeNode): unknown {
  switch (inner.kind) {
    case "string":
    case "literal":
      return { __wrongType: 123 };
    case "integer":
    case "number":
      return "not_a_number";
    case "boolean":
      return "not_a_boolean";
    case "array":
    case "tuple":
      return "not_an_array";
    case "map":
    case "ref":
      return "not_an_object";
    case "union":
      return { __unmatchedUnionObject: [1, 2, 3] };
    case "null":
      return "not_null";
    case "any":
      return undefined;
  }
}

function omitField(
  source: Readonly<Record<string, unknown>>,
  keyToOmit: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (k !== keyToOmit) out[k] = v;
  }
  return out;
}

function describeOperation(op: AnyDuplexOperationDef): DuplexOperationContract {
  switch (op.kind) {
    case "ephemeral_rpc":
      return {
        kind: "ephemeral_rpc",
        requestType: op.requestType,
        responseType: op.responseType,
        ...(op.errorType ? { errorType: op.errorType } : {}),
        ...(op.progressType ? { progressType: op.progressType } : {}),
        ...(op.cancelType ? { cancelType: op.cancelType } : {}),
      };
    case "resumable_rpc":
      return {
        kind: "resumable_rpc",
        requestType: op.requestType,
        responseType: op.responseType,
        ...(op.errorType ? { errorType: op.errorType } : {}),
        ...(op.cancelType ? { cancelType: op.cancelType } : {}),
      };
    case "resumable_stream":
      return {
        kind: "resumable_stream",
        requestType: op.requestType,
        eventType: op.eventType,
        completeType: op.completeType,
        ...(op.errorType ? { errorType: op.errorType } : {}),
        ackType: op.ackType,
        ...(op.cancelType ? { cancelType: op.cancelType } : {}),
        ...(op.replaySyncType ? { replaySyncType: op.replaySyncType } : {}),
        ...(op.childRpc
          ? {
            childRpc: {
              requestType: op.childRpc.requestType,
              responseType: op.childRpc.responseType,
            },
          }
          : {}),
      };
    case "durable_outbox":
      return {
        kind: "durable_outbox",
        dispatchType: op.dispatchType,
        resultType: op.resultType,
        ackType: op.ackType,
      };
  }
}

function buildCatalogContracts(
  catalog: DuplexFrameCatalog,
  direction: "clientToServer" | "serverToClient",
  protocolName: string,
  discriminator: string,
  defaultMinVersion: number,
  graph: TypeGraph,
  unportableMode: UnportableChecks,
): Record<string, DuplexFrameContract> {
  const out: Record<string, DuplexFrameContract> = {};
  const prefix = direction === "clientToServer" ? "Client" : "Server";

  for (const frameKey of Object.keys(catalog).sort()) {
    const def: DuplexFrameDef = catalog[frameKey]!;
    const inputSchema = jsonSchemaOf(def.schema, "input");
    const outputSchema = jsonSchemaOf(def.schema, "output");

    if (unportableMode !== "ignore") {
      const found = unportableChecks(
        inputSchema,
        `${protocolName}.${direction}.${frameKey}`,
      );
      if (found.length > 0) {
        const listed = found.map((each) =>
          `  ${each.where}${
            each.pointer === "" ? "" : ` at ${each.pointer}`
          }: ${each.what}, ${each.reason}`
        );
        throw new Error(
          `Duplex contract has unportable checks:\n${
            listed.join("\n")
          }\nPass \`unportableChecks: "ignore"\` or replace them with portable Zod constraints.`,
        );
      }
    }

    const hint = `${prefix}${pascalCase(frameKey)}Frame`;
    const rootType = graph.define(hint, inputSchema, false);
    if (rootType.kind !== "ref") {
      throw new Error(
        `Duplex frame "${direction}.${frameKey}" must have an object schema (got ${rootType.kind})`,
      );
    }
    const rootObj = graph.object(rootType.name);
    if (!rootObj) {
      throw new Error(
        `Failed to resolve ObjectDefinition for duplex frame "${direction}.${frameKey}"`,
      );
    }

    const outputRequired = new Set(
      Array.isArray(outputSchema.required)
        ? (outputSchema.required as string[])
        : [],
    );

    const fields: DuplexContractFieldSummary[] = rootObj.fields.map((f) => {
      const stripped = withoutNull(f.type);
      const nullable = graph.nullable(f.type);
      const rule = def.fields?.[f.name];
      const hasDefault = f.default !== undefined ||
        (!f.required && outputRequired.has(f.name));
      return {
        name: f.name,
        requiredOnWire: f.required,
        hasDefault,
        nullable,
        type: stripped.type,
        ...(rule
          ? { sinceVersion: rule.sinceVersion, onOlderPeer: rule.onOlderPeer }
          : {}),
      };
    });

    // Build and verify `goldenValid` frames against live Zod `safeParse`.
    const goldenValid: Record<string, unknown>[] = [];
    const seenValidJson = new Set<string>();
    const pushValid = (candidate: unknown, label: string) => {
      const parsed = def.schema.safeParse(candidate);
      if (!parsed.success) {
        throw new Error(
          `Golden valid frame "${label}" for ${direction}.${frameKey} failed Zod validation: ${
            JSON.stringify(parsed.error.issues)
          }`,
        );
      }
      if (
        typeof candidate !== "object" || candidate === null ||
        Array.isArray(candidate)
      ) {
        throw new Error(`Golden valid frame "${label}" must be a JSON object`);
      }
      const key = JSON.stringify(candidate);
      if (!seenValidJson.has(key)) {
        seenValidJson.add(key);
        goldenValid.push(candidate as Record<string, unknown>);
      }
    };

    for (const [idx, custom] of (def.goldenValid ?? []).entries()) {
      pushValid(custom, `goldenValid[${idx}]`);
    }
    if (def.goldenValid === undefined || def.goldenValid.length === 0) {
      pushValid(
        synthesizeObjectValue(rootObj, graph, "minimal"),
        "auto_minimal",
      );
      pushValid(
        synthesizeObjectValue(rootObj, graph, "maximal"),
        "auto_maximal",
      );
    }

    const baseValid = goldenValid[0]!;
    const fullValid = goldenValid[goldenValid.length - 1]!;

    // Build and verify `goldenInvalid` frames against live Zod `safeParse`.
    const goldenInvalid: Array<{
      readonly name: string;
      readonly reason: string;
      readonly frame: Readonly<Record<string, unknown>>;
    }> = [];
    const seenInvalidNames = new Set<string>();

    const pushInvalid = (
      entry: DuplexInvalidGoldenExample,
      requireFail: boolean,
    ) => {
      if (seenInvalidNames.has(entry.name)) return;
      if (
        typeof entry.frame !== "object" ||
        entry.frame === null ||
        Array.isArray(entry.frame)
      ) {
        return;
      }
      const parsed = def.schema.safeParse(entry.frame);
      if (parsed.success) {
        if (requireFail) {
          throw new Error(
            `Golden invalid frame "${entry.name}" for ${direction}.${frameKey} unexpectedly passed Zod validation`,
          );
        }
        return;
      }
      seenInvalidNames.add(entry.name);
      goldenInvalid.push({
        name: entry.name,
        reason: entry.reason ?? entry.name,
        frame: entry.frame as Readonly<Record<string, unknown>>,
      });
    };

    for (const custom of def.goldenInvalid ?? []) {
      pushInvalid(custom, true);
    }

    if (rootObj.closed) {
      pushInvalid(
        {
          name: "unknown_extra_field",
          reason: "unexpected property on closed frame object",
          frame: {
            ...baseValid,
            __unexpectedExtraWireField: "forbidden",
          },
        },
        true,
      );
    }

    for (const field of fields) {
      if (field.name === discriminator) continue;

      if (field.requiredOnWire) {
        pushInvalid(
          {
            name: `missing_${field.name}`,
            reason: `missing required field "${field.name}"`,
            frame: omitField(baseValid, field.name),
          },
          true,
        );
      }

      if (!field.nullable) {
        pushInvalid(
          {
            name: `null_${field.name}`,
            reason: `JSON null for non-nullable field "${field.name}"`,
            frame: { ...baseValid, [field.name]: null },
          },
          true,
        );
      }

      const wrongVal = buildWrongTypeValue(field.type);
      if (wrongVal !== undefined) {
        pushInvalid(
          {
            name: `wrong_type_${field.name}`,
            reason: `wrong JSON type for field "${field.name}"`,
            frame: { ...baseValid, [field.name]: wrongVal },
          },
          false,
        );
      }

      if (field.type.kind === "string" && (field.type.minLength ?? 0) >= 1) {
        pushInvalid(
          {
            name: `empty_${field.name}`,
            reason:
              `empty string violates minLength ${field.type.minLength} on "${field.name}"`,
            frame: { ...fullValid, [field.name]: "" },
          },
          true,
        );
      }

      if (
        (field.type.kind === "integer" || field.type.kind === "number") &&
        (field.type.exclusiveMinimum !== undefined ||
          field.type.minimum !== undefined)
      ) {
        const badNum = field.type.exclusiveMinimum !== undefined
          ? field.type.exclusiveMinimum
          : field.type.minimum! - 1;
        pushInvalid(
          {
            name: `below_min_${field.name}`,
            reason: `value ${badNum} violates lower bound on "${field.name}"`,
            frame: { ...fullValid, [field.name]: badNum },
          },
          true,
        );
      }

      if (field.type.kind === "integer") {
        pushInvalid(
          {
            name: `non_integer_${field.name}`,
            reason:
              `fractional number violates integer constraint on "${field.name}"`,
            frame: { ...fullValid, [field.name]: 1.5 },
          },
          true,
        );
      }

      if (field.type.kind === "literal") {
        pushInvalid(
          {
            name: `invalid_enum_${field.name}`,
            reason:
              `value outside declared enum/literal set for "${field.name}"`,
            frame: { ...fullValid, [field.name]: "__invalid_enum_value__" },
          },
          true,
        );
      }
    }

    out[frameKey] = {
      type: frameKey,
      direction,
      definitionName: rootObj.name,
      closed: rootObj.closed,
      sinceVersion: def.sinceVersion ?? defaultMinVersion,
      ...(def.onOlderPeer ? { onOlderPeer: def.onOlderPeer } : {}),
      ...(def.fields ? { fieldRules: def.fields } : {}),
      ...(def.description ? { description: def.description } : {}),
      fields,
      rootType,
      jsonSchema: inputSchema,
      goldenValid,
      goldenInvalid,
    };
  }

  return out;
}

/**
 * Generates a deterministic, self-verified `DuplexContract` from a `DuplexProtocolDef`,
 * validating all positive and negative golden wire frames against the protocol's Zod schemas.
 */
export async function generateDuplexContract<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
>(
  protocol: DuplexProtocolDef<TC2S, TS2C, THelloKey, TWelcomeKey, TOps>,
  options: GenerateDuplexContractOptions = {},
): Promise<DuplexContract> {
  const unportableMode = options.unportableChecks ?? "refuse";
  const graph = new TypeGraph({ mergeSides: false });

  const clientToServer = buildCatalogContracts(
    protocol.clientToServer,
    "clientToServer",
    protocol.name,
    protocol.discriminator,
    protocol.minVersion,
    graph,
    unportableMode,
  );
  const serverToClient = buildCatalogContracts(
    protocol.serverToClient,
    "serverToClient",
    protocol.name,
    protocol.discriminator,
    protocol.minVersion,
    graph,
    unportableMode,
  );

  const operations: Record<string, DuplexOperationContract> = {};
  for (const opName of Object.keys(protocol.operations).sort()) {
    operations[opName] = describeOperation(protocol.operations[opName]!);
  }

  const contract: DuplexContract = {
    version: 1,
    kind: "duplex_websocket",
    protocol: {
      name: protocol.name,
      discriminator: protocol.discriminator,
      minVersion: protocol.minVersion,
      maxVersion: protocol.maxVersion,
      maxFrameBytes: protocol.maxFrameBytes,
      helloType: protocol.handshake.helloType,
      welcomeType: protocol.handshake.welcomeType,
      ...(protocol.heartbeat
        ? {
          pingType: protocol.heartbeat.pingType,
          pongType: protocol.heartbeat.pongType,
        }
        : {}),
      closeCodes: protocol.closeCodes,
    },
    definitions: graph.definitions,
    clientToServer,
    serverToClient,
    operations,
  };

  if (options.output) {
    await writeFile(options.output, JSON.stringify(contract, null, 2) + "\n");
  }
  return contract;
}
