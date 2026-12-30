/**
 * Versioned, Multiplexed Duplex WebSocket Protocol Engine.
 *
 * Re-exports the `src/protocol/duplex/` modules:
 * - `duplex/kernel_generated.ts` (verified Lean `DuplexKernel`, zero imports)
 * - `duplex/types.ts`, `duplex/errors.ts` (types, close codes, errors)
 * - `duplex/dsl.ts`, `duplex/wire.ts`, `duplex/replay.ts` (protocol DSL, untrusted wire framing, replay buffer)
 * - `duplex/hub.ts`, `duplex/peer.ts`, `duplex/transport.ts` (WebSocket/timer runtime shells)
 *
 * Pure TypeScript + Zod v4: zero `Deno.*`, `node:fs`, or `node:buffer` imports.
 *
 * @module
 */

export {
  DEFAULT_MAX_DUPLEX_FRAME_BYTES,
  DEFAULT_MAX_REPLAY_FRAMES,
  DUPLEX_CLOSE_CODES,
  WS_OPEN,
} from "./duplex/types.ts";
export type {
  AnyDuplexOperationDef,
  BufferedSeqFrame,
  ClientActiveStreamSnapshot,
  ClientReconnectSnapshot,
  ClientStreamHandle,
  DefineDuplexProtocolConfig,
  DuplexClientPeer,
  DuplexClientPeerOptions,
  DuplexCloseCodeMap,
  DuplexFieldVersionRule,
  DuplexFrameCatalog,
  DuplexFrameDef,
  DuplexInvalidGoldenExample,
  DuplexProtocolDef,
  DuplexServerHub,
  DuplexServerHubOptions,
  DuplexServerPeerView,
  DuplexTransportSocket,
  DurableOutboxOperationDef,
  EphemeralRpcOperationDef,
  ExtractedHelloInfo,
  ExtractedWelcomeInfo,
  HelloActiveStreamSummary,
  InferCatalogFrame,
  InferCatalogInputFrame,
  InferCatalogInputUnion,
  InferCatalogUnion,
  InMemoryDuplexPair,
  PriorityReplayBufferOptions,
  ResumableRpcOperationDef,
  ResumableStreamCallbacks,
  ResumableStreamOperationDef,
  StreamChildRpcDef,
  TrackedResumableStreamView,
  WelcomeBuildContext,
} from "./duplex/types.ts";

export {
  DuplexDisconnectError,
  DuplexFrameError,
  DuplexProtocolError,
  DuplexRemoteOperationError,
  DuplexTimeoutError,
  DuplexVersionError,
} from "./duplex/errors.ts";
export type { DuplexFrameFailureReason } from "./duplex/errors.ts";

export {
  defineDuplexProtocol,
  duplexMetaType,
  durableOutbox,
  ephemeralRpc,
  resumableRpc,
  resumableStream,
} from "./duplex/dsl.ts";

export {
  exceedsUtf8Bytes,
  negotiateDuplexVersion,
  parseDuplexInboundFrame,
  prepareDuplexOutboundFrame,
  utf8ByteLength,
} from "./duplex/wire.ts";
export type {
  InboundParseResult,
  OutboundPrepareResult,
} from "./duplex/wire.ts";

export { PriorityReplayBuffer } from "./duplex/replay.ts";
export { createDuplexServerHub } from "./duplex/hub.ts";
export { createDuplexClientPeer } from "./duplex/peer.ts";
export { createInMemoryDuplexSocketPair } from "./duplex/transport.ts";
