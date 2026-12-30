/**
 * Deterministic in-memory `DuplexTransportSocket` pair for unit, DST, and
 * adversarial fuzz testing.
 *
 * @module
 */

import {
  type DuplexTransportSocket,
  type InMemoryDuplexPair,
  WS_OPEN,
} from "./types.ts";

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
