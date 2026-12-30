/**
 * Server-side concurrent, basis-fenced protocol engine.
 *
 * Re-exports the `src/protocol/server/` modules:
 * - `server/kernel_generated.ts` (verified Lean `BasisKernel`, zero imports)
 * - `server/types.ts` (domain types, store interfaces, conflict error)
 * - `server/dsl.ts` + `server/marshal.ts` (protocol builder + pure kernel codec)
 * - `server/engine.ts` (async and sync store CAS / side-effect orchestration)
 *
 * @module
 */

export {
  InvalidRequestError,
  InvalidResponseError,
  ProtocolError,
  StepNotAvailableError,
  StepRefusedError,
  UnknownStepError,
} from "./errors.ts";

export { ProtocolConflictError } from "./server/types.ts";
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
  NoCapability,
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
} from "./server/types.ts";

export { capabilityType, defineFact, serverProtocol } from "./server/dsl.ts";

export {
  createServerProtocolEngine,
  createSyncServerProtocolEngine,
} from "./server/engine.ts";
