/**
 * Deterministic 1,000-seed adversarial vector generator for `DuplexKernel`
 * 4-way Differential Randomized Testing (Lean `te-oracle` ↔ TypeScript ↔ Rust ↔ Python).
 *
 * Exports `generateDuplexDrtVectors(count)` for in-process Lean ↔ TS DRT and can
 * also be run as a CLI (`deno run --allow-write e2e_tests/formal/duplex_drt_vectors.ts --out <file>`)
 * to emit canonical NDJSON vectors consumed by the isolated Rust and Python CI jobs.
 */

import * as dk from "../../src/protocol/duplex/kernel_generated.ts";

export const DUPLEX_KERNEL_PUBLIC_FNS = [
  "negotiate_version",
  "evaluate_inbound_version_gate",
  "evaluate_outbound_version_gate",
  "replay_buffer_push",
  "replay_buffer_ack",
  "server_reconcile_stream_reattach",
  "server_recv_stream_frame",
  "server_recv_replay_sync",
  "client_plan_welcome_replay",
  "client_recv_stream_ack",
  "evaluate_watchdog_tick",
] as const;

export type DuplexKernelFnName = (typeof DUPLEX_KERNEL_PUBLIC_FNS)[number];

export interface DuplexDrtVector {
  readonly seed: number;
  readonly fn: DuplexKernelFnName;
  readonly input: unknown;
  readonly expected: unknown;
}

const MAX_INT53 = 9_007_199_254_740_991;
const MIN_INT53 = -9_007_199_254_740_991;

const FIELD_NAMES = [
  "dryRun",
  "priority",
  "metadata",
  "traceId",
  "compression",
] as const;
const OLDER_POLICIES: readonly dk.OlderPeerPolicy[] = [
  "Reject",
  "Omit",
  "OmitIfDefault",
];
const PRESENCES: readonly dk.OutboundFieldPresence[] = [
  "Absent",
  "MaterializedDefault",
  "CallerProvided",
];
const WIRE_STATUSES: readonly dk.WireFieldStatus[] = [
  "NotInSchema",
  "WireOptional",
  "WireRequired",
];
const DEFAULT_MATCHES: readonly dk.DefaultMatchStatus[] = [
  "NoDefault",
  "MatchesDefault",
  "DiffersFromDefault",
];
const SYNC_MODES: readonly dk.StreamSyncMode[] = [
  "Legacy",
  "ReplaySyncReplaying",
  "ReplaySyncLive",
];
const WATCHDOG_MODES: readonly dk.WatchdogMode[] = [
  "ServerPing",
  "ClientSilence",
];

/** Mulberry32 deterministic PRNG — identical bit-for-bit across runs. */
function makeRng(seed: number) {
  let state = seed >>> 0;
  const nextU32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0);
  };
  const int = (maxExclusive: number): number =>
    maxExclusive <= 0 ? 0 : nextU32() % maxExclusive;
  const bool = (pTrue = 0.5): boolean => (nextU32() / 0x1_0000_0000) < pTrue;
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const opt = <T>(gen: () => T, pSome = 0.55): T | null =>
    bool(pSome) ? gen() : null;
  const versionOrBoundary = (): number => {
    const r = int(14);
    if (r === 0) return MAX_INT53;
    if (r === 1) return MIN_INT53;
    if (r === 2) return 0;
    if (r === 3) return -1;
    return 1 + int(6);
  };
  const seqOrBoundary = (): number => {
    const r = int(14);
    if (r === 0) return MAX_INT53;
    if (r === 1) return MAX_INT53 - 1;
    if (r === 2) return MIN_INT53;
    if (r === 3) return 0;
    if (r === 4) return -1;
    return 1 + int(12);
  };
  const msOrBoundary = (): number => {
    const r = int(16);
    if (r === 0) return MAX_INT53;
    if (r === 1) return MAX_INT53 - 10;
    if (r === 2) return MIN_INT53;
    if (r === 3) return Math.floor(MAX_INT53 / 4) + 1;
    if (r === 4) return 0;
    return int(200_000);
  };
  const priorityOrBoundary = (): number => {
    const r = int(10);
    if (r === 0) return MIN_INT53;
    if (r === 1) return MAX_INT53;
    if (r === 2) return -1;
    if (r === 3) return -100;
    return int(4);
  };
  return {
    int,
    bool,
    pick,
    opt,
    versionOrBoundary,
    seqOrBoundary,
    msOrBoundary,
    priorityOrBoundary,
  };
}

function genReplayEntries(rng: ReturnType<typeof makeRng>): dk.ReplayEntry[] {
  const len = rng.int(8);
  const out: dk.ReplayEntry[] = [];
  let seq = 1 + rng.int(4);
  for (let i = 0; i < len; i++) {
    const useBoundary = rng.bool(0.1);
    const entrySeq = useBoundary ? rng.seqOrBoundary() : seq;
    seq += 1 + rng.int(3);
    out.push({
      seq: entrySeq,
      priority_rank: rng.opt(() => rng.priorityOrBoundary(), 0.6),
      terminal: rng.bool(0.25),
    });
  }
  return out;
}

function genServerStreamState(
  rng: ReturnType<typeof makeRng>,
): dk.ServerStreamState {
  return {
    last_acked_seq: rng.seqOrBoundary(),
    reattach_max_seq: rng.seqOrBoundary(),
    reattach_acked_seq: rng.seqOrBoundary(),
    sync_mode: rng.pick(SYNC_MODES),
    tail_eviction_boundary: rng.opt(() => rng.seqOrBoundary(), 0.5),
    reattached: rng.bool(),
  };
}

function evalDuplexKernelTs(fn: DuplexKernelFnName, input: unknown): unknown {
  switch (fn) {
    case "negotiate_version":
      return dk.negotiate_version(input as dk.NegotiateVersionInput);
    case "evaluate_inbound_version_gate":
      return dk.evaluate_inbound_version_gate(
        input as dk.InboundVersionGateInput,
      );
    case "evaluate_outbound_version_gate":
      return dk.evaluate_outbound_version_gate(
        input as dk.OutboundVersionGateInput,
      );
    case "replay_buffer_push":
      return dk.replay_buffer_push(input as dk.ReplayPushInput);
    case "replay_buffer_ack":
      return dk.replay_buffer_ack(input as dk.ReplayAckInput);
    case "server_reconcile_stream_reattach":
      return dk.server_reconcile_stream_reattach(
        input as dk.ServerReattachInput,
      );
    case "server_recv_stream_frame":
      return dk.server_recv_stream_frame(input as dk.ServerRecvFrameInput);
    case "server_recv_replay_sync":
      return dk.server_recv_replay_sync(input as dk.ServerRecvReplaySyncInput);
    case "client_plan_welcome_replay":
      return dk.client_plan_welcome_replay(
        input as dk.ClientWelcomeReplayInput,
      );
    case "client_recv_stream_ack":
      return dk.client_recv_stream_ack(input as dk.ClientRecvAckInput);
    case "evaluate_watchdog_tick":
      return dk.evaluate_watchdog_tick(input as dk.WatchdogTickInput);
  }
}

function genInputForFn(
  rng: ReturnType<typeof makeRng>,
  fn: DuplexKernelFnName,
): unknown {
  switch (fn) {
    case "negotiate_version": {
      const inp: dk.NegotiateVersionInput = {
        local_min: rng.versionOrBoundary(),
        local_max: rng.versionOrBoundary(),
        peer_min: rng.opt(() => rng.versionOrBoundary(), 0.65),
        peer_max: rng.versionOrBoundary(),
      };
      return inp;
    }
    case "evaluate_inbound_version_gate": {
      const n = rng.int(6);
      const fields: dk.InboundFieldCheck[] = [];
      for (let i = 0; i < n; i++) {
        fields.push({
          name: rng.pick(FIELD_NAMES),
          since_version: rng.versionOrBoundary(),
          present: rng.bool(0.65),
        });
      }
      const inp: dk.InboundVersionGateInput = {
        negotiated_version: rng.opt(() => rng.versionOrBoundary(), 0.8),
        frame_since_version: rng.opt(() => rng.versionOrBoundary(), 0.6),
        fields,
      };
      return inp;
    }
    case "evaluate_outbound_version_gate": {
      const n = rng.int(6);
      const fields: dk.OutboundFieldCheck[] = [];
      for (let i = 0; i < n; i++) {
        fields.push({
          name: rng.pick(FIELD_NAMES),
          since_version: rng.versionOrBoundary(),
          on_older_peer: rng.pick(OLDER_POLICIES),
          presence: rng.pick(PRESENCES),
          wire_status: rng.pick(WIRE_STATUSES),
          default_match: rng.pick(DEFAULT_MATCHES),
        });
      }
      const inp: dk.OutboundVersionGateInput = {
        negotiated_version: rng.opt(() => rng.versionOrBoundary(), 0.8),
        frame_since_version: rng.opt(() => rng.versionOrBoundary(), 0.55),
        fields,
      };
      return inp;
    }
    case "replay_buffer_push": {
      const entries = genReplayEntries(rng);
      const maxFrames = rng.bool(0.15) ? rng.seqOrBoundary() : rng.int(6);
      const inp: dk.ReplayPushInput = {
        entries,
        max_frames: maxFrames,
        seq: rng.seqOrBoundary(),
        priority_rank: rng.opt(() => rng.priorityOrBoundary(), 0.6),
        terminal: rng.bool(0.3),
      };
      return inp;
    }
    case "replay_buffer_ack": {
      const inp: dk.ReplayAckInput = {
        entries: genReplayEntries(rng),
        acked_seq: rng.seqOrBoundary(),
      };
      return inp;
    }
    case "server_reconcile_stream_reattach": {
      const inp: dk.ServerReattachInput = {
        stream: genServerStreamState(rng),
        reported_last_seq: rng.seqOrBoundary(),
        reported_min_buffered_seq: rng.opt(() => rng.seqOrBoundary(), 0.6),
        reported_max_buffered_seq: rng.opt(() => rng.seqOrBoundary(), 0.6),
        reported_buffered_count: rng.opt(() => rng.int(5), 0.55),
        supports_replay_sync: rng.bool(),
      };
      return inp;
    }
    case "server_recv_stream_frame": {
      const stream = genServerStreamState(rng);
      // Mix exact expected next, duplicate, gap, and boundary seqs
      let seq: number;
      const mode = rng.int(5);
      if (mode === 0 && stream.last_acked_seq < MAX_INT53) {
        seq = stream.last_acked_seq + 1;
      } else if (mode === 1) {
        seq = stream.last_acked_seq;
      } else if (mode === 2 && stream.reattach_max_seq < MAX_INT53) {
        seq = stream.reattach_max_seq + 1;
      } else {
        seq = rng.seqOrBoundary();
      }
      const inp: dk.ServerRecvFrameInput = {
        stream,
        seq,
        terminal: rng.bool(0.3),
      };
      return inp;
    }
    case "server_recv_replay_sync": {
      const stream = genServerStreamState(rng);
      const inp: dk.ServerRecvReplaySyncInput = {
        stream,
        synced_seq: rng.bool(0.4) ? stream.last_acked_seq : rng.seqOrBoundary(),
      };
      return inp;
    }
    case "client_plan_welcome_replay": {
      const inp: dk.ClientWelcomeReplayInput = {
        entries: genReplayEntries(rng),
        acked_seq: rng.seqOrBoundary(),
        next_seq: rng.seqOrBoundary(),
        finished: rng.bool(),
        supports_replay_sync: rng.bool(),
      };
      return inp;
    }
    case "client_recv_stream_ack": {
      const inp: dk.ClientRecvAckInput = {
        entries: genReplayEntries(rng),
        acked_seq: rng.seqOrBoundary(),
        finished: rng.bool(),
      };
      return inp;
    }
    case "evaluate_watchdog_tick": {
      // Mix near-3/4-boundary cases and extreme Int53 saturation cases
      const useBoundary = rng.bool(0.35);
      if (useBoundary) {
        const pingInterval = 1000 * (1 + rng.int(20));
        const lastTick = 10_000;
        // Exact boundary 0.75 * pingInterval, -1, 0, +1
        const driftOffset = rng.int(5) - 2;
        const nowMs = lastTick + pingInterval +
          Math.floor((pingInterval * 3) / 4) + driftOffset;
        const inp: dk.WatchdogTickInput = {
          mode: rng.pick(WATCHDOG_MODES),
          now_ms: nowMs,
          last_tick_ms: lastTick,
          last_activity_ms: lastTick + rng.int(pingInterval + 1000) - 500,
          last_ping_sent_ms: rng.bool(0.7) ? lastTick + rng.int(500) : 0,
          ping_interval_ms: pingInterval,
          missed_ticks: rng.int(5),
          max_missed_ticks: rng.int(5),
        };
        return inp;
      }
      const inp: dk.WatchdogTickInput = {
        mode: rng.pick(WATCHDOG_MODES),
        now_ms: rng.msOrBoundary(),
        last_tick_ms: rng.msOrBoundary(),
        last_activity_ms: rng.msOrBoundary(),
        last_ping_sent_ms: rng.msOrBoundary(),
        ping_interval_ms: rng.bool(0.2)
          ? rng.msOrBoundary()
          : 100 + rng.int(30_000),
        missed_ticks: rng.seqOrBoundary(),
        max_missed_ticks: rng.bool(0.2) ? rng.seqOrBoundary() : rng.int(6),
      };
      return inp;
    }
  }
}

/** Generate `count` deterministic seeded adversarial vectors covering all 11 public functions. */
export function generateDuplexDrtVectors(count = 1000): DuplexDrtVector[] {
  const vectors: DuplexDrtVector[] = [];
  for (let seed = 1; seed <= count; seed++) {
    const rng = makeRng(seed * 2654435761);
    const fn =
      DUPLEX_KERNEL_PUBLIC_FNS[(seed - 1) % DUPLEX_KERNEL_PUBLIC_FNS.length]!;
    const input = genInputForFn(rng, fn);
    const expected = evalDuplexKernelTs(fn, input);
    vectors.push({ seed, fn, input, expected });
  }
  return vectors;
}

if (import.meta.main) {
  let count = 1000;
  let outPath: string | null = null;
  for (let i = 0; i < Deno.args.length; i++) {
    const arg = Deno.args[i]!;
    if (arg === "--count" && i + 1 < Deno.args.length) {
      count = Number.parseInt(Deno.args[++i]!, 10);
    } else if (arg === "--out" && i + 1 < Deno.args.length) {
      outPath = Deno.args[++i]!;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const lines = generateDuplexDrtVectors(count).map((v) => JSON.stringify(v));
  const payload = lines.join("\n") + "\n";
  if (outPath !== null) {
    await Deno.writeTextFile(outPath, payload);
  } else {
    await Deno.stdout.write(new TextEncoder().encode(payload));
  }
}
