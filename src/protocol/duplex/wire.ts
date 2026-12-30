/**
 * Explicit untrusted-data boundary for duplex WebSocket frames: allocation-free
 * UTF-8 byte counting, protocol version negotiation, pre-JSON.parse bounded
 * inbound frame parsing + Zod validation, and rolling-upgrade outbound gating.
 *
 * Pure wire framing without socket listeners or timers.
 *
 * @module
 */

import type { ZodIssue } from "zod";
import { sameJson } from "../../core/types.ts";
import {
  NO_ZOD_DEFAULT,
  zodFieldWireDefault,
} from "../../core/zod_internals.ts";
import {
  DuplexFrameError,
  type DuplexFrameFailureReason,
  DuplexVersionError,
} from "./errors.ts";
import {
  type DefaultMatchStatus,
  evaluate_inbound_version_gate,
  evaluate_outbound_version_gate,
  type InboundFieldCheck,
  negotiate_version,
  type OlderPeerPolicy,
  type OutboundFieldCheck,
  type OutboundFieldPresence,
  type WireFieldStatus,
} from "./kernel_generated.ts";
import {
  DEFAULT_MAX_DUPLEX_FRAME_BYTES,
  type DuplexFrameCatalog,
  type InferCatalogInputUnion,
  type InferCatalogUnion,
} from "./types.ts";

/**
 * Computes the exact UTF-8 byte length of `str` without allocating a `Uint8Array`
 * or importing `node:buffer` (treating unpaired UTF-16 surrogates as 3-byte `U+FFFD`).
 */
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < len ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Fast pre-`JSON.parse` guard returning `true` when `str` exceeds `maxBytes` in UTF-8.
 * Short-circuits in O(1) when `str.length > maxBytes` or `str.length * 3 <= maxBytes`,
 * and stops scanning immediately once the cumulative byte count crosses `maxBytes`.
 */
export function exceedsUtf8Bytes(str: string, maxBytes: number): boolean {
  const len = str.length;
  if (len > maxBytes) return true;
  if (len * 3 <= maxBytes) return false;
  let bytes = 0;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < len ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return true;
  }
  return false;
}

/**
 * Negotiates the highest mutually supported protocol version between two `[min..max]`
 * windows, returning `null` when the windows do not intersect.
 */
export function negotiateDuplexVersion(opts: {
  readonly localMin: number;
  readonly localMax: number;
  readonly peerMax: number;
  readonly peerMin?: number | undefined;
}): number | null {
  const peerMin = opts.peerMin ?? opts.peerMax;
  if (
    !Number.isSafeInteger(opts.localMin) ||
    !Number.isSafeInteger(opts.localMax) ||
    !Number.isSafeInteger(opts.peerMax) ||
    !Number.isSafeInteger(peerMin)
  ) {
    return null;
  }
  return negotiate_version({
    local_min: opts.localMin,
    local_max: opts.localMax,
    peer_min: opts.peerMin ?? null,
    peer_max: opts.peerMax,
  });
}

export type InboundParseResult<TFrame> =
  | { readonly ok: true; readonly type: string; readonly frame: TFrame }
  | {
    readonly ok: false;
    readonly reason: DuplexFrameFailureReason;
    readonly message: string;
    readonly issues?: readonly ZodIssue[] | undefined;
  };

/**
 * Parses and validates an inbound WebSocket payload against `catalog`, enforcing
 * `exceedsUtf8Bytes(raw, maxFrameBytes)` *before* `JSON.parse`, O(1) discriminator
 * dispatch, Zod schema validation, and negotiated `sinceVersion` constraints.
 */
export function parseDuplexInboundFrame<TCatalog extends DuplexFrameCatalog>(
  catalog: TCatalog,
  raw: unknown,
  opts: {
    readonly discriminator?: string | undefined;
    readonly maxFrameBytes?: number | undefined;
    readonly negotiatedVersion?: number | null | undefined;
  } = {},
): InboundParseResult<InferCatalogUnion<TCatalog>> {
  if (typeof raw !== "string") {
    return {
      ok: false,
      reason: "not_string",
      message: "Expected text WebSocket frame",
    };
  }
  const maxBytes = opts.maxFrameBytes ?? DEFAULT_MAX_DUPLEX_FRAME_BYTES;
  if (exceedsUtf8Bytes(raw, maxBytes)) {
    return {
      ok: false,
      reason: "oversized",
      message: `Frame exceeds maximum size of ${maxBytes} UTF-8 bytes`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      reason: "invalid_json",
      message: "Malformed JSON control frame",
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "schema_invalid",
      message: "Control frame must be a JSON object",
    };
  }
  const discKey = opts.discriminator ?? "type";
  const frameType = (parsed as Record<string, unknown>)[discKey];
  if (typeof frameType !== "string" || !Object.hasOwn(catalog, frameType)) {
    return {
      ok: false,
      reason: "unknown_type",
      message: `Unknown frame ${discKey}: ${String(frameType)}`,
    };
  }
  const def = catalog[frameType]!;
  const negotiated = opts.negotiatedVersion ?? null;
  if (negotiated !== null) {
    const obj = parsed as Record<string, unknown>;
    const fieldChecks: InboundFieldCheck[] = def.fields
      ? Object.entries(def.fields).map(([fieldName, rule]) => ({
        name: fieldName,
        since_version: rule.sinceVersion,
        present: Object.hasOwn(obj, fieldName) && obj[fieldName] !== undefined,
      }))
      : [];
    const gate = evaluate_inbound_version_gate({
      negotiated_version: negotiated,
      frame_since_version: def.sinceVersion ?? null,
      fields: fieldChecks,
    });
    if (gate.decision === "RejectFrameVersion") {
      return {
        ok: false,
        reason: "version_violation",
        message:
          `Frame "${frameType}" requires v${gate.required_version}, negotiated v${negotiated}`,
      };
    }
    if (gate.decision === "RejectFieldVersion") {
      return {
        ok: false,
        reason: "version_violation",
        message:
          `Field "${frameType}.${gate.rejected_field}" requires v${gate.required_version}, negotiated v${negotiated}`,
      };
    }
  }
  const res = def.schema.safeParse(parsed);
  if (!res.success) {
    return {
      ok: false,
      reason: "schema_invalid",
      message: `Invalid "${frameType}" frame payload`,
      issues: res.error.issues,
    };
  }
  return {
    ok: true,
    type: frameType,
    frame: res.data as InferCatalogUnion<TCatalog>,
  };
}

export type OutboundPrepareResult =
  | { readonly ok: true; readonly serialized: string }
  | { readonly ok: false; readonly oversized?: true; readonly error: Error };

/**
 * Applies `sinceVersion` message/field rules (throwing/returning `DuplexVersionError` on
 * `"reject"`, `"omit_if_default"` non-default values, or `"omit"` on wire-required fields;
 * otherwise stripping downgraded optional/default fields for older peers), serializes to JSON,
 * and enforces `maxFrameBytes`.
 */
export function prepareDuplexOutboundFrame<TCatalog extends DuplexFrameCatalog>(
  catalog: TCatalog,
  frame: InferCatalogInputUnion<TCatalog>,
  opts: {
    readonly discriminator?: string | undefined;
    readonly maxFrameBytes?: number | undefined;
    readonly negotiatedVersion?: number | null | undefined;
    readonly validateOutbound?: boolean | undefined;
  } = {},
): OutboundPrepareResult {
  if (typeof frame !== "object" || frame === null) {
    return {
      ok: false,
      error: new DuplexFrameError(
        "schema_invalid",
        "Outbound frame must be an object",
      ),
    };
  }
  const discKey = opts.discriminator ?? "type";
  const record = frame as Record<string, unknown>;
  const frameType = record[discKey];
  if (typeof frameType !== "string" || !Object.hasOwn(catalog, frameType)) {
    return {
      ok: false,
      error: new DuplexFrameError(
        "unknown_type",
        `Unknown outbound frame ${discKey}: ${String(frameType)}`,
      ),
    };
  }
  const def = catalog[frameType]!;
  const negotiated = opts.negotiatedVersion ?? null;
  let payload: Record<string, unknown> = record;

  // Validate against local schema BEFORE stripping older-peer downgraded fields so
  // Zod `.default(...)` fillers never re-inject stripped v2 fields onto the wire!
  if (opts.validateOutbound) {
    const res = def.schema.safeParse(payload);
    if (!res.success) {
      return {
        ok: false,
        error: new DuplexFrameError(
          "schema_invalid",
          `Invalid outbound "${frameType}" frame`,
          res.error.issues,
        ),
      };
    }
    payload = res.data as Record<string, unknown>;
  }

  if (negotiated !== null) {
    const fieldChecks: OutboundFieldCheck[] = [];
    const frameVersionOk = def.sinceVersion === undefined ||
      negotiated >= def.sinceVersion;
    if (frameVersionOk && def.fields) {
      let rejectedEarlier = false;
      for (const [fieldName, rule] of Object.entries(def.fields)) {
        const present = Object.hasOwn(payload, fieldName) &&
          payload[fieldName] !== undefined;
        const callerProvided = present &&
          Object.hasOwn(record, fieldName) &&
          record[fieldName] !== undefined;
        const presence: OutboundFieldPresence = !present
          ? "Absent"
          : callerProvided
          ? "CallerProvided"
          : "MaterializedDefault";
        const policy: OlderPeerPolicy = rule.onOlderPeer === "reject"
          ? "Reject"
          : rule.onOlderPeer === "omit_if_default"
          ? "OmitIfDefault"
          : "Omit";
        let wireStatus: WireFieldStatus = "WireOptional";
        let defaultMatch: DefaultMatchStatus = "NoDefault";
        if (
          !rejectedEarlier &&
          negotiated < rule.sinceVersion &&
          presence === "CallerProvided"
        ) {
          if (policy === "Reject") {
            rejectedEarlier = true;
          } else {
            const fieldInfo = zodFieldWireDefault(def.schema, fieldName);
            wireStatus = !fieldInfo.found
              ? "NotInSchema"
              : fieldInfo.optionalOnWire
              ? "WireOptional"
              : "WireRequired";
            if (policy === "Omit" && wireStatus === "WireRequired") {
              rejectedEarlier = true;
            } else if (policy === "OmitIfDefault") {
              const expectedDefault =
                "defaultValue" in rule && rule.defaultValue !== undefined
                  ? rule.defaultValue
                  : fieldInfo.defaultValue;
              defaultMatch = expectedDefault === NO_ZOD_DEFAULT
                ? "NoDefault"
                : sameJson(payload[fieldName], expectedDefault)
                ? "MatchesDefault"
                : "DiffersFromDefault";
              if (defaultMatch !== "MatchesDefault") {
                rejectedEarlier = true;
              }
            }
          }
        }
        fieldChecks.push({
          name: fieldName,
          since_version: rule.sinceVersion,
          on_older_peer: policy,
          presence,
          wire_status: wireStatus,
          default_match: defaultMatch,
        });
      }
    }
    const gate = evaluate_outbound_version_gate({
      negotiated_version: negotiated,
      frame_since_version: def.sinceVersion ?? null,
      fields: fieldChecks,
    });
    if (gate.decision === "RejectFrameVersion") {
      return {
        ok: false,
        error: new DuplexVersionError(
          frameType,
          gate.required_version ?? def.sinceVersion ?? negotiated,
          negotiated,
        ),
      };
    }
    if (gate.decision === "RejectFieldVersion") {
      return {
        ok: false,
        error: new DuplexVersionError(
          `${frameType}.${gate.rejected_field}`,
          gate.required_version ?? negotiated,
          negotiated,
        ),
      };
    }
    if (gate.strip_fields.length > 0) {
      const cloned: Record<string, unknown> = { ...payload };
      for (const fieldName of gate.strip_fields) {
        delete cloned[fieldName];
      }
      payload = cloned;
    }
  }

  const serialized = JSON.stringify(payload);
  const maxBytes = opts.maxFrameBytes ?? DEFAULT_MAX_DUPLEX_FRAME_BYTES;
  if (exceedsUtf8Bytes(serialized, maxBytes)) {
    return {
      ok: false,
      oversized: true,
      error: new DuplexFrameError(
        "oversized",
        `Outbound "${frameType}" frame exceeds ${maxBytes} UTF-8 bytes`,
      ),
    };
  }
  return { ok: true, serialized };
}
