/**
 * Error hierarchy and frame-failure reasons for duplex WebSocket protocols.
 *
 * @module
 */

import type { ZodIssue } from "zod";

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
