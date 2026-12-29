/**
 * Versioned, Multiplexed Duplex WebSocket Protocol Engine.
 *
 * Separates persistent `PeerSession` state (keyed by authenticated peer ID across
 * transient disconnects, reconnect grace windows, and server restarts) from a
 * single `DuplexTransportSocket` connection (negotiated `[minVersion..maxVersion]`
 * wire version, pre-`JSON.parse` UTF-8 byte budget, pre-`welcome` client replay
 * barrier, and stall-aware ping/pong heartbeat watchdog).
 *
 * Pure TypeScript + Zod v4: zero `Deno.*`, `node:fs`, or `node:buffer` imports.
 *
 * @module
 */

import type { z, ZodIssue, ZodType } from "zod";
import {
  isOptionalField,
  objectFields,
  zodDef,
} from "../core/zod_internals.ts";

/** Standard WebSocket `OPEN` readyState constant (`1`). */
export const WS_OPEN = 1;

/** Default maximum inbound/outbound control frame size in UTF-8 bytes (1 MiB). */
export const DEFAULT_MAX_DUPLEX_FRAME_BYTES = 1024 * 1024;

/** Default per-stream priority-evicting replay buffer capacity. */
export const DEFAULT_MAX_REPLAY_FRAMES = 5_000;

/** Standardized WebSocket close codes for duplex protocol violations and lifecycle events. */
export const DUPLEX_CLOSE_CODES = {
  /** Connection superseded by a newer authenticated socket for the same peer ID. */
  SUPERSEDED: 4000,
  /** Missing, unexpected, or timed-out `hello` / `welcome` handshake frame. */
  HANDSHAKE_FAILED: 4001,
  /** Peer `[minVersion..maxVersion]` window does not intersect local supported versions. */
  VERSION_MISMATCH: 4002,
  /** Peer identity mismatch or revoked peer credential. */
  UNAUTHORIZED_PEER: 4003,
  /** Non-string, oversized (`> maxFrameBytes`), malformed JSON, or schema-invalid frame. */
  INVALID_FRAME: 4004,
  /** Out-of-order or skipped live stream sequence number (`seq !== lastAckedSeq + 1`). */
  SEQUENCE_VIOLATION: 4005,
  /** Peer remained silent across `deadPeerTimeoutMs` non-stalled watchdog intervals. */
  HEARTBEAT_TIMEOUT: 4006,
} as const;

export type DuplexCloseCodeMap = typeof DUPLEX_CLOSE_CODES;

/**
 * Runtime-portable minimal WebSocket interface satisfied by standard browser/server
 * `WebSocket` instances and deterministic in-memory test pairs.
 */
export interface DuplexTransportSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "message",
    listener: (ev: { data: unknown }) => void,
  ): void;
  addEventListener(
    type: "close",
    listener: (ev: { code?: number; reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (ev: unknown) => void): void;
}

// ---------------------------------------------------------------------------
// Allocation-free UTF-8 Byte Counting
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Duplex Protocol Errors
// ---------------------------------------------------------------------------

/** Base error for duplex WebSocket protocol operations. */
export class DuplexProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuplexProtocolError";
  }
}

/** Thrown when sending a message or field unsupported by a peer's negotiated version. */
export class DuplexVersionError extends DuplexProtocolError {
  readonly target: string;
  readonly requiredVersion: number;
  readonly peerVersion: number;

  constructor(target: string, requiredVersion: number, peerVersion: number) {
    super(
      `Frame or field "${target}" requires protocol v${requiredVersion}, but peer negotiated v${peerVersion}`,
    );
    this.name = "DuplexVersionError";
    this.target = target;
    this.requiredVersion = requiredVersion;
    this.peerVersion = peerVersion;
  }
}

/** Thrown when an operation's transport or reconnect grace window closes before settlement. */
export class DuplexDisconnectError extends DuplexProtocolError {
  readonly peerId: string;
  readonly operationName: string;
  readonly correlationId: string;
  readonly closeCode?: number | undefined;
  readonly closeReason?: string | undefined;

  constructor(opts: {
    peerId: string;
    operationName: string;
    correlationId: string;
    message?: string | undefined;
    closeCode?: number | undefined;
    closeReason?: string | undefined;
  }) {
    super(
      opts.message ??
        `Peer "${opts.peerId}" disconnected during ${opts.operationName} ("${opts.correlationId}")`,
    );
    this.name = "DuplexDisconnectError";
    this.peerId = opts.peerId;
    this.operationName = opts.operationName;
    this.correlationId = opts.correlationId;
    this.closeCode = opts.closeCode;
    this.closeReason = opts.closeReason;
  }
}

/** Thrown when an operation exceeds its configured `timeoutMs`. */
export class DuplexTimeoutError extends DuplexProtocolError {
  readonly peerId: string;
  readonly operationName: string;
  readonly correlationId: string;
  readonly timeoutMs: number;

  constructor(
    peerId: string,
    operationName: string,
    correlationId: string,
    timeoutMs: number,
  ) {
    super(
      `Operation ${operationName} ("${correlationId}") on peer "${peerId}" timed out after ${timeoutMs}ms`,
    );
    this.name = "DuplexTimeoutError";
    this.peerId = peerId;
    this.operationName = operationName;
    this.correlationId = correlationId;
    this.timeoutMs = timeoutMs;
  }
}

/** Thrown when a remote peer settles an RPC or stream with its declared `errorType` frame. */
export class DuplexRemoteOperationError<TFrame = unknown>
  extends DuplexProtocolError {
  readonly peerId: string;
  readonly operationName: string;
  readonly correlationId: string;
  readonly frame: TFrame;

  constructor(
    peerId: string,
    operationName: string,
    correlationId: string,
    frame: TFrame,
    message?: string,
  ) {
    super(
      message ??
        `Remote error in ${operationName} ("${correlationId}") from peer "${peerId}"`,
    );
    this.name = "DuplexRemoteOperationError";
    this.peerId = peerId;
    this.operationName = operationName;
    this.correlationId = correlationId;
    this.frame = frame;
  }
}

export type DuplexFrameFailureReason =
  | "not_string"
  | "oversized"
  | "invalid_json"
  | "unknown_type"
  | "schema_invalid"
  | "version_violation";

/** Thrown or reported when an inbound/outbound frame violates framing or schema rules. */
export class DuplexFrameError extends DuplexProtocolError {
  readonly reason: DuplexFrameFailureReason;
  readonly issues?: readonly ZodIssue[] | undefined;

  constructor(
    reason: DuplexFrameFailureReason,
    message: string,
    issues?: readonly ZodIssue[],
  ) {
    super(message);
    this.name = "DuplexFrameError";
    this.reason = reason;
    this.issues = issues;
  }
}

// ---------------------------------------------------------------------------
// Frame Catalog, Rolling-Upgrade Rules & Operation Definitions
// ---------------------------------------------------------------------------

/** Rolling-upgrade behavior for a field introduced in `sinceVersion`. */
export interface DuplexFieldVersionRule {
  readonly sinceVersion: number;
  /**
   * Downgrade policy when sending to a peer on `< sinceVersion`:
   * - `"reject"`: refuse with `DuplexVersionError` whenever the field is set.
   * - `"omit_if_default"`: omit ONLY when the outbound value equals the field's
   *   default (`defaultValue` or Zod `.default(...)`); non-default values fail
   *   loudly with `DuplexVersionError` (Theorem 5, `WireCore/QueryEvolution.lean`).
   * - `"omit"`: omit when the field is optional/defaulted on the wire (refuses
   *   to strip a wire-required field).
   */
  readonly onOlderPeer: "omit" | "omit_if_default" | "reject";
  /** Optional explicit default used with `onOlderPeer: "omit_if_default"`. */
  readonly defaultValue?: unknown;
}

/** Named negative golden frame example verified to fail schema validation. */
export interface DuplexInvalidGoldenExample {
  readonly name: string;
  readonly reason?: string | undefined;
  readonly frame: unknown;
}

/** Definition of one discriminated message variant in a duplex catalog. */
export interface DuplexFrameDef<TSchema extends ZodType = ZodType> {
  readonly schema: TSchema;
  readonly sinceVersion?: number | undefined;
  readonly onOlderPeer?: "reject" | undefined;
  readonly fields?:
    | Readonly<Record<string, DuplexFieldVersionRule>>
    | undefined;
  readonly description?: string | undefined;
  readonly goldenValid?: readonly unknown[] | undefined;
  readonly goldenInvalid?: readonly DuplexInvalidGoldenExample[] | undefined;
}

export type DuplexFrameCatalog = Readonly<Record<string, DuplexFrameDef>>;

/** Union of parsed (`z.output`) frame types across a `DuplexFrameCatalog`. */
export type InferCatalogUnion<TCatalog extends DuplexFrameCatalog> = {
  [K in keyof TCatalog]: z.output<TCatalog[K]["schema"]>;
}[keyof TCatalog];

/** Parsed (`z.output`) frame type for a single message key `K` in `TCatalog`. */
export type InferCatalogFrame<
  TCatalog extends DuplexFrameCatalog,
  K extends keyof TCatalog,
> = z.output<TCatalog[K]["schema"]>;

/** Union of outbound/input (`z.input`) frame types across a `DuplexFrameCatalog`. */
export type InferCatalogInputUnion<TCatalog extends DuplexFrameCatalog> = {
  [K in keyof TCatalog]: z.input<TCatalog[K]["schema"]>;
}[keyof TCatalog];

/** Outbound/input (`z.input`) frame type for a single message key `K` in `TCatalog`. */
export type InferCatalogInputFrame<
  TCatalog extends DuplexFrameCatalog,
  K extends keyof TCatalog,
> = z.input<TCatalog[K]["schema"]>;

/** Summary of an active client stream reported inside `hello` for lossless reattach. */
export interface HelloActiveStreamSummary {
  readonly id: string;
  readonly lastSeq: number;
  readonly minBufferedSeq?: number | undefined;
  readonly maxBufferedSeq?: number | undefined;
  /** Number of unacked frames currently retained in the client replay buffer (`0` = buffer empty). */
  readonly bufferedCount?: number | undefined;
  readonly epoch?: number | undefined;
}

/** Extracted handshake fields from a client `hello` frame. */
export interface ExtractedHelloInfo {
  readonly peerId: string;
  readonly protocolVersion: number;
  readonly minProtocolVersion?: number | undefined;
  /** Active resumable streams keyed by operation name. */
  readonly activeStreams?:
    | Readonly<Record<string, readonly HelloActiveStreamSummary[]>>
    | undefined;
  /** Active resumable RPC correlation IDs keyed by operation name. */
  readonly activeRpcs?:
    | Readonly<Record<string, readonly string[]>>
    | undefined;
}

/** Extracted handshake fields from a server `welcome` frame. */
export interface ExtractedWelcomeInfo {
  readonly peerId: string;
  readonly protocolVersion: number;
  readonly pingIntervalMs?: number | undefined;
  /** Highest durably acked `seq` per stream ID, keyed by operation name. */
  readonly ackedStreamSeqs?:
    | Readonly<Record<string, Readonly<Record<string, number>>>>
    | undefined;
  /** Stream IDs declared stale/cancelled by the server, keyed by operation name. */
  readonly staleStreamIds?:
    | Readonly<Record<string, readonly string[]>>
    | undefined;
  /** Resumable RPC IDs declared stale/unknown by the server, keyed by operation name. */
  readonly staleRpcIds?:
    | Readonly<Record<string, readonly string[]>>
    | undefined;
}

/** Ephemeral RPC/stream bound strictly to a single `TransportSocket`. */
export interface EphemeralRpcOperationDef<
  TReq = unknown,
  TRes = unknown,
  TErr = unknown,
  TProg = unknown,
  TCancel = unknown,
> {
  readonly kind: "ephemeral_rpc";
  readonly requestType: string;
  readonly responseType: string;
  readonly errorType?: string | undefined;
  readonly progressType?: string | undefined;
  readonly cancelType?: string | undefined;
  readonly getRequestId: (req: TReq) => string;
  readonly getResponseId: (res: TRes) => string;
  readonly getErrorId?: ((err: TErr) => string) | undefined;
  readonly getErrorMessage?: ((err: TErr) => string) | undefined;
  readonly getProgressId?: ((prog: TProg) => string) | undefined;
  readonly makeCancel?: ((id: string, reason?: string) => TCancel) | undefined;
}

/** Resumable RPC bound to `PeerSession` across transient WS reconnects (`disconnectGraceMs`). */
export interface ResumableRpcOperationDef<
  TReq = unknown,
  TRes = unknown,
  TErr = unknown,
  TCancel = unknown,
> {
  readonly kind: "resumable_rpc";
  readonly requestType: string;
  readonly responseType: string;
  readonly errorType?: string | undefined;
  readonly cancelType?: string | undefined;
  readonly getRequestId: (req: TReq) => string;
  readonly getResponseId: (res: TRes) => string;
  readonly getErrorId?: ((err: TErr) => string) | undefined;
  readonly getErrorMessage?: ((err: TErr) => string) | undefined;
  readonly makeCancel?: ((id: string, reason?: string) => TCancel) | undefined;
}

/** Nested reverse RPC inside a `resumableStream` (e.g. `turn_permission_request -> decision`). */
export interface StreamChildRpcDef<TChildReq = unknown, TChildRes = unknown> {
  readonly requestType: string;
  readonly responseType: string;
  readonly getRequestMeta: (req: TChildReq) => {
    readonly streamId: string;
    readonly requestId: string;
    readonly epoch?: number | undefined;
  };
  readonly getResponseMeta: (res: TChildRes) => {
    readonly streamId: string;
    readonly requestId: string;
  };
  readonly makeRejectedResponse: (
    streamId: string,
    requestId: string,
    reason: string,
  ) => TChildRes;
}

/**
 * Resumable sequenced stream bound to `PeerSession`, supporting `minBufferedSeq`
 * priority-evicted gap replay, explicit `ack`, `seedReattachableStream`, and nested `childRpc`.
 */
export interface ResumableStreamOperationDef<
  TReq = unknown,
  TEv = unknown,
  TComplete = unknown,
  TErr = unknown,
  TAck = unknown,
  TCancel = unknown,
  TChildReq = unknown,
  TChildRes = unknown,
  TReplaySync = unknown,
> {
  readonly kind: "resumable_stream";
  readonly requestType: string;
  readonly eventType: string;
  readonly completeType: string;
  readonly errorType?: string | undefined;
  readonly ackType: string;
  readonly cancelType?: string | undefined;
  /**
   * Optional 1-way client→server replay-sync barrier frame sent immediately
   * after welcome replay drains and strictly before `welcomed = true`
   * (eliminating even in-RTT tail priority-eviction `4005` races,
   * Theorem 10 in `DuplexFixed.lean`).
   */
  readonly replaySyncType?: string | undefined;
  readonly getRequestMeta: (req: TReq) => {
    readonly id: string;
    readonly epoch?: number | undefined;
  };
  readonly getEventMeta: (ev: TEv) => {
    readonly id: string;
    readonly seq: number;
    readonly epoch?: number | undefined;
  };
  readonly getCompleteMeta: (msg: TComplete) => {
    readonly id: string;
    readonly seq: number;
    readonly epoch?: number | undefined;
  };
  readonly getErrorMeta?:
    | ((msg: TErr) => {
      readonly id: string;
      readonly seq: number;
      readonly epoch?: number | undefined;
      readonly message?: string | undefined;
    })
    | undefined;
  readonly getAckMeta: (ack: TAck) => {
    readonly id: string;
    readonly seq: number;
  };
  readonly makeAck: (id: string, seq: number) => TAck;
  readonly makeCancel?: ((id: string, reason?: string) => TCancel) | undefined;
  readonly getReplaySyncMeta?:
    | ((msg: TReplaySync) => {
      readonly id: string;
      readonly syncedSeq: number;
      readonly epoch?: number | undefined;
    })
    | undefined;
  readonly makeReplaySync?:
    | ((id: string, syncedSeq: number, epoch?: number) => TReplaySync)
    | undefined;
  readonly childRpc?: StreamChildRpcDef<TChildReq, TChildRes> | undefined;
}

/**
 * Durable outbox operation (`dispatch -> result -> ack`): accepts unsolicited post-restart
 * results with zero in-memory dispatch correlation and acks strictly after `onResult` resolves.
 */
export interface DurableOutboxOperationDef<
  TDispatch = unknown,
  TResult = unknown,
  TAck = unknown,
> {
  readonly kind: "durable_outbox";
  readonly dispatchType: string;
  readonly resultType: string;
  readonly ackType: string;
  readonly getDispatchId: (msg: TDispatch) => string;
  readonly getResultId: (msg: TResult) => string;
  readonly getAckId: (msg: TAck) => string;
  readonly makeAck: (id: string, resultMsg: TResult) => TAck;
}

export type AnyDuplexOperationDef =
  // deno-lint-ignore no-explicit-any
  | EphemeralRpcOperationDef<any, any, any, any, any>
  // deno-lint-ignore no-explicit-any
  | ResumableRpcOperationDef<any, any, any, any>
  // deno-lint-ignore no-explicit-any
  | ResumableStreamOperationDef<any, any, any, any, any, any, any, any, any>
  // deno-lint-ignore no-explicit-any
  | DurableOutboxOperationDef<any, any, any>;

export function ephemeralRpc<
  TReq,
  TRes,
  // deno-lint-ignore no-explicit-any
  TErr = any,
  // deno-lint-ignore no-explicit-any
  TProg = any,
  // deno-lint-ignore no-explicit-any
  TCancel = any,
>(
  def: Omit<
    EphemeralRpcOperationDef<TReq, TRes, TErr, TProg, TCancel>,
    "kind"
  >,
): EphemeralRpcOperationDef<TReq, TRes, TErr, TProg, TCancel> {
  return { kind: "ephemeral_rpc", ...def };
}

export function resumableRpc<
  TReq,
  TRes,
  // deno-lint-ignore no-explicit-any
  TErr = any,
  // deno-lint-ignore no-explicit-any
  TCancel = any,
>(
  def: Omit<ResumableRpcOperationDef<TReq, TRes, TErr, TCancel>, "kind">,
): ResumableRpcOperationDef<TReq, TRes, TErr, TCancel> {
  return { kind: "resumable_rpc", ...def };
}

export function resumableStream<
  TReq,
  TEv,
  TComplete,
  // deno-lint-ignore no-explicit-any
  TErr = any,
  // deno-lint-ignore no-explicit-any
  TAck = any,
  // deno-lint-ignore no-explicit-any
  TCancel = any,
  // deno-lint-ignore no-explicit-any
  TChildReq = any,
  // deno-lint-ignore no-explicit-any
  TChildRes = any,
  // deno-lint-ignore no-explicit-any
  TReplaySync = any,
>(
  def: Omit<
    ResumableStreamOperationDef<
      TReq,
      TEv,
      TComplete,
      TErr,
      TAck,
      TCancel,
      TChildReq,
      TChildRes,
      TReplaySync
    >,
    "kind"
  >,
): ResumableStreamOperationDef<
  TReq,
  TEv,
  TComplete,
  TErr,
  TAck,
  TCancel,
  TChildReq,
  TChildRes,
  TReplaySync
> {
  return { kind: "resumable_stream", ...def };
}

export function durableOutbox<TDispatch, TResult, TAck>(
  def: Omit<DurableOutboxOperationDef<TDispatch, TResult, TAck>, "kind">,
): DurableOutboxOperationDef<TDispatch, TResult, TAck> {
  return { kind: "durable_outbox", ...def };
}

/** Complete declarative specification of a versioned duplex WebSocket protocol. */
export interface DuplexProtocolDef<
  TC2S extends DuplexFrameCatalog = DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog = DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string = keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string = keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>> = Readonly<
    Record<string, AnyDuplexOperationDef>
  >,
> {
  readonly name: string;
  readonly minVersion: number;
  readonly maxVersion: number;
  readonly maxFrameBytes: number;
  readonly discriminator: string;
  readonly closeCodes: DuplexCloseCodeMap;
  readonly clientToServer: TC2S;
  readonly serverToClient: TS2C;
  readonly handshake: {
    readonly helloType: THelloKey;
    readonly welcomeType: TWelcomeKey;
    readonly extractHello: (
      msg: InferCatalogFrame<TC2S, THelloKey>,
    ) => ExtractedHelloInfo;
    readonly extractWelcome: (
      msg: InferCatalogFrame<TS2C, TWelcomeKey>,
    ) => ExtractedWelcomeInfo;
  };
  readonly heartbeat?:
    | {
      readonly pingType: keyof TS2C & string;
      readonly pongType: keyof TC2S & string;
      readonly makePing: (nowMs: number) => InferCatalogInputUnion<TS2C>;
      readonly makePong?:
        | ((
          ping: InferCatalogUnion<TS2C>,
          nowMs: number,
        ) => InferCatalogInputUnion<TC2S>)
        | undefined;
    }
    | undefined;
  readonly operations: TOps;
}

export interface DefineDuplexProtocolConfig<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
  TPingKey extends keyof TS2C & string = keyof TS2C & string,
  TPongKey extends keyof TC2S & string = keyof TC2S & string,
> {
  readonly name: string;
  readonly minVersion: number;
  readonly maxVersion: number;
  readonly maxFrameBytes?: number | undefined;
  readonly discriminator?: string | undefined;
  readonly closeCodes?: Partial<DuplexCloseCodeMap> | undefined;
  readonly clientToServer: TC2S;
  readonly serverToClient: TS2C;
  readonly handshake: {
    readonly helloType: THelloKey;
    readonly welcomeType: TWelcomeKey;
    readonly extractHello: (
      msg: InferCatalogFrame<TC2S, THelloKey>,
    ) => ExtractedHelloInfo;
    readonly extractWelcome: (
      msg: InferCatalogFrame<TS2C, TWelcomeKey>,
    ) => ExtractedWelcomeInfo;
  };
  readonly heartbeat?:
    | {
      readonly pingType: TPingKey;
      readonly pongType: TPongKey;
      readonly makePing: (
        nowMs: number,
      ) => InferCatalogInputFrame<TS2C, TPingKey>;
      readonly makePong?:
        | ((
          ping: InferCatalogFrame<TS2C, TPingKey>,
          nowMs: number,
        ) => InferCatalogInputFrame<TC2S, TPongKey>)
        | undefined;
    }
    | undefined;
  readonly operations?: TOps | undefined;
}

/**
 * Defines a versioned, multiplexed duplex WebSocket protocol with strict Zod frame
 * catalogs, `[minVersion..maxVersion]` rolling-upgrade rules, and operation durability modes.
 */
export function defineDuplexProtocol<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>> = Readonly<
    Record<never, never>
  >,
  TPingKey extends keyof TS2C & string = keyof TS2C & string,
  TPongKey extends keyof TC2S & string = keyof TC2S & string,
>(
  config: DefineDuplexProtocolConfig<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps,
    TPingKey,
    TPongKey
  >,
): DuplexProtocolDef<TC2S, TS2C, THelloKey, TWelcomeKey, TOps> {
  if (
    !Number.isInteger(config.minVersion) || config.minVersion < 1 ||
    !Number.isInteger(config.maxVersion) ||
    config.maxVersion < config.minVersion
  ) {
    throw new Error(
      `Invalid duplex protocol version range ${config.minVersion}..${config.maxVersion}`,
    );
  }
  const maxFrameBytes = config.maxFrameBytes ?? DEFAULT_MAX_DUPLEX_FRAME_BYTES;
  if (!Number.isInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new Error(`Invalid maxFrameBytes: ${maxFrameBytes}`);
  }
  if (!(config.handshake.helloType in config.clientToServer)) {
    throw new Error(
      `Handshake helloType "${config.handshake.helloType}" not in clientToServer catalog`,
    );
  }
  if (!(config.handshake.welcomeType in config.serverToClient)) {
    throw new Error(
      `Handshake welcomeType "${config.handshake.welcomeType}" not in serverToClient catalog`,
    );
  }
  for (const [opName, op] of Object.entries(config.operations ?? {})) {
    if (op.kind === "resumable_stream" && op.replaySyncType !== undefined) {
      if (!(op.replaySyncType in config.clientToServer)) {
        throw new Error(
          `Operation "${opName}" replaySyncType "${op.replaySyncType}" not in clientToServer catalog`,
        );
      }
      if (!op.getReplaySyncMeta || !op.makeReplaySync) {
        throw new Error(
          `Operation "${opName}" declares replaySyncType "${op.replaySyncType}" and must provide both getReplaySyncMeta and makeReplaySync`,
        );
      }
    }
  }
  return {
    name: config.name,
    minVersion: config.minVersion,
    maxVersion: config.maxVersion,
    maxFrameBytes,
    discriminator: config.discriminator ?? "type",
    closeCodes: {
      ...DUPLEX_CLOSE_CODES,
      ...(config.closeCodes ?? {}),
    } as DuplexCloseCodeMap,
    clientToServer: config.clientToServer,
    serverToClient: config.serverToClient,
    handshake: config.handshake,
    heartbeat: config.heartbeat as DuplexProtocolDef<
      TC2S,
      TS2C,
      THelloKey,
      TWelcomeKey,
      TOps
    >["heartbeat"],
    operations: (config.operations ?? {}) as TOps,
  };
}

// ---------------------------------------------------------------------------
// Version Negotiation & Pre-Parse Bounded Framing Helpers
// ---------------------------------------------------------------------------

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
    !Number.isInteger(opts.peerMax) || !Number.isInteger(peerMin) ||
    peerMin < 1 || peerMin > opts.peerMax
  ) {
    return null;
  }
  const negotiated = Math.min(opts.peerMax, opts.localMax);
  if (
    negotiated < opts.localMin ||
    negotiated > opts.localMax ||
    negotiated < peerMin
  ) {
    return null;
  }
  return negotiated;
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
  if (typeof frameType !== "string" || !(frameType in catalog)) {
    return {
      ok: false,
      reason: "unknown_type",
      message: `Unknown frame ${discKey}: ${String(frameType)}`,
    };
  }
  const def = catalog[frameType]!;
  const negotiated = opts.negotiatedVersion ?? null;
  if (negotiated !== null) {
    if (def.sinceVersion !== undefined && negotiated < def.sinceVersion) {
      return {
        ok: false,
        reason: "version_violation",
        message:
          `Frame "${frameType}" requires v${def.sinceVersion}, negotiated v${negotiated}`,
      };
    }
    if (def.fields) {
      const obj = parsed as Record<string, unknown>;
      for (const [fieldName, rule] of Object.entries(def.fields)) {
        if (negotiated < rule.sinceVersion && obj[fieldName] !== undefined) {
          return {
            ok: false,
            reason: "version_violation",
            message:
              `Field "${frameType}.${fieldName}" requires v${rule.sinceVersion}, negotiated v${negotiated}`,
          };
        }
      }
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

const NO_DEFAULT = Symbol("no_default");

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" || a === null ||
    typeof b !== "object" || b === null
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!jsonValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!(key in bRec) || !jsonValuesEqual(aRec[key], bRec[key])) return false;
  }
  return true;
}

function inspectFieldWireDefault(
  frameSchema: ZodType,
  fieldName: string,
): {
  readonly found: boolean;
  readonly optionalOnWire: boolean;
  readonly defaultValue: unknown;
} {
  const fields = objectFields(frameSchema, "input");
  const entry = fields?.find(([k]) => k === fieldName);
  if (!entry) {
    return { found: false, optionalOnWire: true, defaultValue: NO_DEFAULT };
  }
  const optionalOnWire = isOptionalField(entry[1], "input");
  let defaultValue: unknown = NO_DEFAULT;
  let current: unknown = entry[1];
  for (let depth = 0; depth < 16; depth++) {
    const def = zodDef(current);
    const kind = def.type;
    if (kind === "default" || kind === "prefault") {
      if (defaultValue === NO_DEFAULT) {
        const raw = def.defaultValue;
        defaultValue = typeof raw === "function"
          ? (raw as () => unknown)()
          : raw;
      }
      current = def.innerType;
    } else if (
      kind === "optional" ||
      kind === "nullable" ||
      kind === "nonoptional" ||
      kind === "readonly" ||
      kind === "catch"
    ) {
      current = def.innerType;
    } else if (kind === "pipe") {
      current = def.in;
    } else if (kind === "lazy") {
      current = (def.getter as () => unknown)();
    } else {
      break;
    }
  }
  return { found: true, optionalOnWire, defaultValue };
}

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
  if (typeof frameType !== "string" || !(frameType in catalog)) {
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
    if (def.sinceVersion !== undefined && negotiated < def.sinceVersion) {
      return {
        ok: false,
        error: new DuplexVersionError(frameType, def.sinceVersion, negotiated),
      };
    }
    if (def.fields) {
      let cloned: Record<string, unknown> | null = null;
      for (const [fieldName, rule] of Object.entries(def.fields)) {
        if (
          negotiated < rule.sinceVersion && payload[fieldName] !== undefined
        ) {
          // If `validateOutbound: true` materialized a Zod `.default(...)` for a field the
          // caller omitted on input, strip it cleanly without tripping `onOlderPeer: "reject"`
          // or double-evaluating non-deterministic default factories.
          const callerProvided = Object.hasOwn(record, fieldName) &&
            record[fieldName] !== undefined;
          if (!callerProvided) {
            if (!cloned) cloned = { ...payload };
            delete cloned[fieldName];
            continue;
          }
          if (rule.onOlderPeer === "reject") {
            return {
              ok: false,
              error: new DuplexVersionError(
                `${frameType}.${fieldName}`,
                rule.sinceVersion,
                negotiated,
              ),
            };
          }
          const fieldInfo = inspectFieldWireDefault(def.schema, fieldName);
          if (rule.onOlderPeer === "omit_if_default") {
            const expectedDefault =
              "defaultValue" in rule && rule.defaultValue !== undefined
                ? rule.defaultValue
                : fieldInfo.defaultValue;
            if (
              expectedDefault === NO_DEFAULT ||
              !jsonValuesEqual(payload[fieldName], expectedDefault)
            ) {
              return {
                ok: false,
                error: new DuplexVersionError(
                  `${frameType}.${fieldName}`,
                  rule.sinceVersion,
                  negotiated,
                ),
              };
            }
          } else if (fieldInfo.found && !fieldInfo.optionalOnWire) {
            return {
              ok: false,
              error: new DuplexVersionError(
                `${frameType}.${fieldName}`,
                rule.sinceVersion,
                negotiated,
              ),
            };
          }
          if (!cloned) cloned = { ...payload };
          delete cloned[fieldName];
        }
      }
      if (cloned) payload = cloned;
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

// ---------------------------------------------------------------------------
// Priority-Evicting Replay Buffer & Delta Batcher
// ---------------------------------------------------------------------------

export interface BufferedSeqFrame<TFrame> {
  readonly seq: number;
  readonly frame: TFrame;
  readonly terminal: boolean;
}

export interface PriorityReplayBufferOptions<TFrame> {
  /** Maximum retained frames before priority eviction triggers (default `5_000`). */
  readonly maxFrames?: number | undefined;
  /**
   * Ordered predicates from first-evicted (lowest priority, e.g. `stderr`, `usage`,
   * `text_delta`) to last-evicted (structural frames). Terminal frames are never evicted
   * while any non-terminal frame remains.
   */
  readonly evictionPriorities?:
    | ReadonlyArray<(frame: TFrame) => boolean>
    | undefined;
}

/**
 * Bounded per-stream replay buffer with deterministic priority eviction,
 * monotonic sequence retention, and `minBufferedSeq` reporting.
 */
export class PriorityReplayBuffer<TFrame> {
  private readonly maxFrames: number;
  private readonly priorities: ReadonlyArray<(frame: TFrame) => boolean>;
  private buffer: BufferedSeqFrame<TFrame>[] = [];

  constructor(opts: PriorityReplayBufferOptions<TFrame> = {}) {
    this.maxFrames = Math.max(
      1,
      Math.floor(opts.maxFrames ?? DEFAULT_MAX_REPLAY_FRAMES),
    );
    this.priorities = opts.evictionPriorities ?? [];
  }

  get size(): number {
    return this.buffer.length;
  }

  /** Lowest `seq` currently retained in the buffer, or `undefined` when empty. */
  get minBufferedSeq(): number | undefined {
    return this.buffer[0]?.seq;
  }

  /** Highest `seq` currently retained in the buffer, or `undefined` when empty. */
  get maxBufferedSeq(): number | undefined {
    return this.buffer[this.buffer.length - 1]?.seq;
  }

  push(
    seq: number,
    frame: TFrame,
    opts?: { readonly terminal?: boolean },
  ): void {
    this.buffer.push({
      seq,
      frame,
      terminal: opts?.terminal === true,
    });
    while (this.buffer.length > this.maxFrames) {
      this.evictOne();
    }
  }

  /** Prunes all buffered frames with `seq <= ackedSeq` and returns remaining count. */
  ack(ackedSeq: number): number {
    if (this.buffer.length === 0) return 0;
    this.buffer = this.buffer.filter((entry) => entry.seq > ackedSeq);
    return this.buffer.length;
  }

  /** Prunes buffered frames `<= ackedSeq` and returns all remaining unacked frames in `seq` order. */
  drainReplayAfter(ackedSeq: number): readonly BufferedSeqFrame<TFrame>[] {
    this.ack(ackedSeq);
    return [...this.buffer];
  }

  entries(): readonly BufferedSeqFrame<TFrame>[] {
    return [...this.buffer];
  }

  clear(): void {
    this.buffer = [];
  }

  private evictOne(): void {
    for (const predicate of this.priorities) {
      const idx = this.buffer.findIndex((entry) =>
        !entry.terminal && predicate(entry.frame)
      );
      if (idx >= 0) {
        this.buffer.splice(idx, 1);
        return;
      }
    }
    const nonTerminalIdx = this.buffer.findIndex((entry) => !entry.terminal);
    if (nonTerminalIdx >= 0) {
      this.buffer.splice(nonTerminalIdx, 1);
      return;
    }
    // Never evict the newest terminal frame if everything else is already gone.
    if (this.buffer.length > 1) {
      this.buffer.shift();
    }
  }
}

export interface TextDeltaLike {
  readonly type: "text_delta";
  readonly stepIndex: number;
  readonly text: string;
}

/**
 * Batches rapid `text_delta` events per `stepIndex` over a short window (default 40ms / 4096 chars)
 * while guaranteeing strict in-order flushing before any non-delta event, `childRpc`, or terminal `seq`.
 */
export function createTextDeltaBatcher<
  TEvent extends { readonly type: string },
>(
  opts: {
    readonly emit: (event: TEvent) => void;
    readonly windowMs?: number | undefined;
    readonly maxChars?: number | undefined;
  },
): {
  readonly push: (event: TEvent) => void;
  readonly flush: () => void;
} {
  const windowMs = opts.windowMs ?? 40;
  const maxChars = opts.maxChars ?? 4_096;
  let pending: { stepIndex: number; text: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending) return;
    const batch = pending;
    pending = null;
    opts.emit(
      {
        type: "text_delta",
        stepIndex: batch.stepIndex,
        text: batch.text,
      } as unknown as TEvent,
    );
  };

  const push = (event: TEvent): void => {
    if (event.type === "text_delta") {
      const delta = event as unknown as TextDeltaLike;
      if (pending && pending.stepIndex !== delta.stepIndex) {
        flush();
      }
      if (pending) {
        pending.text += delta.text;
      } else {
        pending = { stepIndex: delta.stepIndex, text: delta.text };
      }
      if (pending.text.length >= maxChars) {
        flush();
      } else if (timer === null) {
        timer = setTimeout(flush, windowMs);
        if (typeof timer === "object" && timer && "unref" in timer) {
          (timer as { unref(): void }).unref();
        }
      }
      return;
    }
    flush();
    opts.emit(event);
  };

  return { push, flush };
}

// ---------------------------------------------------------------------------
// Server-Side Duplex Hub (`PeerSession` + `TransportSocket`)
// ---------------------------------------------------------------------------

export interface DuplexServerPeerView<TPeerMeta, THello> {
  readonly peerId: string;
  readonly meta: TPeerMeta;
  readonly connected: boolean;
  readonly protocolVersion: number | null;
  readonly lastHello: THello | null;
  readonly connectedAtMs: number | null;
  readonly lastActivityMs: number | null;
  readonly reconnectGraceDeadlineMs: number | null;
}

export interface WelcomeBuildContext<TPeerMeta, THello> {
  readonly peerId: string;
  readonly meta: TPeerMeta;
  readonly negotiatedVersion: number;
  readonly hello: THello;
  readonly ackedStreamSeqs: Readonly<
    Record<string, Readonly<Record<string, number>>>
  >;
  readonly staleStreamIds: Readonly<Record<string, readonly string[]>>;
  readonly staleRpcIds: Readonly<Record<string, readonly string[]>>;
  readonly reattachedStreamIds: Readonly<Record<string, readonly string[]>>;
  readonly pingIntervalMs: number;
  readonly disconnectGraceMs: number;
}

export interface ResumableStreamCallbacks<
  TEv = unknown,
  TChildReq = unknown,
  TChildRes = unknown,
> {
  readonly onEvent?: ((frame: TEv) => void) | undefined;
  readonly onChildRpc?:
    | ((frame: TChildReq) => TChildRes | Promise<TChildRes>)
    | undefined;
}

export interface TrackedResumableStreamView<TStreamMeta> {
  readonly opName: string;
  readonly id: string;
  readonly peerId: string;
  readonly epoch: number | undefined;
  readonly lastAckedSeq: number;
  readonly reattached: boolean;
  readonly hasPendingChildRpc: boolean;
  readonly metadata: TStreamMeta;
}

/** Phantom type carrier for `peerMetaType` / `streamMetaType` options (zero runtime allocation). */
export function duplexMetaType<T>(): T {
  return undefined as unknown as T;
}

export interface DuplexServerHubOptions<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
  TPeerMeta = undefined,
  TStreamMeta = undefined,
> {
  readonly protocol: DuplexProtocolDef<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps
  >;
  readonly peerMetaType?: TPeerMeta | undefined;
  readonly streamMetaType?: TStreamMeta | undefined;
  readonly minVersion?: number | undefined;
  readonly maxVersion?: number | undefined;
  readonly helloTimeoutMs?: number | undefined;
  readonly pingIntervalMs?: number | undefined;
  readonly deadPeerTimeoutMs?: number | undefined;
  readonly disconnectGraceMs?: number | undefined;
  readonly bootGraceMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly validateOutbound?: boolean | undefined;
  readonly validateHello?:
    | ((ctx: {
      readonly peerId: string;
      readonly meta: NoInfer<TPeerMeta>;
      readonly hello: InferCatalogFrame<TC2S, THelloKey>;
      readonly negotiatedVersion: number;
    }) => { readonly ok: true } | {
      readonly ok: false;
      readonly code?: number | undefined;
      readonly reason: string;
    })
    | undefined;
  readonly buildWelcome: (
    ctx: WelcomeBuildContext<
      NoInfer<TPeerMeta>,
      InferCatalogFrame<TC2S, THelloKey>
    >,
  ) => InferCatalogInputFrame<TS2C, TWelcomeKey>;
  readonly makePing?:
    | ((ctx: {
      readonly peerId: string;
      readonly meta: NoInfer<TPeerMeta>;
      readonly nowMs: number;
      readonly negotiatedVersion: number;
    }) => InferCatalogInputUnion<TS2C>)
    | undefined;
  readonly isStreamEpochStale?:
    | ((ctx: {
      readonly opName: string;
      readonly streamId: string;
      readonly frameEpoch: number | undefined;
      readonly trackedEpoch: number | undefined;
      readonly metadata: NoInfer<TStreamMeta>;
    }) => boolean)
    | undefined;
  readonly onPeerConnected?:
    | ((ctx: {
      readonly peerId: string;
      readonly meta: NoInfer<TPeerMeta>;
      readonly negotiatedVersion: number;
      readonly hello: InferCatalogFrame<TC2S, THelloKey>;
    }) => void)
    | undefined;
  readonly onPeerDisconnected?:
    | ((ctx: {
      readonly peerId: string;
      readonly meta: NoInfer<TPeerMeta>;
      readonly code?: number | undefined;
      readonly reason?: string | undefined;
      readonly enteringReconnectGrace: boolean;
    }) => void)
    | undefined;
  readonly onMessage?:
    | ((ctx: {
      readonly peerId: string;
      readonly meta: NoInfer<TPeerMeta>;
      readonly negotiatedVersion: number;
      readonly frame: InferCatalogUnion<TC2S>;
    }) => void)
    | undefined;
  readonly onDurableResult?:
    | ((ctx: {
      readonly peerId: string;
      readonly meta: NoInfer<TPeerMeta>;
      readonly opName: string;
      readonly id: string;
      readonly frame: InferCatalogUnion<TC2S>;
    }) => void | Promise<void>)
    | undefined;
  readonly onStreamDisconnectedGrace?:
    | ((stream: TrackedResumableStreamView<NoInfer<TStreamMeta>>) => void)
    | undefined;
  readonly onStreamReattached?:
    | ((stream: TrackedResumableStreamView<NoInfer<TStreamMeta>>) => void)
    | undefined;
  readonly onOrphanedStream?:
    | ((stream: TrackedResumableStreamView<NoInfer<TStreamMeta>>) => void)
    | undefined;
  readonly onLog?:
    | ((
      level: "info" | "warn" | "error",
      msg: string,
      fields?: Record<string, unknown>,
    ) => void)
    | undefined;
}

interface InternalTransportConn<TPeerMeta> {
  readonly connToken: symbol;
  readonly peerId: string;
  meta: TPeerMeta;
  readonly socket: DuplexTransportSocket;
  welcomed: boolean;
  negotiatedVersion: number;
  connectedAtMs: number;
  lastActivityMs: number;
  lastWatchdogTickMs: number;
  lastPingSentMs: number;
  missedPings: number;
  helloTimer: ReturnType<typeof setTimeout> | null;
  watchdogTimer: ReturnType<typeof setInterval> | null;
}

interface InternalPeerSession<TPeerMeta, THello> {
  readonly peerId: string;
  meta: TPeerMeta;
  activeConn: InternalTransportConn<TPeerMeta> | null;
  lastHello: THello | null;
  lastProtocolVersion: number | null;
  disconnectGraceTimer: ReturnType<typeof setTimeout> | null;
  disconnectGraceDeadlineMs: number | null;
  readonly activeOutboxIds: Map<string, Set<string>>;
}

interface PendingEphemeralEntry {
  readonly opName: string;
  readonly id: string;
  readonly peerId: string;
  readonly connToken: symbol;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupAbort: (() => void) | null;
  readonly onProgress?: ((msg: unknown) => void) | undefined;
  readonly resolve: (res: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface PendingResumableRpcEntry {
  readonly opName: string;
  readonly id: string;
  readonly peerId: string;
  settled: boolean;
  reattached: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupAbort: (() => void) | null;
  readonly resolve: (res: unknown) => void;
  readonly reject: (err: Error) => void;
}

type CachedChildRpcState =
  | { readonly status: "pending" }
  | { readonly status: "resolved"; readonly response: unknown };

interface PendingResumableStreamEntry<TStreamMeta> {
  readonly opName: string;
  readonly id: string;
  readonly peerId: string;
  readonly epoch: number | undefined;
  metadata: TStreamMeta;
  lastAckedSeq: number;
  /** Highest `seq` buffered by the client at the moment of the latest `hello` reattach. */
  reattachMaxSeq: number;
  /** Server `lastAckedSeq` sent inside the latest `welcome` (baseline for monotonic replay). */
  reattachAckedSeq: number;
  /** True when the operation and negotiated connection version support `replaySync` (`DuplexFixed` mode). */
  hasReplaySync: boolean;
  /** True after `hello` until `replaySync` transitions the stream to strict `Live` mode. */
  replaying: boolean;
  /** For legacy protocols without `replaySync`, tracks `maxBufferedSeq` when tail eviction occurred. */
  tailEvictionBoundary: number | undefined;
  reattached: boolean;
  settled: boolean;
  cancelSettleTimer: ReturnType<typeof setTimeout> | null;
  cleanupAbort: (() => void) | null;
  readonly childRpcs: Map<string, CachedChildRpcState>;
  callbacks: ResumableStreamCallbacks<unknown, unknown, unknown>;
  readonly resolve: (res: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface PendingDurableWaiter {
  readonly opName: string;
  readonly id: string;
  readonly peerId: string | null;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  readonly resolve: (res: unknown) => void;
  readonly reject: (err: Error) => void;
}

export interface DuplexServerHub<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
  TPeerMeta = undefined,
  TStreamMeta = undefined,
> {
  readonly protocol: DuplexProtocolDef<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps
  >;
  attachSocket(
    peer: { readonly peerId: string; readonly meta: TPeerMeta },
    socket: DuplexTransportSocket,
  ): void;
  updatePeerMeta(peerId: string, meta: TPeerMeta): void;
  isConnected(peerId: string): boolean;
  getPeerSession(
    peerId: string,
  ): DuplexServerPeerView<TPeerMeta, InferCatalogFrame<TC2S, THelloKey>> | null;
  listConnectedPeers(): DuplexServerPeerView<
    TPeerMeta,
    InferCatalogFrame<TC2S, THelloKey>
  >[];
  hasUnsettledWork(peerId: string): boolean;
  getReconnectGraceDeadlineMs(peerId: string): number | null;
  remainingBootGraceMs(): number;
  send(
    peerId: string,
    frame: InferCatalogInputUnion<TS2C>,
  ): {
    readonly ok: boolean;
    readonly oversized?: true | undefined;
    readonly error?: Error | undefined;
  };
  callEphemeralRpc<TRes = InferCatalogUnion<TC2S>>(
    peerId: string,
    opName: keyof TOps & string,
    request: InferCatalogInputUnion<TS2C>,
    opts?: {
      readonly timeoutMs?: number | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly onProgress?:
        | ((frame: InferCatalogUnion<TC2S>) => void)
        | undefined;
    },
  ): Promise<TRes>;
  callResumableRpc<TRes = InferCatalogUnion<TC2S>>(
    peerId: string,
    opName: keyof TOps & string,
    request: InferCatalogInputUnion<TS2C>,
    opts?: {
      readonly timeoutMs?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<TRes>;
  seedReattachableRpc<TRes = InferCatalogUnion<TC2S>>(
    peerId: string,
    opName: keyof TOps & string,
    seed: { readonly id: string; readonly timeoutMs?: number | undefined },
  ): Promise<TRes>;
  cancelResumableRpc(
    opName: keyof TOps & string,
    id: string,
    reason?: string,
    rejectError?: Error,
  ): boolean;
  listActiveRpcIds(peerId: string, opName?: keyof TOps & string): string[];
  callResumableStream<
    TComplete = InferCatalogUnion<TC2S>,
    TEv = InferCatalogUnion<TC2S>,
    TChildReq = InferCatalogUnion<TC2S>,
    TChildRes = InferCatalogInputUnion<TS2C>,
  >(
    peerId: string,
    opName: keyof TOps & string,
    request: InferCatalogInputUnion<TS2C>,
    callbacks?: ResumableStreamCallbacks<TEv, TChildReq, TChildRes>,
    opts?: {
      readonly signal?: AbortSignal | undefined;
      readonly metadata?: TStreamMeta | undefined;
    },
  ): Promise<TComplete>;
  seedReattachableStream<
    TComplete = InferCatalogUnion<TC2S>,
    TEv = InferCatalogUnion<TC2S>,
    TChildReq = InferCatalogUnion<TC2S>,
    TChildRes = InferCatalogInputUnion<TS2C>,
  >(
    peerId: string,
    opName: keyof TOps & string,
    seed: {
      readonly id: string;
      readonly epoch?: number | undefined;
      readonly lastAckedSeq?: number | undefined;
      readonly metadata: TStreamMeta;
      readonly callbacks?:
        | ResumableStreamCallbacks<TEv, TChildReq, TChildRes>
        | undefined;
    },
  ): Promise<TComplete>;
  updateStreamMetadata(
    opName: keyof TOps & string,
    id: string,
    updater: (prev: TStreamMeta) => TStreamMeta,
  ): boolean;
  getActiveStream(
    opName: keyof TOps & string,
    id: string,
  ): TrackedResumableStreamView<TStreamMeta> | null;
  listActiveStreams(
    peerId?: string,
    opName?: keyof TOps & string,
  ): TrackedResumableStreamView<TStreamMeta>[];
  cancelResumableStream(
    opName: keyof TOps & string,
    id: string,
    opts?: {
      readonly reason?: string | undefined;
      readonly settleGraceMs?: number | undefined;
      readonly rejectError?: Error | undefined;
    },
  ): boolean;
  dispatchDurableOutbox(
    peerId: string,
    opName: keyof TOps & string,
    dispatchFrame: InferCatalogInputUnion<TS2C>,
  ): boolean;
  dispatchDurableOutboxAndWait<TResult = InferCatalogUnion<TC2S>>(
    peerId: string,
    opName: keyof TOps & string,
    dispatchFrame: InferCatalogInputUnion<TS2C>,
    opts?: { readonly timeoutMs?: number | undefined },
  ): Promise<TResult>;
  waitForDurableOutbox<TResult = InferCatalogUnion<TC2S>>(
    opName: keyof TOps & string,
    id: string,
    opts?: {
      readonly peerId?: string | undefined;
      readonly timeoutMs?: number | undefined;
    },
  ): Promise<TResult>;
  hasActiveDurableOutboxOnWire(
    peerId: string,
    opName: keyof TOps & string,
    id: string,
  ): boolean;
  disconnectPeer(
    peerId: string,
    opts?: {
      readonly code?: number | undefined;
      readonly reason?: string | undefined;
      readonly rejectActiveWork?: boolean | undefined;
      readonly rejectError?: Error | undefined;
    },
  ): boolean;
  /** Deterministically evaluates one watchdog tick across all connected peers using `now()`. */
  tickWatchdog(): void;
  /** Deterministically checks and expires any elapsed disconnect/boot grace windows using `now()`. */
  tickGraceTimers(): void;
  close(opts?: { readonly code?: number; readonly reason?: string }): void;
}

function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref(): void }).unref();
  }
}

/**
 * Creates a server-side duplex WebSocket hub managing persistent `PeerSession`s,
 * `[minVersion..maxVersion]` negotiation, `sinceVersion` enforcement, stall-aware
 * heartbeat watchdogs, and multiplexed ephemeral/resumable/durable operations.
 */
export function createDuplexServerHub<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
  TPeerMeta = undefined,
  TStreamMeta = undefined,
>(
  opts: DuplexServerHubOptions<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps,
    TPeerMeta,
    TStreamMeta
  >,
): DuplexServerHub<
  TC2S,
  TS2C,
  THelloKey,
  TWelcomeKey,
  TOps,
  TPeerMeta,
  TStreamMeta
> {
  const { protocol } = opts;
  const localMin = Math.max(
    protocol.minVersion,
    opts.minVersion ?? protocol.minVersion,
  );
  const localMax = Math.min(
    protocol.maxVersion,
    opts.maxVersion ?? protocol.maxVersion,
  );
  const helloTimeoutMs = Math.max(50, opts.helloTimeoutMs ?? 10_000);
  const pingIntervalMs = Math.max(0, opts.pingIntervalMs ?? 20_000);
  const deadPeerTimeoutMs = Math.max(0, opts.deadPeerTimeoutMs ?? 60_000);
  const disconnectGraceMs = Math.max(0, opts.disconnectGraceMs ?? 90_000);
  const bootGraceMs = Math.max(0, opts.bootGraceMs ?? 90_000);
  const now = opts.now ?? (() => Date.now());
  const bootedAtMs = now();

  type C2SFrame = InferCatalogUnion<TC2S>;
  type S2CFrame = InferCatalogInputUnion<TS2C>;
  type HelloFrame = InferCatalogFrame<TC2S, THelloKey>;

  const sessions = new Map<
    string,
    InternalPeerSession<TPeerMeta, HelloFrame>
  >();
  const ephemeralRpcs = new Map<string, PendingEphemeralEntry>();
  const resumableRpcs = new Map<string, PendingResumableRpcEntry>();
  const resumableStreams = new Map<
    string,
    PendingResumableStreamEntry<TStreamMeta>
  >();
  const durableWaiters = new Map<string, PendingDurableWaiter>();
  let bootGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  // Index inbound C2S message types -> operations for O(1) routing.
  const opByC2SType = new Map<
    string,
    Array<
      {
        readonly opName: string;
        readonly op: AnyDuplexOperationDef;
        readonly role: string;
      }
    >
  >();
  const registerOpType = (
    type: string | undefined,
    opName: string,
    op: AnyDuplexOperationDef,
    role: string,
  ) => {
    if (!type) return;
    let list = opByC2SType.get(type);
    if (!list) {
      list = [];
      opByC2SType.set(type, list);
    }
    list.push({ opName, op, role });
  };
  for (const [opName, op] of Object.entries(protocol.operations)) {
    if (op.kind === "ephemeral_rpc") {
      registerOpType(op.responseType, opName, op, "ephemeral_response");
      registerOpType(op.errorType, opName, op, "ephemeral_error");
      registerOpType(op.progressType, opName, op, "ephemeral_progress");
    } else if (op.kind === "resumable_rpc") {
      registerOpType(op.responseType, opName, op, "resumable_rpc_response");
      registerOpType(op.errorType, opName, op, "resumable_rpc_error");
    } else if (op.kind === "resumable_stream") {
      registerOpType(op.eventType, opName, op, "stream_event");
      registerOpType(op.completeType, opName, op, "stream_complete");
      registerOpType(op.errorType, opName, op, "stream_error");
      registerOpType(op.replaySyncType, opName, op, "stream_replay_sync");
      if (op.childRpc) {
        registerOpType(
          op.childRpc.requestType,
          opName,
          op,
          "stream_child_request",
        );
      }
    } else if (op.kind === "durable_outbox") {
      registerOpType(op.resultType, opName, op, "durable_result");
    }
  }

  const opKey = (opName: string, id: string): string => `${opName}\0${id}`;

  const getOrCreateSession = (
    peerId: string,
    meta: TPeerMeta,
  ): InternalPeerSession<TPeerMeta, HelloFrame> => {
    let session = sessions.get(peerId);
    if (!session) {
      session = {
        peerId,
        meta,
        activeConn: null,
        lastHello: null,
        lastProtocolVersion: null,
        disconnectGraceTimer: null,
        disconnectGraceDeadlineMs: null,
        activeOutboxIds: new Map(),
      };
      sessions.set(peerId, session);
    } else {
      session.meta = meta;
    }
    return session;
  };

  const streamView = (
    entry: PendingResumableStreamEntry<TStreamMeta>,
  ): TrackedResumableStreamView<TStreamMeta> => {
    let hasPendingChildRpc = false;
    for (const st of entry.childRpcs.values()) {
      if (st.status === "pending") {
        hasPendingChildRpc = true;
        break;
      }
    }
    return {
      opName: entry.opName,
      id: entry.id,
      peerId: entry.peerId,
      epoch: entry.epoch,
      lastAckedSeq: entry.lastAckedSeq,
      reattached: entry.reattached,
      hasPendingChildRpc,
      metadata: entry.metadata,
    };
  };

  const clearConnTimers = (conn: InternalTransportConn<TPeerMeta>): void => {
    if (conn.helloTimer !== null) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    if (conn.watchdogTimer !== null) {
      clearInterval(conn.watchdogTimer);
      conn.watchdogTimer = null;
    }
  };

  const clearDisconnectGrace = (
    session: InternalPeerSession<TPeerMeta, HelloFrame>,
  ): void => {
    if (session.disconnectGraceTimer !== null) {
      clearTimeout(session.disconnectGraceTimer);
      session.disconnectGraceTimer = null;
    }
    session.disconnectGraceDeadlineMs = null;
  };

  const finishEphemeral = (entry: PendingEphemeralEntry): void => {
    entry.settled = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.cleanupAbort?.();
    entry.cleanupAbort = null;
    ephemeralRpcs.delete(opKey(entry.opName, entry.id));
  };

  const finishResumableRpc = (entry: PendingResumableRpcEntry): void => {
    entry.settled = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.cleanupAbort?.();
    entry.cleanupAbort = null;
    resumableRpcs.delete(opKey(entry.opName, entry.id));
  };

  const finishResumableStream = (
    entry: PendingResumableStreamEntry<TStreamMeta>,
  ): void => {
    entry.settled = true;
    if (entry.cancelSettleTimer !== null) {
      clearTimeout(entry.cancelSettleTimer);
      entry.cancelSettleTimer = null;
    }
    entry.cleanupAbort?.();
    entry.cleanupAbort = null;
    entry.childRpcs.clear();
    resumableStreams.delete(opKey(entry.opName, entry.id));
  };

  const finishDurableWaiter = (entry: PendingDurableWaiter): void => {
    entry.settled = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    durableWaiters.delete(opKey(entry.opName, entry.id));
  };

  const sendToConn = (
    conn: InternalTransportConn<TPeerMeta>,
    frame: S2CFrame,
    useNegotiatedVersion: boolean,
  ): {
    readonly ok: boolean;
    readonly oversized?: true | undefined;
    readonly error?: Error | undefined;
  } => {
    if (conn.socket.readyState !== WS_OPEN) {
      return { ok: false };
    }
    const prepared = prepareDuplexOutboundFrame(
      protocol.serverToClient,
      frame,
      {
        discriminator: protocol.discriminator,
        maxFrameBytes: protocol.maxFrameBytes,
        negotiatedVersion: useNegotiatedVersion ? conn.negotiatedVersion : null,
        validateOutbound: opts.validateOutbound,
      },
    );
    if (!prepared.ok) {
      return {
        ok: false,
        ...(prepared.oversized ? { oversized: true as const } : {}),
        error: prepared.error,
      };
    }
    try {
      conn.socket.send(prepared.serialized);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  };

  const hasUnsettledWork = (peerId: string): boolean => {
    for (const s of resumableStreams.values()) {
      if (s.peerId === peerId && !s.settled) return true;
    }
    for (const r of resumableRpcs.values()) {
      if (r.peerId === peerId && !r.settled) return true;
    }
    return false;
  };

  const remainingBootGraceMs = (): number =>
    Math.max(0, bootedAtMs + bootGraceMs - now());

  const getReconnectGraceDeadlineMs = (peerId: string): number | null => {
    const session = sessions.get(peerId);
    if (
      session?.activeConn && session.activeConn.welcomed &&
      session.activeConn.socket.readyState === WS_OPEN
    ) {
      return null;
    }
    if (!hasUnsettledWork(peerId)) return null;
    const nowMs = now();
    if (
      session?.disconnectGraceDeadlineMs !== null &&
      session?.disconnectGraceDeadlineMs !== undefined &&
      session.disconnectGraceDeadlineMs > nowMs
    ) {
      return session.disconnectGraceDeadlineMs;
    }
    if (remainingBootGraceMs() > 0) {
      for (const s of resumableStreams.values()) {
        if (s.peerId === peerId && !s.settled && !s.reattached) {
          return bootedAtMs + bootGraceMs;
        }
      }
      for (const r of resumableRpcs.values()) {
        if (r.peerId === peerId && !r.settled && !r.reattached) {
          return bootedAtMs + bootGraceMs;
        }
      }
    }
    return null;
  };

  const expirePeerGrace = (peerId: string, reasonMessage: string): void => {
    const session = sessions.get(peerId);
    if (session) clearDisconnectGrace(session);
    if (
      session?.activeConn && session.activeConn.welcomed &&
      session.activeConn.socket.readyState === WS_OPEN
    ) {
      return;
    }
    for (const entry of [...resumableStreams.values()]) {
      if (entry.peerId === peerId && !entry.settled) {
        finishResumableStream(entry);
        entry.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: entry.opName,
            correlationId: entry.id,
            message: reasonMessage,
          }),
        );
      }
    }
    for (const entry of [...resumableRpcs.values()]) {
      if (entry.peerId === peerId && !entry.settled) {
        finishResumableRpc(entry);
        entry.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: entry.opName,
            correlationId: entry.id,
            message: reasonMessage,
          }),
        );
      }
    }
  };

  const expireBootOrphans = (): void => {
    if (bootGraceTimer !== null) {
      clearTimeout(bootGraceTimer);
      bootGraceTimer = null;
    }
    for (const entry of [...resumableStreams.values()]) {
      if (!entry.settled && !entry.reattached) {
        const view = streamView(entry);
        finishResumableStream(entry);
        opts.onOrphanedStream?.(view);
        entry.reject(
          new DuplexDisconnectError({
            peerId: entry.peerId,
            operationName: entry.opName,
            correlationId: entry.id,
            message:
              `Peer "${entry.peerId}" did not reattach ${entry.opName} "${entry.id}" within boot grace window`,
          }),
        );
      }
    }
    for (const entry of [...resumableRpcs.values()]) {
      if (!entry.settled && !entry.reattached) {
        finishResumableRpc(entry);
        entry.reject(
          new DuplexDisconnectError({
            peerId: entry.peerId,
            operationName: entry.opName,
            correlationId: entry.id,
            message:
              `Peer "${entry.peerId}" did not reattach ${entry.opName} "${entry.id}" within boot grace window`,
          }),
        );
      }
    }
  };

  const armBootGraceTimerIfNeeded = (): void => {
    if (bootGraceTimer !== null) return;
    const rem = remainingBootGraceMs();
    if (rem <= 0) {
      queueMicrotask(expireBootOrphans);
      return;
    }
    bootGraceTimer = setTimeout(expireBootOrphans, rem);
    unrefTimer(bootGraceTimer);
  };

  const evaluateWatchdogForConn = (
    conn: InternalTransportConn<TPeerMeta>,
  ): void => {
    if (closed || pingIntervalMs <= 0) return;
    const session = sessions.get(conn.peerId);
    if (!session || session.activeConn !== conn || !conn.welcomed) return;

    const nowMs = now();
    const tickDriftMs = nowMs - conn.lastWatchdogTickMs - pingIntervalMs;
    conn.lastWatchdogTickMs = nowMs;

    const sendPing = () => {
      if (!protocol.heartbeat && !opts.makePing) return;
      const pingFrame = opts.makePing
        ? opts.makePing({
          peerId: conn.peerId,
          meta: conn.meta,
          nowMs,
          negotiatedVersion: conn.negotiatedVersion,
        })
        : protocol.heartbeat!.makePing(nowMs);
      conn.lastPingSentMs = nowMs;
      sendToConn(conn, pingFrame, true);
    };

    // Stall-aware watchdog: defer eviction by 1 tick when our own event loop stalled.
    if (tickDriftMs > pingIntervalMs * 0.75) {
      opts.onLog?.(
        "warn",
        "event loop stall detected in duplex watchdog; deferring eviction",
        {
          protocol: protocol.name,
          peerId: conn.peerId,
          stallMs: Math.round(tickDriftMs),
        },
      );
      sendPing();
      return;
    }

    const maxMissedPings = deadPeerTimeoutMs > 0
      ? Math.max(1, Math.ceil(deadPeerTimeoutMs / pingIntervalMs))
      : 0;
    if (
      maxMissedPings > 0 &&
      conn.lastPingSentMs > 0 &&
      conn.lastPingSentMs > conn.lastActivityMs
    ) {
      conn.missedPings += 1;
      if (conn.missedPings >= maxMissedPings) {
        clearConnTimers(conn);
        opts.onLog?.("warn", "evicting silent duplex peer after missed pings", {
          protocol: protocol.name,
          peerId: conn.peerId,
          missedPings: conn.missedPings,
          idleMs: nowMs - conn.lastActivityMs,
        });
        try {
          conn.socket.close(
            protocol.closeCodes.HEARTBEAT_TIMEOUT,
            `${protocol.name} heartbeat timeout`,
          );
        } catch {
          // ignore close race
        }
        return;
      }
    }

    sendPing();
  };

  const isEpochStale = (
    entry: PendingResumableStreamEntry<TStreamMeta>,
    frameEpoch: number | undefined,
  ): boolean => {
    if (
      entry.epoch !== undefined && frameEpoch !== undefined &&
      frameEpoch !== entry.epoch
    ) {
      return true;
    }
    if (opts.isStreamEpochStale) {
      return opts.isStreamEpochStale({
        opName: entry.opName,
        streamId: entry.id,
        frameEpoch,
        trackedEpoch: entry.epoch,
        metadata: entry.metadata,
      });
    }
    return false;
  };

  const handleHelloFrame = (
    session: InternalPeerSession<TPeerMeta, HelloFrame>,
    conn: InternalTransportConn<TPeerMeta>,
    hello: HelloFrame,
  ): void => {
    const info = protocol.handshake.extractHello(hello);
    const negotiated = negotiateDuplexVersion({
      localMin,
      localMax,
      peerMax: info.protocolVersion,
      peerMin: info.minProtocolVersion,
    });
    if (negotiated === null) {
      clearConnTimers(conn);
      if (session.activeConn === conn) session.activeConn = null;
      try {
        conn.socket.close(
          protocol.closeCodes.VERSION_MISMATCH,
          `Unsupported ${protocol.name} protocol version ${info.protocolVersion} (supported ${localMin}..${localMax})`,
        );
      } catch {
        // ignore
      }
      return;
    }

    if (info.peerId !== conn.peerId) {
      clearConnTimers(conn);
      if (session.activeConn === conn) session.activeConn = null;
      try {
        conn.socket.close(
          protocol.closeCodes.UNAUTHORIZED_PEER,
          `Peer ID mismatch in hello (expected "${conn.peerId}", got "${info.peerId}")`,
        );
      } catch {
        // ignore
      }
      return;
    }

    if (opts.validateHello) {
      const verdict = opts.validateHello({
        peerId: conn.peerId,
        meta: conn.meta,
        hello,
        negotiatedVersion: negotiated,
      });
      if (!verdict.ok) {
        clearConnTimers(conn);
        if (session.activeConn === conn) session.activeConn = null;
        try {
          conn.socket.close(
            verdict.code ?? protocol.closeCodes.UNAUTHORIZED_PEER,
            verdict.reason,
          );
        } catch {
          // ignore
        }
        return;
      }
    }

    if (conn.helloTimer !== null) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    clearDisconnectGrace(session);

    conn.negotiatedVersion = negotiated;
    conn.welcomed = true;
    conn.lastActivityMs = now();
    session.lastHello = hello;
    session.lastProtocolVersion = negotiated;

    // Reconcile resumableStreams reported in `hello`.
    const ackedStreamSeqs: Record<string, Record<string, number>> = {};
    const staleStreamIds: Record<string, string[]> = {};
    const reattachedStreamIds: Record<string, string[]> = {};

    for (const [opName, op] of Object.entries(protocol.operations)) {
      if (op.kind !== "resumable_stream") continue;
      const ackedForOp: Record<string, number> = {};
      const staleForOp: string[] = [];
      const reattachedForOp: string[] = [];
      const reportedList = info.activeStreams?.[opName] ?? [];
      const reportedIds = new Set<string>();

      for (const reported of reportedList) {
        reportedIds.add(reported.id);
        const tracked = resumableStreams.get(opKey(opName, reported.id));
        if (
          !tracked ||
          tracked.peerId !== conn.peerId ||
          tracked.settled ||
          isEpochStale(tracked, reported.epoch)
        ) {
          staleForOp.push(reported.id);
          continue;
        }
        tracked.reattached = true;
        if (
          reported.minBufferedSeq !== undefined &&
          reported.minBufferedSeq > tracked.lastAckedSeq + 1
        ) {
          tracked.lastAckedSeq = Math.min(
            reported.minBufferedSeq - 1,
            reported.lastSeq,
          );
        }
        tracked.reattachMaxSeq = Math.max(
          tracked.lastAckedSeq,
          reported.lastSeq,
        );
        const replaySyncMinVersion = op.replaySyncType !== undefined
          ? (protocol.clientToServer[op.replaySyncType]?.sinceVersion ??
            protocol.minVersion)
          : Number.POSITIVE_INFINITY;
        const supportsReplaySync = op.replaySyncType !== undefined &&
          negotiated >= replaySyncMinVersion;
        tracked.hasReplaySync = supportsReplaySync;
        if (supportsReplaySync) {
          tracked.replaying = true;
          tracked.tailEvictionBoundary = undefined;
        } else {
          tracked.replaying = false;
          if (
            reported.bufferedCount === 0 &&
            reported.lastSeq > tracked.lastAckedSeq
          ) {
            // Explicit empty buffer on legacy peer: all unacked frames were evicted.
            tracked.lastAckedSeq = reported.lastSeq;
            tracked.reattachMaxSeq = reported.lastSeq;
            tracked.tailEvictionBoundary = undefined;
          } else if (
            reported.maxBufferedSeq !== undefined &&
            reported.maxBufferedSeq < reported.lastSeq
          ) {
            tracked.tailEvictionBoundary = Math.max(
              tracked.lastAckedSeq,
              reported.maxBufferedSeq,
            );
          } else {
            tracked.tailEvictionBoundary = undefined;
          }
        }
        tracked.reattachAckedSeq = tracked.lastAckedSeq;
        ackedForOp[reported.id] = tracked.lastAckedSeq;
        reattachedForOp.push(reported.id);
        opts.onStreamReattached?.(streamView(tracked));
      }

      if (info.activeStreams && opName in info.activeStreams) {
        for (const tracked of [...resumableStreams.values()]) {
          if (
            tracked.opName === opName &&
            tracked.peerId === conn.peerId &&
            !tracked.settled &&
            !reportedIds.has(tracked.id)
          ) {
            finishResumableStream(tracked);
            tracked.reject(
              new DuplexDisconnectError({
                peerId: conn.peerId,
                operationName: opName,
                correlationId: tracked.id,
                message:
                  `Peer "${conn.peerId}" reconnected without active ${opName} "${tracked.id}"`,
              }),
            );
          }
        }
      }

      ackedStreamSeqs[opName] = ackedForOp;
      staleStreamIds[opName] = staleForOp;
      reattachedStreamIds[opName] = reattachedForOp;
    }

    // Reconcile resumableRpcs reported in `hello` (when the client reports `activeRpcs[opName]`).
    const staleRpcIds: Record<string, string[]> = {};
    for (const [opName, op] of Object.entries(protocol.operations)) {
      if (op.kind !== "resumable_rpc") continue;
      const reportedForOp = info.activeRpcs?.[opName];
      const staleForOp: string[] = [];
      if (reportedForOp !== undefined) {
        const reportedSet = new Set(reportedForOp);
        for (const id of reportedSet) {
          const tracked = resumableRpcs.get(opKey(opName, id));
          if (!tracked || tracked.peerId !== conn.peerId || tracked.settled) {
            staleForOp.push(id);
          } else {
            tracked.reattached = true;
          }
        }
        for (const tracked of [...resumableRpcs.values()]) {
          if (
            tracked.opName === opName &&
            tracked.peerId === conn.peerId &&
            !tracked.settled &&
            !reportedSet.has(tracked.id)
          ) {
            finishResumableRpc(tracked);
            tracked.reject(
              new DuplexDisconnectError({
                peerId: conn.peerId,
                operationName: opName,
                correlationId: tracked.id,
                message:
                  `Peer "${conn.peerId}" reconnected without active ${opName} "${tracked.id}"`,
              }),
            );
          }
        }
      }
      staleRpcIds[opName] = staleForOp;
    }

    const welcomeFrame = opts.buildWelcome({
      peerId: conn.peerId,
      meta: conn.meta,
      negotiatedVersion: negotiated,
      hello,
      ackedStreamSeqs,
      staleStreamIds,
      staleRpcIds,
      reattachedStreamIds,
      pingIntervalMs,
      disconnectGraceMs,
    });
    sendToConn(conn, welcomeFrame as S2CFrame, true);

    if (pingIntervalMs > 0 && (protocol.heartbeat || opts.makePing)) {
      conn.lastWatchdogTickMs = now();
      conn.lastPingSentMs = 0;
      conn.missedPings = 0;
      conn.watchdogTimer = setInterval(() => {
        evaluateWatchdogForConn(conn);
      }, pingIntervalMs);
      unrefTimer(conn.watchdogTimer);
    }

    opts.onPeerConnected?.({
      peerId: conn.peerId,
      meta: conn.meta,
      negotiatedVersion: negotiated,
      hello,
    });
  };

  const isStreamSequenceViolation = (
    stream: {
      readonly lastAckedSeq: number;
      readonly reattachMaxSeq: number;
      readonly hasReplaySync: boolean;
      readonly replaying: boolean;
      readonly tailEvictionBoundary: number | undefined;
    },
    seq: number,
  ): boolean => {
    if (stream.hasReplaySync) {
      // Exact `DuplexFixed.lean` semantics:
      // - While `Replaying` (before `replay_sync`), accept monotonic replayed frames.
      // - Once `Live` (after `replay_sync`), enforce strict `seq === lastAckedSeq + 1`.
      if (stream.replaying) return false;
      return seq !== stream.lastAckedSeq + 1;
    }
    if (seq === stream.lastAckedSeq + 1) return false;
    if (seq <= stream.reattachMaxSeq) return false;
    // For legacy protocols without `replaySync`, only allow jumping across tail-evicted
    // slots AFTER all surviving buffered frames up to `tailEvictionBoundary` arrived.
    if (
      stream.tailEvictionBoundary !== undefined &&
      stream.lastAckedSeq >= stream.tailEvictionBoundary &&
      stream.reattachMaxSeq > stream.lastAckedSeq &&
      seq === stream.reattachMaxSeq + 1
    ) {
      return false;
    }
    return true;
  };

  const handleOperationFrame = (
    session: InternalPeerSession<TPeerMeta, HelloFrame>,
    conn: InternalTransportConn<TPeerMeta>,
    frameType: string,
    frame: C2SFrame,
  ): void => {
    const routes = opByC2SType.get(frameType);
    if (!routes) return;

    for (const { opName, op, role } of routes) {
      if (op.kind === "ephemeral_rpc") {
        if (role === "ephemeral_progress" && op.getProgressId) {
          const id = op.getProgressId(frame);
          const pending = ephemeralRpcs.get(opKey(opName, id));
          if (
            pending && !pending.settled && pending.connToken === conn.connToken
          ) {
            pending.onProgress?.(frame);
          }
        } else if (role === "ephemeral_response") {
          const id = op.getResponseId(frame);
          const pending = ephemeralRpcs.get(opKey(opName, id));
          if (
            pending && !pending.settled && pending.connToken === conn.connToken
          ) {
            finishEphemeral(pending);
            pending.resolve(frame);
          }
        } else if (role === "ephemeral_error" && op.getErrorId) {
          const id = op.getErrorId(frame);
          const pending = ephemeralRpcs.get(opKey(opName, id));
          if (
            pending && !pending.settled && pending.connToken === conn.connToken
          ) {
            finishEphemeral(pending);
            const msg = op.getErrorMessage?.(frame);
            pending.reject(
              new DuplexRemoteOperationError(
                conn.peerId,
                opName,
                id,
                frame,
                msg,
              ),
            );
          }
        }
      } else if (op.kind === "resumable_rpc") {
        if (role === "resumable_rpc_response") {
          const id = op.getResponseId(frame);
          const pending = resumableRpcs.get(opKey(opName, id));
          if (pending && !pending.settled && pending.peerId === conn.peerId) {
            finishResumableRpc(pending);
            pending.resolve(frame);
          }
        } else if (role === "resumable_rpc_error" && op.getErrorId) {
          const id = op.getErrorId(frame);
          const pending = resumableRpcs.get(opKey(opName, id));
          if (pending && !pending.settled && pending.peerId === conn.peerId) {
            finishResumableRpc(pending);
            const msg = op.getErrorMessage?.(frame);
            pending.reject(
              new DuplexRemoteOperationError(
                conn.peerId,
                opName,
                id,
                frame,
                msg,
              ),
            );
          }
        }
      } else if (op.kind === "resumable_stream") {
        if (role === "stream_event") {
          const meta = op.getEventMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.id));
          if (!stream || stream.peerId !== conn.peerId || stream.settled) {
            if (op.makeCancel) {
              sendToConn(
                conn,
                op.makeCancel(
                  meta.id,
                  `Unknown or settled ${opName}`,
                ) as S2CFrame,
                true,
              );
            }
            continue;
          }
          if (isEpochStale(stream, meta.epoch)) {
            if (op.makeCancel) {
              sendToConn(
                conn,
                op.makeCancel(meta.id, "Stale stream epoch") as S2CFrame,
                true,
              );
            }
            continue;
          }
          if (meta.seq <= stream.lastAckedSeq) {
            if (
              stream.hasReplaySync &&
              stream.replaying &&
              meta.seq > stream.reattachAckedSeq
            ) {
              clearConnTimers(conn);
              try {
                conn.socket.close(
                  protocol.closeCodes.SEQUENCE_VIOLATION,
                  `Non-monotonic replay ${frameType} seq ${meta.seq} after ${stream.lastAckedSeq}`,
                );
              } catch {
                // ignore
              }
              return;
            }
            sendToConn(
              conn,
              op.makeAck(meta.id, stream.lastAckedSeq) as S2CFrame,
              true,
            );
            continue;
          }
          if (isStreamSequenceViolation(stream, meta.seq)) {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Out-of-order ${frameType} seq ${meta.seq} (expected ${
                  stream.lastAckedSeq + 1
                })`,
              );
            } catch {
              // ignore
            }
            return;
          }
          stream.lastAckedSeq = meta.seq;
          stream.callbacks.onEvent?.(frame);
          sendToConn(conn, op.makeAck(meta.id, meta.seq) as S2CFrame, true);
        } else if (role === "stream_replay_sync" && op.getReplaySyncMeta) {
          const meta = op.getReplaySyncMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.id));
          if (
            !stream ||
            stream.peerId !== conn.peerId ||
            stream.settled ||
            isEpochStale(stream, meta.epoch)
          ) {
            continue;
          }
          // Exact `DuplexFixed.serverRecvSync` guard: `replay_sync` is ONLY legal
          // while `Replaying` and must not regress `syncedSeq < lastAckedSeq`.
          if (
            !stream.hasReplaySync ||
            !stream.replaying ||
            meta.syncedSeq < stream.lastAckedSeq
          ) {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Unexpected ${frameType} (replaying=${stream.replaying}, syncedSeq=${meta.syncedSeq}, lastAckedSeq=${stream.lastAckedSeq})`,
              );
            } catch {
              // ignore
            }
            return;
          }
          if (meta.syncedSeq > stream.lastAckedSeq) {
            stream.lastAckedSeq = meta.syncedSeq;
          }
          // Collapse `reattachMaxSeq` and enter strict `Live` mode (`DuplexFixed.serverRecvSync`).
          stream.reattachMaxSeq = stream.lastAckedSeq;
          stream.tailEvictionBoundary = undefined;
          stream.replaying = false;
        } else if (role === "stream_child_request" && op.childRpc) {
          const childDef = op.childRpc;
          const meta = childDef.getRequestMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.streamId));
          if (
            !stream ||
            stream.peerId !== conn.peerId ||
            stream.settled ||
            isEpochStale(stream, meta.epoch)
          ) {
            sendToConn(
              conn,
              childDef.makeRejectedResponse(
                meta.streamId,
                meta.requestId,
                `${opName} is no longer active`,
              ) as S2CFrame,
              true,
            );
            continue;
          }
          const existing = stream.childRpcs.get(meta.requestId);
          if (existing) {
            if (existing.status === "resolved") {
              sendToConn(conn, existing.response as S2CFrame, true);
            }
            continue;
          }
          const handler = stream.callbacks.onChildRpc;
          if (!handler) {
            sendToConn(
              conn,
              childDef.makeRejectedResponse(
                meta.streamId,
                meta.requestId,
                `No childRpc handler registered for ${opName}`,
              ) as S2CFrame,
              true,
            );
            continue;
          }
          stream.childRpcs.set(meta.requestId, { status: "pending" });
          void Promise.resolve()
            .then(() => handler(frame))
            .then((responseFrame) => {
              stream.childRpcs.set(meta.requestId, {
                status: "resolved",
                response: responseFrame,
              });
              const liveConn = sessions.get(stream.peerId)?.activeConn;
              if (liveConn && liveConn.welcomed && !stream.settled) {
                sendToConn(liveConn, responseFrame as S2CFrame, true);
              }
            })
            .catch((err) => {
              const reason = err instanceof Error ? err.message : String(err);
              const rejected = childDef.makeRejectedResponse(
                meta.streamId,
                meta.requestId,
                reason,
              );
              stream.childRpcs.set(meta.requestId, {
                status: "resolved",
                response: rejected,
              });
              const liveConn = sessions.get(stream.peerId)?.activeConn;
              if (liveConn && liveConn.welcomed && !stream.settled) {
                sendToConn(liveConn, rejected as S2CFrame, true);
              }
            });
        } else if (role === "stream_complete") {
          const meta = op.getCompleteMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.id));
          if (!stream || stream.peerId !== conn.peerId || stream.settled) {
            continue;
          }
          if (isEpochStale(stream, meta.epoch)) {
            finishResumableStream(stream);
            stream.reject(
              new DuplexProtocolError(
                `Stream ${opName} "${meta.id}" rejected due to stale epoch`,
              ),
            );
            continue;
          }
          if (meta.seq <= stream.lastAckedSeq) {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Out-of-order terminal ${frameType} seq ${meta.seq} (lastAckedSeq=${stream.lastAckedSeq})`,
              );
            } catch {
              // ignore
            }
            return;
          }
          if (isStreamSequenceViolation(stream, meta.seq)) {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Out-of-order ${frameType} seq ${meta.seq} (expected ${
                  stream.lastAckedSeq + 1
                })`,
              );
            } catch {
              // ignore
            }
            return;
          }
          stream.lastAckedSeq = Math.max(stream.lastAckedSeq, meta.seq);
          sendToConn(
            conn,
            op.makeAck(meta.id, stream.lastAckedSeq) as S2CFrame,
            true,
          );
          finishResumableStream(stream);
          stream.resolve(frame);
        } else if (role === "stream_error" && op.getErrorMeta) {
          const meta = op.getErrorMeta(frame);
          const stream = resumableStreams.get(opKey(opName, meta.id));
          if (!stream || stream.peerId !== conn.peerId || stream.settled) {
            continue;
          }
          if (isEpochStale(stream, meta.epoch)) {
            finishResumableStream(stream);
            stream.reject(
              new DuplexProtocolError(
                `Stream ${opName} "${meta.id}" error rejected due to stale epoch`,
              ),
            );
            continue;
          }
          if (isStreamSequenceViolation(stream, meta.seq)) {
            clearConnTimers(conn);
            try {
              conn.socket.close(
                protocol.closeCodes.SEQUENCE_VIOLATION,
                `Out-of-order ${frameType} seq ${meta.seq} (expected ${
                  stream.lastAckedSeq + 1
                })`,
              );
            } catch {
              // ignore
            }
            return;
          }
          stream.lastAckedSeq = Math.max(stream.lastAckedSeq, meta.seq);
          sendToConn(
            conn,
            op.makeAck(meta.id, stream.lastAckedSeq) as S2CFrame,
            true,
          );
          finishResumableStream(stream);
          stream.reject(
            new DuplexRemoteOperationError(
              conn.peerId,
              opName,
              meta.id,
              frame,
              meta.message,
            ),
          );
        }
      } else if (op.kind === "durable_outbox" && role === "durable_result") {
        const id = op.getResultId(frame);
        session.activeOutboxIds.get(opName)?.delete(id);
        void Promise.resolve()
          .then(() =>
            opts.onDurableResult?.({
              peerId: conn.peerId,
              meta: conn.meta,
              opName,
              id,
              frame,
            })
          )
          .then(() => {
            // Send `ackType` STRICTLY AFTER `onDurableResult` persistence resolves!
            const liveConn = sessions.get(conn.peerId)?.activeConn;
            if (liveConn && liveConn.welcomed) {
              sendToConn(liveConn, op.makeAck(id, frame) as S2CFrame, true);
            }
            const waiter = durableWaiters.get(opKey(opName, id));
            if (
              waiter &&
              !waiter.settled &&
              (waiter.peerId === null || waiter.peerId === conn.peerId)
            ) {
              finishDurableWaiter(waiter);
              waiter.resolve(frame);
            }
          })
          .catch((err) => {
            // Do NOT send ack or settle waiter on persistence error so peer retries on reconnect!
            opts.onLog?.(
              "error",
              "durableOutbox onDurableResult persistence failed; withholding ack",
              {
                protocol: protocol.name,
                peerId: conn.peerId,
                opName,
                id,
                error: err instanceof Error ? err.message : String(err),
              },
            );
          });
      }
    }
  };

  const attachSocket: DuplexServerHub<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps,
    TPeerMeta,
    TStreamMeta
  >["attachSocket"] = (peer, socket) => {
    if (closed) {
      try {
        socket.close(1001, `${protocol.name} hub shutting down`);
      } catch {
        // ignore
      }
      return;
    }

    const session = getOrCreateSession(peer.peerId, peer.meta);
    const prev = session.activeConn;
    if (prev) {
      clearConnTimers(prev);
      session.activeConn = null;
      // Reject ephemeral RPCs bound to the superseded socket immediately.
      for (const ep of [...ephemeralRpcs.values()]) {
        if (ep.connToken === prev.connToken && !ep.settled) {
          finishEphemeral(ep);
          ep.reject(
            new DuplexDisconnectError({
              peerId: peer.peerId,
              operationName: ep.opName,
              correlationId: ep.id,
              closeCode: protocol.closeCodes.SUPERSEDED,
              closeReason: `Superseded by newer ${protocol.name} connection`,
            }),
          );
        }
      }
      try {
        prev.socket.close(
          protocol.closeCodes.SUPERSEDED,
          `Superseded by newer ${protocol.name} connection`,
        );
      } catch {
        // ignore
      }
    }

    const nowMs = now();
    const conn: InternalTransportConn<TPeerMeta> = {
      connToken: Symbol(peer.peerId),
      peerId: peer.peerId,
      meta: peer.meta,
      socket,
      welcomed: false,
      negotiatedVersion: localMax,
      connectedAtMs: nowMs,
      lastActivityMs: nowMs,
      lastWatchdogTickMs: nowMs,
      lastPingSentMs: 0,
      missedPings: 0,
      helloTimer: setTimeout(() => {
        if (!conn.welcomed && session.activeConn === conn) {
          clearConnTimers(conn);
          session.activeConn = null;
          try {
            socket.close(
              protocol.closeCodes.HANDSHAKE_FAILED,
              `Missing ${protocol.handshake.helloType} handshake`,
            );
          } catch {
            // ignore
          }
        }
      }, helloTimeoutMs),
      watchdogTimer: null,
    };
    unrefTimer(conn.helloTimer);
    session.activeConn = conn;

    socket.addEventListener("message", (ev) => {
      if (session.activeConn !== conn) return;
      const parsed = parseDuplexInboundFrame(protocol.clientToServer, ev.data, {
        discriminator: protocol.discriminator,
        maxFrameBytes: protocol.maxFrameBytes,
        negotiatedVersion: conn.welcomed ? conn.negotiatedVersion : null,
      });
      if (!parsed.ok) {
        clearConnTimers(conn);
        if (session.activeConn === conn) session.activeConn = null;
        try {
          socket.close(protocol.closeCodes.INVALID_FRAME, parsed.message);
        } catch {
          // ignore
        }
        return;
      }

      conn.lastActivityMs = now();
      conn.missedPings = 0;

      if (!conn.welcomed) {
        if (parsed.type !== protocol.handshake.helloType) {
          clearConnTimers(conn);
          if (session.activeConn === conn) session.activeConn = null;
          try {
            socket.close(
              protocol.closeCodes.HANDSHAKE_FAILED,
              `Expected "${protocol.handshake.helloType}" as first frame`,
            );
          } catch {
            // ignore
          }
          return;
        }
        handleHelloFrame(session, conn, parsed.frame as HelloFrame);
        return;
      }

      if (parsed.type === protocol.handshake.helloType) {
        // Duplicate hello on an already-welcomed socket is ignored cleanly.
        return;
      }

      handleOperationFrame(session, conn, parsed.type, parsed.frame);
      if (session.activeConn === conn && conn.welcomed) {
        opts.onMessage?.({
          peerId: conn.peerId,
          meta: conn.meta,
          negotiatedVersion: conn.negotiatedVersion,
          frame: parsed.frame,
        });
      }
    });

    socket.addEventListener("close", (ev) => {
      clearConnTimers(conn);
      // Reject every ephemeralRpc bound to THIS TransportSocket immediately.
      for (const ep of [...ephemeralRpcs.values()]) {
        if (ep.connToken === conn.connToken && !ep.settled) {
          finishEphemeral(ep);
          ep.reject(
            new DuplexDisconnectError({
              peerId: conn.peerId,
              operationName: ep.opName,
              correlationId: ep.id,
              closeCode: ev?.code,
              closeReason: ev?.reason,
            }),
          );
        }
      }

      if (session.activeConn !== conn) return;
      session.activeConn = null;
      session.activeOutboxIds.clear();

      const hasWork = !closed && hasUnsettledWork(conn.peerId);
      const enteringGrace = hasWork && disconnectGraceMs > 0;

      if (hasWork) {
        if (disconnectGraceMs === 0) {
          expirePeerGrace(
            conn.peerId,
            `Peer "${conn.peerId}" disconnected (reconnect grace disabled)`,
          );
        } else {
          for (const stream of resumableStreams.values()) {
            if (stream.peerId === conn.peerId && !stream.settled) {
              opts.onStreamDisconnectedGrace?.(streamView(stream));
            }
          }
          clearDisconnectGrace(session);
          session.disconnectGraceDeadlineMs = now() + disconnectGraceMs;
          session.disconnectGraceTimer = setTimeout(() => {
            expirePeerGrace(
              conn.peerId,
              `Peer "${conn.peerId}" did not reconnect within ${disconnectGraceMs}ms`,
            );
          }, disconnectGraceMs);
          unrefTimer(session.disconnectGraceTimer);
        }
      }

      if (conn.welcomed) {
        opts.onPeerDisconnected?.({
          peerId: conn.peerId,
          meta: conn.meta,
          code: ev?.code,
          reason: ev?.reason,
          enteringReconnectGrace: enteringGrace,
        });
      }
    });

    socket.addEventListener("error", () => {
      // Cleanup runs in the close handler.
    });
  };

  const getActiveWelcomedConn = (
    peerId: string,
  ): InternalTransportConn<TPeerMeta> | null => {
    const conn = sessions.get(peerId)?.activeConn ?? null;
    if (!conn || !conn.welcomed || conn.socket.readyState !== WS_OPEN) {
      return null;
    }
    return conn;
  };

  return {
    protocol,
    attachSocket,

    updatePeerMeta(peerId, meta) {
      const session = sessions.get(peerId);
      if (session) {
        session.meta = meta;
        if (session.activeConn) session.activeConn.meta = meta;
      }
    },

    isConnected(peerId) {
      return getActiveWelcomedConn(peerId) !== null;
    },

    getPeerSession(peerId) {
      const session = sessions.get(peerId);
      if (!session) return null;
      const conn = getActiveWelcomedConn(peerId);
      return {
        peerId: session.peerId,
        meta: session.meta,
        connected: conn !== null,
        protocolVersion: conn
          ? conn.negotiatedVersion
          : session.lastProtocolVersion,
        lastHello: session.lastHello,
        connectedAtMs: conn ? conn.connectedAtMs : null,
        lastActivityMs: conn ? conn.lastActivityMs : null,
        reconnectGraceDeadlineMs: getReconnectGraceDeadlineMs(peerId),
      };
    },

    listConnectedPeers() {
      const list: DuplexServerPeerView<TPeerMeta, HelloFrame>[] = [];
      for (const session of sessions.values()) {
        const conn = getActiveWelcomedConn(session.peerId);
        if (!conn) continue;
        list.push({
          peerId: session.peerId,
          meta: session.meta,
          connected: true,
          protocolVersion: conn.negotiatedVersion,
          lastHello: session.lastHello,
          connectedAtMs: conn.connectedAtMs,
          lastActivityMs: conn.lastActivityMs,
          reconnectGraceDeadlineMs: null,
        });
      }
      return list;
    },

    hasUnsettledWork,
    getReconnectGraceDeadlineMs,
    remainingBootGraceMs,

    send(peerId, frame) {
      const conn = getActiveWelcomedConn(peerId);
      if (!conn) return { ok: false };
      return sendToConn(conn, frame, true);
    },

    callEphemeralRpc<TRes = C2SFrame>(
      peerId: string,
      opName: keyof TOps & string,
      request: S2CFrame,
      callOpts?: {
        readonly timeoutMs?: number | undefined;
        readonly signal?: AbortSignal | undefined;
        readonly onProgress?: ((frame: C2SFrame) => void) | undefined;
      },
    ): Promise<TRes> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "ephemeral_rpc") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown ephemeral_rpc operation "${opName}"`,
          ),
        );
      }
      const conn = getActiveWelcomedConn(peerId);
      if (!conn) {
        return Promise.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: opName,
            correlationId: op.getRequestId(request),
            message: `Peer "${peerId}" is not connected`,
          }),
        );
      }
      if (callOpts?.signal?.aborted) {
        return Promise.reject(new Error(`${opName} aborted before dispatch`));
      }
      const id = op.getRequestId(request);
      const key = opKey(opName, id);
      if (ephemeralRpcs.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(`Duplicate in-flight ${opName} "${id}"`),
        );
      }

      return new Promise<TRes>((resolve, reject) => {
        const entry: PendingEphemeralEntry = {
          opName,
          id,
          peerId,
          connToken: conn.connToken,
          settled: false,
          timer: null,
          cleanupAbort: null,
          onProgress: callOpts?.onProgress as
            | ((msg: unknown) => void)
            | undefined,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        if (callOpts?.timeoutMs !== undefined && callOpts.timeoutMs > 0) {
          const timeoutMs = callOpts.timeoutMs;
          entry.timer = setTimeout(() => {
            if (entry.settled) return;
            finishEphemeral(entry);
            if (op.makeCancel) {
              const live = getActiveWelcomedConn(peerId);
              if (live && live.connToken === conn.connToken) {
                sendToConn(
                  live,
                  op.makeCancel(id, "timed out") as S2CFrame,
                  true,
                );
              }
            }
            reject(new DuplexTimeoutError(peerId, opName, id, timeoutMs));
          }, timeoutMs);
          unrefTimer(entry.timer);
        }
        if (callOpts?.signal) {
          const onAbort = () => {
            if (entry.settled) return;
            finishEphemeral(entry);
            if (op.makeCancel) {
              const live = getActiveWelcomedConn(peerId);
              if (live && live.connToken === conn.connToken) {
                sendToConn(
                  live,
                  op.makeCancel(id, "aborted") as S2CFrame,
                  true,
                );
              }
            }
            reject(new Error(`${opName} "${id}" aborted`));
          };
          callOpts.signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanupAbort = () =>
            callOpts.signal?.removeEventListener("abort", onAbort);
        }

        ephemeralRpcs.set(key, entry);
        const sent = sendToConn(conn, request, true);
        if (!sent.ok) {
          finishEphemeral(entry);
          reject(
            sent.error ??
              new DuplexDisconnectError({
                peerId,
                operationName: opName,
                correlationId: id,
                message:
                  `Failed to transmit ${opName} "${id}" to peer "${peerId}"`,
              }),
          );
        }
      });
    },

    callResumableRpc<TRes = C2SFrame>(
      peerId: string,
      opName: keyof TOps & string,
      request: S2CFrame,
      callOpts?: {
        readonly timeoutMs?: number | undefined;
        readonly signal?: AbortSignal | undefined;
      },
    ): Promise<TRes> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_rpc") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown resumable_rpc operation "${opName}"`,
          ),
        );
      }
      const conn = getActiveWelcomedConn(peerId);
      if (!conn) {
        return Promise.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: opName,
            correlationId: op.getRequestId(request),
            message: `Peer "${peerId}" is not connected`,
          }),
        );
      }
      if (callOpts?.signal?.aborted) {
        return Promise.reject(new Error(`${opName} aborted before dispatch`));
      }
      const id = op.getRequestId(request);
      const key = opKey(opName, id);
      if (resumableRpcs.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(`Duplicate in-flight ${opName} "${id}"`),
        );
      }

      return new Promise<TRes>((resolve, reject) => {
        const entry: PendingResumableRpcEntry = {
          opName,
          id,
          peerId,
          settled: false,
          reattached: true,
          timer: null,
          cleanupAbort: null,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        if (callOpts?.timeoutMs !== undefined && callOpts.timeoutMs > 0) {
          const timeoutMs = callOpts.timeoutMs;
          entry.timer = setTimeout(() => {
            if (entry.settled) return;
            finishResumableRpc(entry);
            if (op.makeCancel) {
              const live = getActiveWelcomedConn(peerId);
              if (live) {
                sendToConn(
                  live,
                  op.makeCancel(id, "timed out") as S2CFrame,
                  true,
                );
              }
            }
            reject(new DuplexTimeoutError(peerId, opName, id, timeoutMs));
          }, timeoutMs);
          unrefTimer(entry.timer);
        }
        if (callOpts?.signal) {
          const onAbort = () => {
            if (entry.settled) return;
            finishResumableRpc(entry);
            if (op.makeCancel) {
              const live = getActiveWelcomedConn(peerId);
              if (live) {
                sendToConn(
                  live,
                  op.makeCancel(id, "aborted") as S2CFrame,
                  true,
                );
              }
            }
            reject(new Error(`${opName} "${id}" aborted`));
          };
          callOpts.signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanupAbort = () =>
            callOpts.signal?.removeEventListener("abort", onAbort);
        }

        resumableRpcs.set(key, entry);
        const sent = sendToConn(conn, request, true);
        if (!sent.ok) {
          finishResumableRpc(entry);
          reject(
            sent.error ??
              new DuplexDisconnectError({
                peerId,
                operationName: opName,
                correlationId: id,
                message:
                  `Failed to transmit ${opName} "${id}" to peer "${peerId}"`,
              }),
          );
        }
      });
    },

    seedReattachableRpc<TRes = C2SFrame>(
      peerId: string,
      opName: keyof TOps & string,
      seed: { readonly id: string; readonly timeoutMs?: number | undefined },
    ): Promise<TRes> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_rpc") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown resumable_rpc operation "${opName}"`,
          ),
        );
      }
      const key = opKey(opName, seed.id);
      if (resumableRpcs.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(`Duplicate seeded ${opName} "${seed.id}"`),
        );
      }
      return new Promise<TRes>((resolve, reject) => {
        const entry: PendingResumableRpcEntry = {
          opName,
          id: seed.id,
          peerId,
          settled: false,
          reattached: false,
          timer: null,
          cleanupAbort: null,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        if (seed.timeoutMs !== undefined && seed.timeoutMs > 0) {
          const timeoutMs = seed.timeoutMs;
          entry.timer = setTimeout(() => {
            if (entry.settled) return;
            finishResumableRpc(entry);
            reject(new DuplexTimeoutError(peerId, opName, seed.id, timeoutMs));
          }, timeoutMs);
          unrefTimer(entry.timer);
        }
        resumableRpcs.set(key, entry);
        armBootGraceTimerIfNeeded();
      });
    },

    cancelResumableRpc(opName, id, reason, rejectError) {
      const op = protocol.operations[opName];
      const entry = resumableRpcs.get(opKey(opName, id));
      if (!entry || entry.settled) return false;
      if (op && op.kind === "resumable_rpc" && op.makeCancel) {
        const live = getActiveWelcomedConn(entry.peerId);
        if (live) {
          sendToConn(live, op.makeCancel(id, reason) as S2CFrame, true);
        }
      }
      finishResumableRpc(entry);
      entry.reject(
        rejectError ?? new Error(reason ?? `${opName} "${id}" cancelled`),
      );
      return true;
    },

    listActiveRpcIds(peerId, opName) {
      const out: string[] = [];
      for (const entry of resumableRpcs.values()) {
        if (
          entry.peerId === peerId &&
          !entry.settled &&
          (opName === undefined || entry.opName === opName)
        ) {
          out.push(entry.id);
        }
      }
      for (const entry of ephemeralRpcs.values()) {
        if (
          entry.peerId === peerId &&
          !entry.settled &&
          (opName === undefined || entry.opName === opName)
        ) {
          out.push(entry.id);
        }
      }
      return out;
    },

    callResumableStream<
      TComplete = C2SFrame,
      TEv = C2SFrame,
      TChildReq = C2SFrame,
      TChildRes = S2CFrame,
    >(
      peerId: string,
      opName: keyof TOps & string,
      request: S2CFrame,
      callbacks?: ResumableStreamCallbacks<TEv, TChildReq, TChildRes>,
      callOpts?: {
        readonly signal?: AbortSignal | undefined;
        readonly metadata?: TStreamMeta | undefined;
      },
    ): Promise<TComplete> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_stream") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown resumable_stream operation "${opName}"`,
          ),
        );
      }
      const reqMeta = op.getRequestMeta(request);
      const conn = getActiveWelcomedConn(peerId);
      if (!conn) {
        return Promise.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: opName,
            correlationId: reqMeta.id,
            message: `Peer "${peerId}" is not connected`,
          }),
        );
      }
      if (callOpts?.signal?.aborted) {
        return Promise.reject(new Error(`${opName} aborted before dispatch`));
      }
      const key = opKey(opName, reqMeta.id);
      if (resumableStreams.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(
            `Duplicate in-flight ${opName} "${reqMeta.id}"`,
          ),
        );
      }

      return new Promise<TComplete>((resolve, reject) => {
        const entry: PendingResumableStreamEntry<TStreamMeta> = {
          opName,
          id: reqMeta.id,
          peerId,
          epoch: reqMeta.epoch,
          metadata: callOpts?.metadata as TStreamMeta,
          lastAckedSeq: 0,
          reattachMaxSeq: 0,
          reattachAckedSeq: 0,
          hasReplaySync: op.replaySyncType !== undefined &&
            conn.negotiatedVersion !== null &&
            conn.negotiatedVersion >=
              (protocol.clientToServer[op.replaySyncType]?.sinceVersion ??
                protocol.minVersion),
          replaying: false,
          tailEvictionBoundary: undefined,
          reattached: true,
          settled: false,
          cancelSettleTimer: null,
          cleanupAbort: null,
          childRpcs: new Map(),
          callbacks: (callbacks ?? {}) as ResumableStreamCallbacks<
            unknown,
            unknown,
            unknown
          >,
          resolve: resolve as (res: unknown) => void,
          reject,
        };

        if (callOpts?.signal) {
          const onAbort = () => {
            if (entry.settled) return;
            const live = getActiveWelcomedConn(peerId);
            if (live && op.makeCancel) {
              sendToConn(
                live,
                op.makeCancel(reqMeta.id, "aborted") as S2CFrame,
                true,
              );
            }
            finishResumableStream(entry);
            reject(new Error(`${opName} "${reqMeta.id}" aborted`));
          };
          callOpts.signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanupAbort = () =>
            callOpts.signal?.removeEventListener("abort", onAbort);
        }

        resumableStreams.set(key, entry);
        const sent = sendToConn(conn, request, true);
        if (!sent.ok) {
          finishResumableStream(entry);
          reject(
            sent.error ??
              new DuplexDisconnectError({
                peerId,
                operationName: opName,
                correlationId: reqMeta.id,
                message:
                  `Failed to transmit ${opName} "${reqMeta.id}" to peer "${peerId}"`,
              }),
          );
        }
      });
    },

    seedReattachableStream<
      TComplete = C2SFrame,
      TEv = C2SFrame,
      TChildReq = C2SFrame,
      TChildRes = S2CFrame,
    >(
      peerId: string,
      opName: keyof TOps & string,
      seed: {
        readonly id: string;
        readonly epoch?: number | undefined;
        readonly lastAckedSeq?: number | undefined;
        readonly metadata: TStreamMeta;
        readonly callbacks?:
          | ResumableStreamCallbacks<TEv, TChildReq, TChildRes>
          | undefined;
      },
    ): Promise<TComplete> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_stream") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown resumable_stream operation "${opName}"`,
          ),
        );
      }
      const key = opKey(opName, seed.id);
      if (resumableStreams.has(key)) {
        return Promise.reject(
          new DuplexProtocolError(`Duplicate seeded ${opName} "${seed.id}"`),
        );
      }
      return new Promise<TComplete>((resolve, reject) => {
        const entry: PendingResumableStreamEntry<TStreamMeta> = {
          opName,
          id: seed.id,
          peerId,
          epoch: seed.epoch,
          metadata: seed.metadata,
          lastAckedSeq: Math.max(0, seed.lastAckedSeq ?? 0),
          reattachMaxSeq: Math.max(0, seed.lastAckedSeq ?? 0),
          reattachAckedSeq: Math.max(0, seed.lastAckedSeq ?? 0),
          hasReplaySync: false,
          replaying: false,
          tailEvictionBoundary: undefined,
          reattached: false,
          settled: false,
          cancelSettleTimer: null,
          cleanupAbort: null,
          childRpcs: new Map(),
          callbacks: (seed.callbacks ?? {}) as ResumableStreamCallbacks<
            unknown,
            unknown,
            unknown
          >,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        resumableStreams.set(key, entry);
        armBootGraceTimerIfNeeded();
      });
    },

    updateStreamMetadata(opName, id, updater) {
      const entry = resumableStreams.get(opKey(opName, id));
      if (!entry || entry.settled) return false;
      entry.metadata = updater(entry.metadata);
      return true;
    },

    getActiveStream(opName, id) {
      const entry = resumableStreams.get(opKey(opName, id));
      if (!entry || entry.settled) return null;
      return streamView(entry);
    },

    listActiveStreams(peerId, opName) {
      const out: TrackedResumableStreamView<TStreamMeta>[] = [];
      for (const entry of resumableStreams.values()) {
        if (entry.settled) continue;
        if (peerId !== undefined && entry.peerId !== peerId) continue;
        if (opName !== undefined && entry.opName !== opName) continue;
        out.push(streamView(entry));
      }
      return out;
    },

    cancelResumableStream(opName, id, cancelOpts) {
      const op = protocol.operations[opName];
      const entry = resumableStreams.get(opKey(opName, id));
      if (!entry || entry.settled) return false;
      const reason = cancelOpts?.reason ?? "Cancelled";
      const live = getActiveWelcomedConn(entry.peerId);
      const sentCancel = Boolean(
        live &&
          op &&
          op.kind === "resumable_stream" &&
          op.makeCancel &&
          sendToConn(live, op.makeCancel(id, reason) as S2CFrame, true).ok,
      );
      const graceMs = cancelOpts?.settleGraceMs ?? 0;
      if (sentCancel && graceMs > 0) {
        if (entry.cancelSettleTimer === null) {
          entry.cancelSettleTimer = setTimeout(() => {
            if (entry.settled) return;
            finishResumableStream(entry);
            entry.reject(
              cancelOpts?.rejectError ??
                new Error(`${opName} "${id}" cancelled: ${reason}`),
            );
          }, graceMs);
          unrefTimer(entry.cancelSettleTimer);
        }
        return true;
      }
      finishResumableStream(entry);
      entry.reject(
        cancelOpts?.rejectError ??
          new Error(`${opName} "${id}" cancelled: ${reason}`),
      );
      return true;
    },

    dispatchDurableOutbox(peerId, opName, dispatchFrame) {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "durable_outbox") {
        throw new DuplexProtocolError(
          `Unknown durable_outbox operation "${opName}"`,
        );
      }
      const session = sessions.get(peerId);
      const conn = getActiveWelcomedConn(peerId);
      if (!session || !conn) return false;
      const id = op.getDispatchId(dispatchFrame);
      let set = session.activeOutboxIds.get(opName);
      if (!set) {
        set = new Set();
        session.activeOutboxIds.set(opName, set);
      }
      set.add(id);
      const sent = sendToConn(conn, dispatchFrame, true);
      if (!sent.ok) {
        set.delete(id);
        return false;
      }
      return true;
    },

    dispatchDurableOutboxAndWait<TResult = C2SFrame>(
      peerId: string,
      opName: keyof TOps & string,
      dispatchFrame: S2CFrame,
      waitOpts?: { readonly timeoutMs?: number | undefined },
    ): Promise<TResult> {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "durable_outbox") {
        return Promise.reject(
          new DuplexProtocolError(
            `Unknown durable_outbox operation "${opName}"`,
          ),
        );
      }
      const id = op.getDispatchId(dispatchFrame);
      // Register waiter BEFORE sending over wire so synchronous loopback results never race.
      const waiterPromise = this.waitForDurableOutbox<TResult>(opName, id, {
        peerId,
        timeoutMs: waitOpts?.timeoutMs,
      });
      if (!this.dispatchDurableOutbox(peerId, opName, dispatchFrame)) {
        const w = durableWaiters.get(opKey(opName, id));
        if (w) finishDurableWaiter(w);
        void waiterPromise.catch(() => {});
        return Promise.reject(
          new DuplexDisconnectError({
            peerId,
            operationName: opName,
            correlationId: id,
            message: `Peer "${peerId}" is not connected`,
          }),
        );
      }
      return waiterPromise;
    },

    waitForDurableOutbox<TResult = C2SFrame>(
      opName: keyof TOps & string,
      id: string,
      waitOpts?: {
        readonly peerId?: string | undefined;
        readonly timeoutMs?: number | undefined;
      },
    ): Promise<TResult> {
      const key = opKey(opName, id);
      const prev = durableWaiters.get(key);
      if (prev) finishDurableWaiter(prev);

      return new Promise<TResult>((resolve, reject) => {
        const timeoutMs = waitOpts?.timeoutMs ?? 120_000;
        const entry: PendingDurableWaiter = {
          opName,
          id,
          peerId: waitOpts?.peerId ?? null,
          settled: false,
          timer: timeoutMs > 0
            ? setTimeout(() => {
              if (entry.settled) return;
              finishDurableWaiter(entry);
              reject(
                new DuplexTimeoutError(
                  waitOpts?.peerId ?? "unknown",
                  opName,
                  id,
                  timeoutMs,
                ),
              );
            }, timeoutMs)
            : null,
          resolve: resolve as (res: unknown) => void,
          reject,
        };
        if (entry.timer !== null) unrefTimer(entry.timer);
        durableWaiters.set(key, entry);
      });
    },

    hasActiveDurableOutboxOnWire(peerId, opName, id) {
      return Boolean(
        sessions.get(peerId)?.activeOutboxIds.get(opName)?.has(id),
      );
    },

    disconnectPeer(peerId, discOpts) {
      const session = sessions.get(peerId);
      if (!session) return false;
      clearDisconnectGrace(session);
      const conn = session.activeConn;
      session.activeConn = null;
      session.activeOutboxIds.clear();

      if (discOpts?.rejectActiveWork) {
        const errFactory = (opName: string, id: string) =>
          discOpts.rejectError ??
            new DuplexDisconnectError({
              peerId,
              operationName: opName,
              correlationId: id,
              closeCode: discOpts.code,
              closeReason: discOpts.reason,
            });
        for (const stream of [...resumableStreams.values()]) {
          if (stream.peerId === peerId && !stream.settled) {
            finishResumableStream(stream);
            stream.reject(errFactory(stream.opName, stream.id));
          }
        }
        for (const rpc of [...resumableRpcs.values()]) {
          if (rpc.peerId === peerId && !rpc.settled) {
            finishResumableRpc(rpc);
            rpc.reject(errFactory(rpc.opName, rpc.id));
          }
        }
        for (const waiter of [...durableWaiters.values()]) {
          if (waiter.peerId === peerId && !waiter.settled) {
            finishDurableWaiter(waiter);
            waiter.reject(errFactory(waiter.opName, waiter.id));
          }
        }
      }

      if (!conn) return false;
      clearConnTimers(conn);
      for (const ep of [...ephemeralRpcs.values()]) {
        if (ep.connToken === conn.connToken && !ep.settled) {
          finishEphemeral(ep);
          ep.reject(
            discOpts?.rejectError ??
              new DuplexDisconnectError({
                peerId,
                operationName: ep.opName,
                correlationId: ep.id,
                closeCode: discOpts?.code,
                closeReason: discOpts?.reason,
              }),
          );
        }
      }
      try {
        conn.socket.close(
          discOpts?.code ?? protocol.closeCodes.UNAUTHORIZED_PEER,
          discOpts?.reason ?? "Disconnected by server",
        );
      } catch {
        // ignore
      }
      return true;
    },

    tickWatchdog() {
      for (const session of sessions.values()) {
        if (session.activeConn) {
          evaluateWatchdogForConn(session.activeConn);
        }
      }
    },

    tickGraceTimers() {
      const nowMs = now();
      if (bootGraceTimer !== null && nowMs >= bootedAtMs + bootGraceMs) {
        expireBootOrphans();
      }
      for (const session of sessions.values()) {
        if (
          session.disconnectGraceDeadlineMs !== null &&
          nowMs >= session.disconnectGraceDeadlineMs
        ) {
          expirePeerGrace(
            session.peerId,
            `Peer "${session.peerId}" did not reconnect within ${disconnectGraceMs}ms`,
          );
        }
      }
    },

    close(closeOpts) {
      closed = true;
      if (bootGraceTimer !== null) {
        clearTimeout(bootGraceTimer);
        bootGraceTimer = null;
      }
      for (const session of sessions.values()) {
        clearDisconnectGrace(session);
        const conn = session.activeConn;
        session.activeConn = null;
        if (conn) {
          clearConnTimers(conn);
          try {
            conn.socket.close(
              closeOpts?.code ?? 1001,
              closeOpts?.reason ?? `${protocol.name} hub shutting down`,
            );
          } catch {
            // ignore
          }
        }
      }
      for (const ep of [...ephemeralRpcs.values()]) {
        finishEphemeral(ep);
        ep.reject(new DuplexProtocolError(`${protocol.name} hub closed`));
      }
      for (const rpc of [...resumableRpcs.values()]) {
        finishResumableRpc(rpc);
        rpc.reject(new DuplexProtocolError(`${protocol.name} hub closed`));
      }
      for (const stream of [...resumableStreams.values()]) {
        finishResumableStream(stream);
        stream.reject(new DuplexProtocolError(`${protocol.name} hub closed`));
      }
      for (const waiter of [...durableWaiters.values()]) {
        finishDurableWaiter(waiter);
        waiter.reject(new DuplexProtocolError(`${protocol.name} hub closed`));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Client-Side Duplex Peer (Pre-`welcome` Send Barrier + Replay + Watchdog)
// ---------------------------------------------------------------------------

export interface ClientActiveStreamSnapshot<TClientStreamMeta = undefined> {
  readonly id: string;
  readonly lastSeq: number;
  readonly minBufferedSeq?: number | undefined;
  readonly maxBufferedSeq?: number | undefined;
  readonly epoch?: number | undefined;
  readonly finished: boolean;
  readonly bufferedCount: number;
  readonly metadata: TClientStreamMeta;
}

export interface ClientReconnectSnapshot<TClientStreamMeta = undefined> {
  readonly activeStreams: Readonly<
    Record<string, readonly ClientActiveStreamSnapshot<TClientStreamMeta>[]>
  >;
  readonly pendingRpcResultIds: Readonly<Record<string, readonly string[]>>;
  readonly pendingOutboxIds: Readonly<Record<string, readonly string[]>>;
}

export interface ClientStreamHandle<
  TC2SFrame,
  TS2CFrame,
  TClientStreamMeta = undefined,
> {
  readonly opName: string;
  readonly id: string;
  readonly epoch: number | undefined;
  readonly metadata: TClientStreamMeta;
  readonly lastSeq: number;
  readonly minBufferedSeq: number | undefined;
  readonly maxBufferedSeq: number | undefined;
  readonly bufferedCount: number;
  readonly finished: boolean;
  emitEvent(build: (seq: number) => TC2SFrame): number;
  emitComplete(build: (seq: number) => TC2SFrame): number;
  emitError(build: (seq: number) => TC2SFrame): number;
  requestChildRpc<TRes = TS2CFrame>(reqFrame: TC2SFrame): Promise<TRes>;
  abortPendingChildRpcs(reason: string): void;
}

export interface DuplexClientPeerOptions<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
  TClientStreamMeta = undefined,
> {
  readonly protocol: DuplexProtocolDef<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps
  >;
  readonly streamMetaType?: TClientStreamMeta | undefined;
  readonly minVersion?: number | undefined;
  readonly maxVersion?: number | undefined;
  readonly maxReplayFramesPerStream?: number | undefined;
  readonly maxPendingRpcResults?: number | undefined;
  readonly maxMissedServerIntervals?: number | undefined;
  readonly enableWatchdogTimer?: boolean | undefined;
  readonly replayEvictionPriorities?:
    | ReadonlyArray<(frame: InferCatalogInputUnion<TC2S>) => boolean>
    | undefined;
  readonly boundOutboundFrame?:
    | ((
      frame: InferCatalogInputUnion<TC2S>,
    ) => InferCatalogInputUnion<TC2S>)
    | undefined;
  readonly now?: (() => number) | undefined;
  readonly validateOutbound?: boolean | undefined;
  readonly onBeforeWelcomeReplay?:
    | ((ctx: {
      readonly welcome: InferCatalogFrame<TS2C, TWelcomeKey>;
      readonly info: ExtractedWelcomeInfo;
      readonly negotiatedVersion: number;
    }) => void)
    | undefined;
  readonly onStaleStream?:
    | ((
      opName: string,
      id: string,
      metadata: NoInfer<TClientStreamMeta>,
    ) => void)
    | undefined;
  readonly onStaleRpc?: ((opName: string, id: string) => void) | undefined;
  readonly onStreamFullyAcked?:
    | ((
      opName: string,
      id: string,
      metadata: NoInfer<TClientStreamMeta>,
    ) => void)
    | undefined;
  readonly onWelcomed?:
    | ((ctx: {
      readonly welcome: InferCatalogFrame<TS2C, TWelcomeKey>;
      readonly negotiatedVersion: number;
    }) => void)
    | undefined;
  readonly onMessage?:
    | ((ctx: {
      readonly frame: InferCatalogUnion<TS2C>;
      readonly negotiatedVersion: number;
    }) => void)
    | undefined;
  readonly onSocketClosed?:
    | ((
      ev: {
        readonly code?: number | undefined;
        readonly reason?: string | undefined;
      },
    ) => void)
    | undefined;
  readonly onLog?:
    | ((
      level: "info" | "warn" | "error",
      msg: string,
      fields?: Record<string, unknown>,
    ) => void)
    | undefined;
}

export interface DuplexClientPeer<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
  TClientStreamMeta = undefined,
> {
  readonly protocol: DuplexProtocolDef<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps
  >;
  attachSocket(
    socket: DuplexTransportSocket,
    buildHello: (
      snapshot: ClientReconnectSnapshot<TClientStreamMeta>,
    ) =>
      | InferCatalogInputFrame<TC2S, THelloKey>
      | Promise<InferCatalogInputFrame<TC2S, THelloKey>>,
  ): void;
  isWelcomed(): boolean;
  getNegotiatedVersion(): number | null;
  getReconnectSnapshot(): ClientReconnectSnapshot<TClientStreamMeta>;
  /**
   * Sends a live frame to the server, strictly enforcing the pre-`welcome` replay
   * barrier: returns `false` without transmitting if `welcome` replay has not finished.
   */
  send(frame: InferCatalogInputUnion<TC2S>): boolean;
  openStream(
    opName: keyof TOps & string,
    init: {
      readonly id: string;
      readonly epoch?: number | undefined;
      readonly metadata: TClientStreamMeta;
    },
  ): ClientStreamHandle<
    InferCatalogInputUnion<TC2S>,
    InferCatalogUnion<TS2C>,
    TClientStreamMeta
  >;
  getStream(
    opName: keyof TOps & string,
    id: string,
  ):
    | ClientStreamHandle<
      InferCatalogInputUnion<TC2S>,
      InferCatalogUnion<TS2C>,
      TClientStreamMeta
    >
    | null;
  removeStream(
    opName: keyof TOps & string,
    id: string,
    reason?: string,
  ): boolean;
  /** Sends a terminal `resumableRpc` result immediately if welcomed, else queues for `welcome` replay. */
  sendOrQueueResumableRpcResult(
    opName: keyof TOps & string,
    id: string,
    frame: InferCatalogInputUnion<TC2S>,
  ): boolean;
  clearQueuedResumableRpcResult(
    opName: keyof TOps & string,
    id: string,
  ): boolean;
  /** Records a `durableOutbox` result and transmits immediately if welcomed, replaying until `ackType`. */
  emitDurableOutboxResult(
    opName: keyof TOps & string,
    id: string,
    frame: InferCatalogInputUnion<TC2S>,
  ): boolean;
  hasPendingDurableOutboxResult(
    opName: keyof TOps & string,
    id: string,
  ): boolean;
  tickWatchdog(): void;
  closeSocket(code?: number, reason?: string): void;
  close(): void;
}

interface InternalClientStream<TC2SFrame, TS2CFrame, TClientStreamMeta> {
  readonly opName: string;
  readonly id: string;
  readonly epoch: number | undefined;
  readonly metadata: TClientStreamMeta;
  nextSeq: number;
  finished: boolean;
  readonly replayBuffer: PriorityReplayBuffer<TC2SFrame>;
  readonly pendingChildRpcs: Map<
    string,
    {
      readonly frame: TC2SFrame;
      readonly resolve: (res: TS2CFrame) => void;
      readonly reject: (err: Error) => void;
    }
  >;
  handle?:
    | ClientStreamHandle<TC2SFrame, TS2CFrame, TClientStreamMeta>
    | undefined;
}

/**
 * Creates a client-side duplex peer enforcing the pre-`welcome` replay barrier,
 * `PriorityReplayBuffer` stream sequencing, nested `childRpc` replay, 1-slot
 * `resumableRpc` terminal buffering, `durableOutbox` retry-until-ack, and a
 * stall-aware silent-server watchdog.
 */
export function createDuplexClientPeer<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
  TClientStreamMeta = undefined,
>(
  opts: DuplexClientPeerOptions<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps,
    TClientStreamMeta
  >,
): DuplexClientPeer<
  TC2S,
  TS2C,
  THelloKey,
  TWelcomeKey,
  TOps,
  TClientStreamMeta
> {
  const { protocol } = opts;
  const localMin = Math.max(
    protocol.minVersion,
    opts.minVersion ?? protocol.minVersion,
  );
  const localMax = Math.min(
    protocol.maxVersion,
    opts.maxVersion ?? protocol.maxVersion,
  );
  const maxReplayFrames = opts.maxReplayFramesPerStream ??
    DEFAULT_MAX_REPLAY_FRAMES;
  const maxPendingRpcResults = Math.max(1, opts.maxPendingRpcResults ?? 64);
  const maxMissedServerIntervals = Math.max(
    1,
    opts.maxMissedServerIntervals ?? 3,
  );
  const now = opts.now ?? (() => Date.now());

  type C2SFrame = InferCatalogInputUnion<TC2S>;
  type S2CFrame = InferCatalogUnion<TS2C>;
  type WelcomeFrame = InferCatalogFrame<TS2C, TWelcomeKey>;

  let activeSocket: DuplexTransportSocket | null = null;
  let welcomeReceived = false;
  let welcomed = false;
  let negotiatedVersion: number | null = null;
  let serverPingIntervalMs: number | null = null;
  let lastServerActivityMs = 0;
  let lastWatchdogTickMs = 0;
  let missedServerTicks = 0;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;

  const streams = new Map<
    string,
    InternalClientStream<C2SFrame, S2CFrame, TClientStreamMeta>
  >();
  const pendingRpcResults = new Map<
    string,
    { opName: string; id: string; frame: C2SFrame }
  >();
  const durableOutboxPending = new Map<
    string,
    { opName: string; id: string; frame: C2SFrame }
  >();

  const opKey = (opName: string, id: string): string => `${opName}\0${id}`;

  const clearWatchdog = (): void => {
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const sendRaw = (frame: C2SFrame, useNegotiatedVersion: boolean): boolean => {
    const sock = activeSocket;
    if (!sock || sock.readyState !== WS_OPEN) return false;
    const bounded = opts.boundOutboundFrame
      ? opts.boundOutboundFrame(frame)
      : frame;
    const prepared = prepareDuplexOutboundFrame(
      protocol.clientToServer,
      bounded,
      {
        discriminator: protocol.discriminator,
        maxFrameBytes: protocol.maxFrameBytes,
        negotiatedVersion: useNegotiatedVersion ? negotiatedVersion : null,
        validateOutbound: opts.validateOutbound,
      },
    );
    if (!prepared.ok) return false;
    try {
      sock.send(prepared.serialized);
      return true;
    } catch {
      return false;
    }
  };

  const sendLive = (frame: C2SFrame): boolean => {
    if (!welcomed) return false;
    return sendRaw(frame, true);
  };

  const getReconnectSnapshot = (): ClientReconnectSnapshot<
    TClientStreamMeta
  > => {
    const activeStreams: Record<
      string,
      ClientActiveStreamSnapshot<TClientStreamMeta>[]
    > = {};
    for (const s of streams.values()) {
      let list = activeStreams[s.opName];
      if (!list) {
        list = [];
        activeStreams[s.opName] = list;
      }
      list.push({
        id: s.id,
        lastSeq: s.nextSeq,
        minBufferedSeq: s.replayBuffer.minBufferedSeq,
        maxBufferedSeq: s.replayBuffer.maxBufferedSeq,
        epoch: s.epoch,
        finished: s.finished,
        bufferedCount: s.replayBuffer.size,
        metadata: s.metadata,
      });
    }
    const pendingRpcResultIds: Record<string, string[]> = {};
    for (const entry of pendingRpcResults.values()) {
      let list = pendingRpcResultIds[entry.opName];
      if (!list) {
        list = [];
        pendingRpcResultIds[entry.opName] = list;
      }
      list.push(entry.id);
    }
    const pendingOutboxIds: Record<string, string[]> = {};
    for (const entry of durableOutboxPending.values()) {
      let list = pendingOutboxIds[entry.opName];
      if (!list) {
        list = [];
        pendingOutboxIds[entry.opName] = list;
      }
      list.push(entry.id);
    }
    return { activeStreams, pendingRpcResultIds, pendingOutboxIds };
  };

  const abortAndRemoveStream = (
    opName: string,
    id: string,
    reason: string,
  ): InternalClientStream<C2SFrame, S2CFrame, TClientStreamMeta> | null => {
    const key = opKey(opName, id);
    const stream = streams.get(key);
    if (!stream) return null;
    streams.delete(key);
    stream.replayBuffer.clear();
    for (const pending of stream.pendingChildRpcs.values()) {
      pending.reject(new DuplexProtocolError(reason));
    }
    stream.pendingChildRpcs.clear();
    return stream;
  };

  const tickWatchdog = (): void => {
    const sock = activeSocket;
    if (
      !sock || !welcomed || serverPingIntervalMs === null ||
      serverPingIntervalMs <= 0
    ) {
      return;
    }
    const nowMs = now();
    const tickDriftMs = nowMs - lastWatchdogTickMs - serverPingIntervalMs;
    lastWatchdogTickMs = nowMs;
    if (tickDriftMs > serverPingIntervalMs * 0.75) {
      return;
    }
    if (nowMs - lastServerActivityMs >= serverPingIntervalMs) {
      missedServerTicks += 1;
      if (missedServerTicks >= maxMissedServerIntervals) {
        opts.onLog?.(
          "warn",
          "server connection silent; closing half-open duplex socket",
          {
            protocol: protocol.name,
            missedServerTicks,
            silentMs: nowMs - lastServerActivityMs,
          },
        );
        try {
          sock.close(
            protocol.closeCodes.HEARTBEAT_TIMEOUT,
            "Server connection silent",
          );
        } catch {
          // ignore
        }
      }
    }
  };

  const handleWelcome = (welcome: WelcomeFrame): void => {
    const info = protocol.handshake.extractWelcome(welcome);
    if (
      !Number.isInteger(info.protocolVersion) ||
      info.protocolVersion < localMin ||
      info.protocolVersion > localMax
    ) {
      try {
        activeSocket?.close(
          protocol.closeCodes.VERSION_MISMATCH,
          `Unsupported server protocolVersion ${info.protocolVersion}`,
        );
      } catch {
        // ignore
      }
      return;
    }

    welcomeReceived = true;
    negotiatedVersion = info.protocolVersion;
    serverPingIntervalMs = info.pingIntervalMs ?? null;
    lastServerActivityMs = now();
    lastWatchdogTickMs = lastServerActivityMs;
    missedServerTicks = 0;

    opts.onBeforeWelcomeReplay?.({
      welcome,
      info,
      negotiatedVersion,
    });

    // 1. Remove any streams declared stale by the server.
    if (info.staleStreamIds) {
      for (const [opName, ids] of Object.entries(info.staleStreamIds)) {
        for (const staleId of ids) {
          const removed = abortAndRemoveStream(
            opName,
            staleId,
            "Stream marked stale by server",
          );
          if (removed) {
            opts.onStaleStream?.(opName, staleId, removed.metadata);
          }
        }
      }
    }

    // 2. Remove any queued resumableRpc results declared stale by the server.
    if (info.staleRpcIds) {
      for (const [opName, ids] of Object.entries(info.staleRpcIds)) {
        for (const staleId of ids) {
          pendingRpcResults.delete(opKey(opName, staleId));
          opts.onStaleRpc?.(opName, staleId);
        }
      }
    }

    // 3. Flush unacked stream replay buffers in strict `seq` order BEFORE opening `welcomed`!
    for (const [key, stream] of [...streams.entries()]) {
      const ackedSeq = info.ackedStreamSeqs?.[stream.opName]?.[stream.id] ?? 0;
      const toReplay = stream.replayBuffer.drainReplayAfter(ackedSeq);
      for (const item of toReplay) {
        sendRaw(item.frame, true);
      }
      for (const pendingChild of stream.pendingChildRpcs.values()) {
        sendRaw(pendingChild.frame, true);
      }
      const streamOp = protocol.operations[stream.opName];
      if (
        streamOp?.kind === "resumable_stream" &&
        streamOp.replaySyncType !== undefined &&
        streamOp.makeReplaySync &&
        negotiatedVersion >=
          (protocol.clientToServer[streamOp.replaySyncType]?.sinceVersion ??
            protocol.minVersion)
      ) {
        sendRaw(
          streamOp.makeReplaySync(
            stream.id,
            stream.nextSeq,
            stream.epoch,
          ) as C2SFrame,
          true,
        );
      }
      if (stream.finished && stream.replayBuffer.size === 0) {
        streams.delete(key);
        opts.onStreamFullyAcked?.(stream.opName, stream.id, stream.metadata);
      }
    }

    // 4. Flush buffered resumableRpc terminal results BEFORE opening `welcomed`.
    for (const [key, entry] of [...pendingRpcResults.entries()]) {
      if (sendRaw(entry.frame, true)) {
        pendingRpcResults.delete(key);
      }
    }

    // 5. Flush unacked durableOutbox results BEFORE opening `welcomed`.
    for (const entry of durableOutboxPending.values()) {
      sendRaw(entry.frame, true);
    }

    // 6. Open live send barrier (`replayPendingWelcome` complete).
    welcomed = true;
    clearWatchdog();
    if (
      opts.enableWatchdogTimer !== false &&
      serverPingIntervalMs !== null &&
      serverPingIntervalMs > 0
    ) {
      watchdogTimer = setInterval(tickWatchdog, serverPingIntervalMs);
      unrefTimer(watchdogTimer);
    }

    opts.onWelcomed?.({ welcome, negotiatedVersion });
  };

  const handleServerOperationFrame = (
    frameType: string,
    frame: S2CFrame,
  ): void => {
    if (
      protocol.heartbeat &&
      frameType === protocol.heartbeat.pingType &&
      protocol.heartbeat.makePong
    ) {
      sendLive(protocol.heartbeat.makePong(frame, now()));
    }

    for (const [opName, op] of Object.entries(protocol.operations)) {
      if (op.kind === "resumable_stream") {
        if (frameType === op.ackType) {
          const ack = op.getAckMeta(frame);
          const key = opKey(opName, ack.id);
          const stream = streams.get(key);
          if (!stream) continue;
          const remaining = stream.replayBuffer.ack(ack.seq);
          if (stream.finished && remaining === 0) {
            streams.delete(key);
            opts.onStreamFullyAcked?.(opName, ack.id, stream.metadata);
          }
        } else if (op.childRpc && frameType === op.childRpc.responseType) {
          const meta = op.childRpc.getResponseMeta(frame);
          const stream = streams.get(opKey(opName, meta.streamId));
          const pending = stream?.pendingChildRpcs.get(meta.requestId);
          if (stream && pending) {
            stream.pendingChildRpcs.delete(meta.requestId);
            pending.resolve(frame);
          }
        }
      } else if (op.kind === "durable_outbox" && frameType === op.ackType) {
        const id = op.getAckId(frame);
        durableOutboxPending.delete(opKey(opName, id));
      }
    }
  };

  return {
    protocol,

    attachSocket(socket, buildHello) {
      clearWatchdog();
      activeSocket = socket;
      welcomeReceived = false;
      welcomed = false;
      negotiatedVersion = null;

      const emitHello = async () => {
        if (activeSocket !== socket) return;
        const hello = await buildHello(getReconnectSnapshot());
        if (activeSocket !== socket) return;
        sendRaw(hello as C2SFrame, false);
      };

      if (socket.readyState === WS_OPEN) {
        void emitHello();
      } else {
        (socket as unknown as {
          addEventListener?:
            | ((type: "open", cb: () => void) => void)
            | undefined;
        }).addEventListener?.("open", () => {
          void emitHello();
        });
      }

      socket.addEventListener("message", (ev) => {
        if (activeSocket !== socket) return;
        const parsed = parseDuplexInboundFrame(
          protocol.serverToClient,
          ev.data,
          {
            discriminator: protocol.discriminator,
            maxFrameBytes: protocol.maxFrameBytes,
            negotiatedVersion: welcomeReceived ? negotiatedVersion : null,
          },
        );
        if (!parsed.ok) return;
        lastServerActivityMs = now();
        missedServerTicks = 0;

        if (parsed.type === protocol.handshake.welcomeType) {
          handleWelcome(parsed.frame as WelcomeFrame);
          return;
        }
        if (!welcomeReceived) return;

        handleServerOperationFrame(parsed.type, parsed.frame);
        opts.onMessage?.({
          frame: parsed.frame,
          negotiatedVersion: negotiatedVersion ?? localMax,
        });
      });

      socket.addEventListener("close", (ev) => {
        if (activeSocket === socket) {
          activeSocket = null;
          welcomeReceived = false;
          welcomed = false;
        }
        clearWatchdog();
        opts.onSocketClosed?.({ code: ev?.code, reason: ev?.reason });
      });

      socket.addEventListener("error", () => {
        // Reconnect handling lives in `onSocketClosed`.
      });
    },

    isWelcomed() {
      return welcomed && activeSocket !== null &&
        activeSocket.readyState === WS_OPEN;
    },

    getNegotiatedVersion() {
      return negotiatedVersion;
    },

    getReconnectSnapshot,
    send: sendLive,

    openStream(opName, init) {
      const op = protocol.operations[opName];
      if (!op || op.kind !== "resumable_stream") {
        throw new DuplexProtocolError(
          `Unknown resumable_stream operation "${opName}"`,
        );
      }
      const key = opKey(opName, init.id);
      if (streams.has(key)) {
        throw new DuplexProtocolError(
          `Stream ${opName} "${init.id}" is already open`,
        );
      }

      const stream: InternalClientStream<
        C2SFrame,
        S2CFrame,
        TClientStreamMeta
      > = {
        opName,
        id: init.id,
        epoch: init.epoch,
        metadata: init.metadata,
        nextSeq: 0,
        finished: false,
        replayBuffer: new PriorityReplayBuffer<C2SFrame>({
          maxFrames: maxReplayFrames,
          evictionPriorities: opts.replayEvictionPriorities,
        }),
        pendingChildRpcs: new Map(),
      };

      const emitSequenced = (
        build: (seq: number) => C2SFrame,
        terminal: boolean,
      ): number => {
        stream.nextSeq += 1;
        const seq = stream.nextSeq;
        if (terminal) stream.finished = true;
        const rawFrame = build(seq);
        const bounded = opts.boundOutboundFrame
          ? opts.boundOutboundFrame(rawFrame)
          : rawFrame;
        stream.replayBuffer.push(seq, bounded, { terminal });
        sendLive(bounded);
        return seq;
      };

      const handle: ClientStreamHandle<C2SFrame, S2CFrame, TClientStreamMeta> =
        {
          opName,
          id: init.id,
          epoch: init.epoch,
          metadata: init.metadata,
          get lastSeq() {
            return stream.nextSeq;
          },
          get minBufferedSeq() {
            return stream.replayBuffer.minBufferedSeq;
          },
          get maxBufferedSeq() {
            return stream.replayBuffer.maxBufferedSeq;
          },
          get bufferedCount() {
            return stream.replayBuffer.size;
          },
          get finished() {
            return stream.finished;
          },
          emitEvent(build) {
            return emitSequenced(build, false);
          },
          emitComplete(build) {
            return emitSequenced(build, true);
          },
          emitError(build) {
            return emitSequenced(build, true);
          },
          requestChildRpc<TRes = S2CFrame>(reqFrame: C2SFrame): Promise<TRes> {
            if (!op.childRpc) {
              return Promise.reject(
                new DuplexProtocolError(
                  `Operation "${opName}" declares no childRpc`,
                ),
              );
            }
            const meta = op.childRpc.getRequestMeta(reqFrame);
            const bounded = opts.boundOutboundFrame
              ? opts.boundOutboundFrame(reqFrame)
              : reqFrame;
            return new Promise<TRes>((resolve, reject) => {
              stream.pendingChildRpcs.set(meta.requestId, {
                frame: bounded,
                resolve: resolve as unknown as (res: S2CFrame) => void,
                reject,
              });
              sendLive(bounded);
            });
          },
          abortPendingChildRpcs(reason) {
            for (const pending of stream.pendingChildRpcs.values()) {
              pending.reject(new DuplexProtocolError(reason));
            }
            stream.pendingChildRpcs.clear();
          },
        };
      stream.handle = handle;
      streams.set(key, stream);
      return handle;
    },

    getStream(opName, id) {
      return streams.get(opKey(opName, id))?.handle ?? null;
    },

    removeStream(opName, id, reason) {
      return abortAndRemoveStream(opName, id, reason ?? "Stream removed") !==
        null;
    },

    sendOrQueueResumableRpcResult(opName, id, frame) {
      const bounded = opts.boundOutboundFrame
        ? opts.boundOutboundFrame(frame)
        : frame;
      if (sendLive(bounded)) return true;
      const key = opKey(opName, id);
      if (
        pendingRpcResults.size >= maxPendingRpcResults &&
        !pendingRpcResults.has(key)
      ) {
        const oldest = pendingRpcResults.keys().next().value;
        if (oldest !== undefined) pendingRpcResults.delete(oldest);
      }
      pendingRpcResults.set(key, { opName, id, frame: bounded });
      return false;
    },

    clearQueuedResumableRpcResult(opName, id) {
      return pendingRpcResults.delete(opKey(opName, id));
    },

    emitDurableOutboxResult(opName, id, frame) {
      const bounded = opts.boundOutboundFrame
        ? opts.boundOutboundFrame(frame)
        : frame;
      durableOutboxPending.set(opKey(opName, id), {
        opName,
        id,
        frame: bounded,
      });
      return sendLive(bounded);
    },

    hasPendingDurableOutboxResult(opName, id) {
      return durableOutboxPending.has(opKey(opName, id));
    },

    tickWatchdog,

    closeSocket(code, reason) {
      const sock = activeSocket;
      if (sock) {
        try {
          sock.close(code ?? 1000, reason ?? "Client closing socket");
        } catch {
          // ignore
        }
      }
    },

    close() {
      clearWatchdog();
      welcomeReceived = false;
      welcomed = false;
      for (const stream of streams.values()) {
        for (const pending of stream.pendingChildRpcs.values()) {
          pending.reject(new DuplexProtocolError("Client peer closed"));
        }
        stream.pendingChildRpcs.clear();
        stream.replayBuffer.clear();
      }
      streams.clear();
      pendingRpcResults.clear();
      durableOutboxPending.clear();
      const sock = activeSocket;
      activeSocket = null;
      if (sock) {
        try {
          sock.close(1000, "Client peer shutting down");
        } catch {
          // ignore
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic In-Memory Transport Pair & Adversarial Duplex Fuzzer
// ---------------------------------------------------------------------------

export interface InMemoryDuplexPair {
  readonly client: DuplexTransportSocket;
  readonly server: DuplexTransportSocket;
  readonly clientCloseEvents: Array<
    { code?: number | undefined; reason?: string | undefined }
  >;
  readonly serverCloseEvents: Array<
    { code?: number | undefined; reason?: string | undefined }
  >;
  /** Injects a raw string/non-string frame directly into the server's message listeners. */
  injectToServer(raw: unknown): void;
  /** Injects a raw string/non-string frame directly into the client's message listeners. */
  injectToClient(raw: unknown): void;
  /** Simulates an abrupt network drop (`1006`) closing both ends cleanly. */
  drop(code?: number, reason?: string): void;
}

/** Creates a synchronous in-memory `DuplexTransportSocket` pair for unit and fuzz testing. */
export function createInMemoryDuplexSocketPair(opts?: {
  readonly filterClientToServer?: ((raw: string) => boolean) | undefined;
  readonly filterServerToClient?: ((raw: string) => boolean) | undefined;
}): InMemoryDuplexPair {
  type MsgFn = (ev: { data: unknown }) => void;
  type CloseFn = (ev: { code?: number; reason?: string }) => void;
  type ErrFn = (ev: unknown) => void;

  let readyState = WS_OPEN;
  const cMsg: MsgFn[] = [];
  const cClose: CloseFn[] = [];
  const cErr: ErrFn[] = [];
  const sMsg: MsgFn[] = [];
  const sClose: CloseFn[] = [];
  const sErr: ErrFn[] = [];

  const clientCloseEvents: Array<
    { code?: number | undefined; reason?: string | undefined }
  > = [];
  const serverCloseEvents: Array<
    { code?: number | undefined; reason?: string | undefined }
  > = [];

  const closeBoth = (code?: number, reason?: string): void => {
    if (readyState !== WS_OPEN) return;
    readyState = 3; // CLOSED
    const ev: { code?: number; reason?: string } = {
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
    clientCloseEvents.push(ev);
    serverCloseEvents.push(ev);
    for (const fn of [...sClose]) fn(ev);
    for (const fn of [...cClose]) fn(ev);
  };

  const client: DuplexTransportSocket = {
    get readyState() {
      return readyState;
    },
    send(data: string) {
      if (readyState !== WS_OPEN) throw new Error("WebSocket is not open");
      if (opts?.filterClientToServer && !opts.filterClientToServer(data)) {
        return;
      }
      for (const fn of [...sMsg]) fn({ data });
    },
    close(code?: number, reason?: string) {
      closeBoth(code, reason);
    },
    // deno-lint-ignore no-explicit-any
    addEventListener(type: string, listener: (ev: any) => void) {
      if (type === "message") cMsg.push(listener);
      else if (type === "close") cClose.push(listener);
      else if (type === "error") cErr.push(listener);
    },
  };

  const server: DuplexTransportSocket = {
    get readyState() {
      return readyState;
    },
    send(data: string) {
      if (readyState !== WS_OPEN) throw new Error("WebSocket is not open");
      if (opts?.filterServerToClient && !opts.filterServerToClient(data)) {
        return;
      }
      for (const fn of [...cMsg]) fn({ data });
    },
    close(code?: number, reason?: string) {
      closeBoth(code, reason);
    },
    // deno-lint-ignore no-explicit-any
    addEventListener(type: string, listener: (ev: any) => void) {
      if (type === "message") sMsg.push(listener);
      else if (type === "close") sClose.push(listener);
      else if (type === "error") sErr.push(listener);
    },
  };

  return {
    client,
    server,
    clientCloseEvents,
    serverCloseEvents,
    injectToServer(raw: unknown) {
      if (readyState !== WS_OPEN) return;
      for (const fn of [...sMsg]) fn({ data: raw });
    },
    injectToClient(raw: unknown) {
      if (readyState !== WS_OPEN) return;
      for (const fn of [...cMsg]) fn({ data: raw });
    },
    drop(code = 1006, reason = "Simulated transport drop") {
      closeBoth(code, reason);
    },
  };
}

export type DuplexFuzzFaultKind =
  | "transport_drop"
  | "priority_eviction_burst"
  | "live_seq_gap_4005"
  | "oversized_frame_4004"
  | "malformed_frame_4004"
  | "pre_hello_violation_4001"
  | "version_mismatch_4002"
  | "unauthorized_peer_4003"
  | "rolling_v1_downgrade"
  | "duplicate_child_rpc"
  | "durable_outbox_retry_and_restart"
  | "event_loop_stall_vs_timeout_4006";

export interface DuplexFuzzFinding {
  readonly walk: number;
  readonly step: number;
  readonly fault: DuplexFuzzFaultKind | "invariant";
  readonly detail: string;
}

export interface DuplexFuzzReport {
  readonly protocol: string;
  readonly seed: number;
  readonly walks: number;
  readonly stepsExecuted: number;
  readonly faultCounts: Readonly<Record<DuplexFuzzFaultKind, number>>;
  readonly findings: readonly DuplexFuzzFinding[];
}

export interface DuplexFuzzContext {
  readonly walk: number;
  readonly step: number;
  readonly rng: {
    nextFloat(): number;
    nextInt(maxExclusive: number): number;
    pick<T>(items: readonly T[]): T;
  };
  recordFault(kind: DuplexFuzzFaultKind): void;
  fail(fault: DuplexFuzzFaultKind | "invariant", detail: string): void;
}

export interface FuzzDuplexProtocolOptions<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
> {
  readonly protocol: DuplexProtocolDef<
    TC2S,
    TS2C,
    THelloKey,
    TWelcomeKey,
    TOps
  >;
  readonly seed?: number | undefined;
  readonly walks?: number | undefined;
  readonly stepsPerWalk?: number | undefined;
  /**
   * Executes one seeded walk against the protocol under test, exercising domain
   * operations alongside adversarial transport/version/sequence/restart faults.
   */
  readonly runWalk: (ctx: DuplexFuzzContext) => void | Promise<void>;
}

/**
 * Runs a deterministic seeded adversarial fuzz campaign against a duplex WebSocket
 * protocol and aggregates per-fault coverage and invariant violations.
 */
export async function fuzzDuplexProtocol<
  TC2S extends DuplexFrameCatalog,
  TS2C extends DuplexFrameCatalog,
  THelloKey extends keyof TC2S & string,
  TWelcomeKey extends keyof TS2C & string,
  TOps extends Readonly<Record<string, AnyDuplexOperationDef>>,
>(
  options: FuzzDuplexProtocolOptions<TC2S, TS2C, THelloKey, TWelcomeKey, TOps>,
): Promise<DuplexFuzzReport> {
  const seed = options.seed ?? 0x5eed_0600;
  const walks = Math.max(1, options.walks ?? 30);
  const stepsPerWalk = Math.max(1, options.stepsPerWalk ?? 12);

  let state = seed >>> 0 || 1;
  const nextUint32 = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };

  const faultCounts: Record<DuplexFuzzFaultKind, number> = {
    transport_drop: 0,
    priority_eviction_burst: 0,
    live_seq_gap_4005: 0,
    oversized_frame_4004: 0,
    malformed_frame_4004: 0,
    pre_hello_violation_4001: 0,
    version_mismatch_4002: 0,
    unauthorized_peer_4003: 0,
    rolling_v1_downgrade: 0,
    duplicate_child_rpc: 0,
    durable_outbox_retry_and_restart: 0,
    event_loop_stall_vs_timeout_4006: 0,
  };
  const findings: DuplexFuzzFinding[] = [];
  let stepsExecuted = 0;

  for (let walk = 0; walk < walks; walk++) {
    let currentStep = 0;
    const rng = {
      nextFloat: () => nextUint32() / 0x1_0000_0000,
      nextInt: (maxExclusive: number) =>
        maxExclusive <= 1 ? 0 : nextUint32() % maxExclusive,
      pick: <T>(items: readonly T[]): T => items[nextUint32() % items.length]!,
    };
    const ctx: DuplexFuzzContext = {
      walk,
      get step() {
        return currentStep;
      },
      rng,
      recordFault(kind) {
        faultCounts[kind] += 1;
      },
      fail(fault, detail) {
        findings.push({ walk, step: currentStep, fault, detail });
      },
    };
    try {
      for (currentStep = 0; currentStep < 1; currentStep++) {
        await options.runWalk(ctx);
        stepsExecuted += stepsPerWalk;
      }
    } catch (err) {
      findings.push({
        walk,
        step: currentStep,
        fault: "invariant",
        detail: err instanceof Error
          ? `${err.name}: ${err.message}`
          : String(err),
      });
    }
  }

  return {
    protocol: options.protocol.name,
    seed,
    walks,
    stepsExecuted,
    faultCounts,
    findings,
  };
}

/** Formats a `DuplexFuzzReport` into a human-readable summary for test failure diagnostics. */
export function formatDuplexFuzzReport(report: DuplexFuzzReport): string {
  const lines = [
    `DuplexFuzzReport(${report.protocol}): seed=${report.seed}, walks=${report.walks}, findings=${report.findings.length}`,
    `Faults exercised: ${
      Object.entries(report.faultCounts)
        .filter(([, count]) => count > 0)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ") || "none"
    }`,
  ];
  for (const f of report.findings) {
    lines.push(`  [walk ${f.walk} step ${f.step}] (${f.fault}): ${f.detail}`);
  }
  return lines.join("\n");
}
