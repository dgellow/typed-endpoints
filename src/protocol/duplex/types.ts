/**
 * Domain types, close codes, transport interface, operation definitions,
 * and hub/peer contracts for duplex WebSocket protocols.
 *
 * @module
 */

import type { z, ZodType } from "zod";

/** Standard WebSocket `OPEN` readyState constant (`1`). */
export const WS_OPEN = 1;

/** IEEE-754 max safe integer (`2^53 - 1`), matching `DuplexKernel`'s `maxInt53`. */
export const MAX_SAFE_INT53 = 9_007_199_254_740_991;

/** Signed 32-bit timer ceiling (`2^31 - 1` ms) to prevent WHATWG/Node/Deno 1ms overflow. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Default maximum inbound/outbound control frame size in UTF-8 bytes (1 MiB). */
export const DEFAULT_MAX_DUPLEX_FRAME_BYTES = 1024 * 1024;

/** Default per-stream priority-evicting replay buffer capacity. */
export const DEFAULT_MAX_REPLAY_FRAMES = 5_000;

/** Default upper bound on cached child RPC requests per resumable stream. */
export const DEFAULT_MAX_CHILD_RPCS_PER_STREAM = 1_024;

/** Unref a Node/Deno timer handle when supported so idle timers do not pin the event loop. */
export function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref(): void }).unref();
  }
}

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
