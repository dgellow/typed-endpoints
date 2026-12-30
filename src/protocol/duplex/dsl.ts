/**
 * Declarative DSL builders and definition-time validation for duplex WebSocket protocols.
 *
 * @module
 */

import {
  type AnyDuplexOperationDef,
  DEFAULT_MAX_DUPLEX_FRAME_BYTES,
  type DefineDuplexProtocolConfig,
  DUPLEX_CLOSE_CODES,
  type DuplexCloseCodeMap,
  type DuplexFrameCatalog,
  type DuplexProtocolDef,
  type DurableOutboxOperationDef,
  type EphemeralRpcOperationDef,
  type ResumableRpcOperationDef,
  type ResumableStreamOperationDef,
} from "./types.ts";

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
  const assertInCatalog = (
    catalog: DuplexFrameCatalog,
    catalogName: string,
    frameType: string,
    context: string,
  ): void => {
    if (!Object.hasOwn(catalog, frameType)) {
      throw new Error(
        `${context} "${frameType}" not in ${catalogName} catalog`,
      );
    }
  };

  const assertVersionInRange = (version: number, context: string): void => {
    if (
      !Number.isInteger(version) ||
      version < config.minVersion ||
      version > config.maxVersion
    ) {
      throw new Error(
        `${context} sinceVersion ${version} outside protocol version range ${config.minVersion}..${config.maxVersion}`,
      );
    }
  };

  for (
    const [catalogName, catalog] of [
      ["clientToServer", config.clientToServer],
      ["serverToClient", config.serverToClient],
    ] as const
  ) {
    for (const [frameName, def] of Object.entries(catalog)) {
      if (def.sinceVersion !== undefined) {
        assertVersionInRange(
          def.sinceVersion,
          `${catalogName}.${frameName}`,
        );
      }
      if (def.fields) {
        for (const [fieldName, rule] of Object.entries(def.fields)) {
          assertVersionInRange(
            rule.sinceVersion,
            `${catalogName}.${frameName}.${fieldName}`,
          );
        }
      }
    }
  }

  assertInCatalog(
    config.clientToServer,
    "clientToServer",
    config.handshake.helloType,
    "Handshake helloType",
  );
  assertInCatalog(
    config.serverToClient,
    "serverToClient",
    config.handshake.welcomeType,
    "Handshake welcomeType",
  );
  if (config.heartbeat) {
    assertInCatalog(
      config.serverToClient,
      "serverToClient",
      config.heartbeat.pingType,
      "Heartbeat pingType",
    );
    assertInCatalog(
      config.clientToServer,
      "clientToServer",
      config.heartbeat.pongType,
      "Heartbeat pongType",
    );
  }
  for (const [opName, op] of Object.entries(config.operations ?? {})) {
    if (op.kind === "ephemeral_rpc") {
      assertInCatalog(
        config.serverToClient,
        "serverToClient",
        op.requestType,
        `Operation "${opName}" requestType`,
      );
      assertInCatalog(
        config.clientToServer,
        "clientToServer",
        op.responseType,
        `Operation "${opName}" responseType`,
      );
      if (op.errorType !== undefined) {
        assertInCatalog(
          config.clientToServer,
          "clientToServer",
          op.errorType,
          `Operation "${opName}" errorType`,
        );
      }
      if (op.progressType !== undefined) {
        assertInCatalog(
          config.clientToServer,
          "clientToServer",
          op.progressType,
          `Operation "${opName}" progressType`,
        );
      }
      if (op.cancelType !== undefined) {
        assertInCatalog(
          config.serverToClient,
          "serverToClient",
          op.cancelType,
          `Operation "${opName}" cancelType`,
        );
      }
    } else if (op.kind === "resumable_rpc") {
      assertInCatalog(
        config.serverToClient,
        "serverToClient",
        op.requestType,
        `Operation "${opName}" requestType`,
      );
      assertInCatalog(
        config.clientToServer,
        "clientToServer",
        op.responseType,
        `Operation "${opName}" responseType`,
      );
      if (op.errorType !== undefined) {
        assertInCatalog(
          config.clientToServer,
          "clientToServer",
          op.errorType,
          `Operation "${opName}" errorType`,
        );
      }
      if (op.cancelType !== undefined) {
        assertInCatalog(
          config.serverToClient,
          "serverToClient",
          op.cancelType,
          `Operation "${opName}" cancelType`,
        );
      }
    } else if (op.kind === "resumable_stream") {
      assertInCatalog(
        config.serverToClient,
        "serverToClient",
        op.requestType,
        `Operation "${opName}" requestType`,
      );
      assertInCatalog(
        config.clientToServer,
        "clientToServer",
        op.eventType,
        `Operation "${opName}" eventType`,
      );
      assertInCatalog(
        config.clientToServer,
        "clientToServer",
        op.completeType,
        `Operation "${opName}" completeType`,
      );
      if (op.errorType !== undefined) {
        assertInCatalog(
          config.clientToServer,
          "clientToServer",
          op.errorType,
          `Operation "${opName}" errorType`,
        );
      }
      assertInCatalog(
        config.serverToClient,
        "serverToClient",
        op.ackType,
        `Operation "${opName}" ackType`,
      );
      if (op.cancelType !== undefined) {
        assertInCatalog(
          config.serverToClient,
          "serverToClient",
          op.cancelType,
          `Operation "${opName}" cancelType`,
        );
      }
      if (op.replaySyncType !== undefined) {
        assertInCatalog(
          config.clientToServer,
          "clientToServer",
          op.replaySyncType,
          `Operation "${opName}" replaySyncType`,
        );
        if (!op.getReplaySyncMeta || !op.makeReplaySync) {
          throw new Error(
            `Operation "${opName}" declares replaySyncType "${op.replaySyncType}" and must provide both getReplaySyncMeta and makeReplaySync`,
          );
        }
      }
      if (op.childRpc) {
        assertInCatalog(
          config.clientToServer,
          "clientToServer",
          op.childRpc.requestType,
          `Operation "${opName}" childRpc.requestType`,
        );
        assertInCatalog(
          config.serverToClient,
          "serverToClient",
          op.childRpc.responseType,
          `Operation "${opName}" childRpc.responseType`,
        );
      }
    } else if (op.kind === "durable_outbox") {
      assertInCatalog(
        config.serverToClient,
        "serverToClient",
        op.dispatchType,
        `Operation "${opName}" dispatchType`,
      );
      assertInCatalog(
        config.clientToServer,
        "clientToServer",
        op.resultType,
        `Operation "${opName}" resultType`,
      );
      assertInCatalog(
        config.serverToClient,
        "serverToClient",
        op.ackType,
        `Operation "${opName}" ackType`,
      );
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

/** Phantom type carrier for `peerMetaType` / `streamMetaType` options (zero runtime allocation). */
export function duplexMetaType<T>(): T {
  return undefined as unknown as T;
}
