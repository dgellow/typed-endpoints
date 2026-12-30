/**
 * Protocol Schema DSL
 *
 * A type-safe DSL for defining multi-step protocols with dependent types.
 *
 * Inspired by André Videla's Container Morphisms research:
 * @see https://arxiv.org/abs/2407.16713
 *
 * Key concepts:
 * - Container: (req : Type) × (res : req → Type)
 * - Sequential Product (>>): response of step N shapes request of step N+1
 * - Kleene Star (*): zero or more repetitions
 * - Coproduct (+): choice between alternatives
 *
 * ## Type System Limitations
 *
 * True sequential product (>>) requires Σ (dependent sum) where the type of the
 * second component depends on the VALUE of the first. TypeScript lacks dependent
 * types, so our implementation is a pragmatic approximation:
 *
 * **Compile-time**: We track which step NAMES have completed via TDone union type.
 * AvailableSteps<TSteps, TDone> determines which steps can be executed next.
 *
 * **Runtime**: The `request: (prev) => Schema` function (a "suspended continuation")
 * receives the actual response value and constructs a schema with z.literal(prev.code).
 * Zod validates that the literal matches at runtime.
 *
 * The coproduct (+) IS fully expressible since TypeScript unions are structural.
 * This asymmetry is inherent - we get dependent protocol behavior through runtime
 * validation, with compile-time enforcement limited to step ordering.
 *
 * @example
 * ```typescript
 * import { step, dependentStep, protocol } from "./protocol";
 * import { z } from "zod";
 *
 * const authorizeStep = step({
 *   name: "authorize",
 *   request: z.object({ client_id: z.string() }),
 *   response: z.object({ code: z.string() }),
 * });
 *
 * const exchangeStep = dependentStep({
 *   name: "exchange",
 *   // The step object: `prev` is typed from its response.
 *   dependsOn: authorizeStep,
 *   request: (prev) => z.object({
 *     code: z.literal(prev.code), // Enforced at runtime by the literal
 *   }),
 *   response: z.object({ access_token: z.string() }),
 * });
 *
 * const myProtocol = protocol({
 *   name: "OAuth",
 *   initial: "authorize",
 *   steps: { authorize: authorizeStep, exchange: exchangeStep },
 * });
 * ```
 *
 * @module
 */

// Core types
export type {
  AbandonStep,
  AnyComposition,
  AnyProtocolElement,
  AnyStep,
  Branch,
  Choice,
  DependentStep,
  MappedStep,
  Parallel,
  Protocol,
  ProtocolNode,
  Renewal,
  Repeat,
  RequestLocation,
  RequestLocations,
  Sequence,
  Step,
  StepName,
  StepOutcome,
  StepRequest,
  StepResponse,
  StepRoute,
} from "./types.ts";

// DSL functions
export {
  branch,
  buildDependencyGraph,
  choice,
  dependentStep,
  getStepDependencies,
  getStepNames,
  mappedStep,
  parallel,
  protocol,
  renewing,
  repeat,
  repeat1,
  revoking,
  sequence,
  step,
  topologicalSort,
  validateProtocol,
} from "./dsl.ts";

// DSL config types
export type {
  AcceptedBy,
  DependenciesKnown,
  DependentStepAfterConfig,
  DependentStepConfig,
  KeysOfUnion,
  MappedStepConfig,
  MappingError,
  MappingForRequest,
  MappingProblems,
  MappingsResolve,
  NamedByKey,
  PathValue,
  PrevAccepted,
  ProtocolConfig,
  ProtocolLike,
  RenewsKnown,
  RevokesKnown,
  StepConfig,
  StepRef,
  StepRefResponse,
  StepsOnly,
} from "./dsl.ts";

// Field mapping
export { fromStep, isFieldMapping, prefix } from "./mapping.ts";

// Field mapping types
export type { FieldMapping, MappingTransform } from "./mapping.ts";

// OAuth 2.0 example (for reference)
export {
  // Schemas
  AuthorizeRequestSchema,
  AuthorizeResponseSchema,
  // Steps
  authorizeStep,
  AuthorizeSuccessSchema,
  ExchangeResponseSchema,
  exchangeStep,
  // Protocol
  oauth2AuthCodeProtocol,
  OAuthErrorSchema,
  refreshStep,
  revokeStep,
  TokenErrorSchema,
  TokenResponseSchema,
} from "./oauth.ts";

// OAuth types
export type {
  AuthorizeRequest,
  AuthorizeResponse,
  ExchangeResponse,
  OAuth2Protocol,
  TokenResponse,
} from "./oauth.ts";

// Protocol client
export {
  completeRequest,
  createMockExecutor,
  createSession,
  present,
  ProtocolSession,
} from "./client.ts";

// Client types
export type {
  Abandonment,
  AlwaysRenewedBy,
  AvailableSteps,
  Child,
  DependencyOf,
  DoneAfter,
  DropSeen,
  ExecuteResult,
  ExecutionContext,
  Forwarded,
  HasPath,
  HasPathIn,
  IsAny,
  IsIndependent,
  MappingsHold,
  MappingSources,
  MockResponses,
  NeedsOf,
  NothingSeen,
  PrevOf,
  ReadyFor,
  RenewedSeen,
  RevokedBy,
  Seen,
  SeenAfter,
  SeenOf,
  SessionOptions,
  SessionState,
  SetSeen,
  StepExecutor,
  StepInput,
  UnionToIntersection,
  WithPath,
} from "./client.ts";

// Session errors
export {
  InvalidRequestError,
  InvalidResponseError,
  ProtocolError,
  SessionAbandonedError,
  SessionEndedError,
  SessionSpentError,
  StepNotAvailableError,
  StepRefusedError,
  UnknownStepError,
} from "./errors.ts";
export type { ValidationIssues } from "./errors.ts";

// Plans: running compositions
export { each, PlanError, runPlan } from "./plan.ts";
export type {
  After,
  AfterAll,
  AfterAny,
  AfterEach,
  AfterStep,
  BranchNotReady,
  BranchPlan,
  EachPlan,
  Forget,
  IndexOf,
  IsReady,
  Known,
  Meet,
  Narrow,
  NothingKnown,
  NotReady,
  OptionKey,
  PlanOf,
  Releasing,
  Renewed,
  RepeatPlan,
  ResultOf,
  RevokesIn,
  RunPlanOptions,
  SequencePlan,
} from "./plan.ts";

// Fuzzing: the calls a protocol forbids, sent to a server
export {
  FORBIDDEN_REASONS,
  formatFuzzReport,
  fuzzProtocol,
  YieldController,
} from "./fuzz.ts";
export type {
  ForbiddenReason,
  FuzzCall,
  FuzzFault,
  FuzzFinding,
  FuzzOptions,
  FuzzReport,
  ProbeCount,
  RequestContext,
} from "./fuzz.ts";

// OpenAPI extensions
export {
  addProtocolsToSpec,
  addProtocolToSpec,
  protocolToOpenApi,
} from "./openapi.ts";

// OpenAPI extension types
export type { XProtocol, XProtocolMapping, XProtocolStep } from "./openapi.ts";

// HTTP executor
export { createHttpExecutor, HttpError } from "./http.ts";

// HTTP executor types
export type { HttpExecutorConfig, RouteConfig } from "./http.ts";

// Type generation
export {
  generateProtocolTypes,
  generateProtocolTypesFromModule,
} from "./typegen.ts";

// Endpoint composition
export {
  fromEndpoint,
  fromEndpointDependent,
  fromEndpointMapped,
} from "./compose.ts";

// Server-side concurrent, basis-fenced protocol engine
export {
  capabilityType,
  createServerProtocolEngine,
  createSyncServerProtocolEngine,
  defineFact,
  ProtocolConflictError,
  serverProtocol,
} from "./server.ts";
export type {
  AbandonResult,
  ActiveFactsView,
  BoundTransitionBuilders,
  CapabilityToken,
  CapturedSnapshot,
  CreateTransitionDef,
  CreateTransitionInput,
  ExecuteOptions,
  FactSpec,
  InferFacts,
  ProtocolLedgerEntry,
  ProtocolRecord,
  ServerProtocolBuilder,
  ServerProtocolConfigured,
  ServerProtocolDef,
  ServerProtocolEngine,
  ServerProtocolEngineOptions,
  ServerProtocolStore,
  StampedFact,
  StepTransitionDef,
  StepTransitionInput,
  StoredFacts,
  SyncServerProtocolStore,
  TransitionMutation,
  TransitionProof,
} from "./server.ts";

// Composition types
export type {
  DeclaredSchema,
  EndpointOutcome,
  EndpointRequestSchema,
  EndpointResponseSchema,
  ErrorStatusOf,
  FromEndpointDependentOptions,
  FromEndpointMappedOptions,
  FromEndpointOptions,
  HandlerWithApiDef,
  MergedRequest,
  MethodsOf,
  OutcomeOption,
  Override,
  PartType,
  SchemaAt,
  Simplify,
  StepResponseSchema,
} from "./compose.ts";

// Versioned, multiplexed duplex WebSocket protocols
export {
  createDuplexClientPeer,
  createDuplexServerHub,
  createInMemoryDuplexSocketPair,
  createTextDeltaBatcher,
  DEFAULT_MAX_DUPLEX_FRAME_BYTES,
  DEFAULT_MAX_REPLAY_FRAMES,
  defineDuplexProtocol,
  DUPLEX_CLOSE_CODES,
  DuplexDisconnectError,
  DuplexFrameError,
  duplexMetaType,
  DuplexProtocolError,
  DuplexRemoteOperationError,
  DuplexTimeoutError,
  DuplexVersionError,
  durableOutbox,
  ephemeralRpc,
  exceedsUtf8Bytes,
  formatDuplexFuzzReport,
  fuzzDuplexProtocol,
  negotiateDuplexVersion,
  parseDuplexInboundFrame,
  prepareDuplexOutboundFrame,
  PriorityReplayBuffer,
  resumableRpc,
  resumableStream,
  utf8ByteLength,
  WS_OPEN,
} from "./duplex.ts";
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
  DuplexFrameFailureReason,
  DuplexFuzzContext,
  DuplexFuzzFaultKind,
  DuplexFuzzFinding,
  DuplexFuzzReport,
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
  FuzzDuplexProtocolOptions,
  HelloActiveStreamSummary,
  InboundParseResult,
  InferCatalogFrame,
  InferCatalogInputFrame,
  InferCatalogInputUnion,
  InferCatalogUnion,
  InMemoryDuplexPair,
  OutboundPrepareResult,
  PriorityReplayBufferOptions,
  ResumableRpcOperationDef,
  ResumableStreamCallbacks,
  ResumableStreamOperationDef,
  StreamChildRpcDef,
  TextDeltaLike,
  TrackedResumableStreamView,
  WelcomeBuildContext,
} from "./duplex.ts";
