/**
 * Bounded per-stream priority-evicting replay buffer with monotonic sequence
 * retention and terminal-frame preservation, backed by the formally verified
 * `DuplexKernel` (`./kernel_generated.ts`).
 *
 * Pure in-memory data structure holding opaque `TFrame` payloads while
 * delegating every capacity, priority-eviction, and ack-pruning decision to
 * the verified Lean kernel.
 *
 * @module
 */

import { DuplexProtocolError } from "./errors.ts";
import {
  replay_buffer_ack,
  replay_buffer_push,
  type ReplayEntry,
} from "./kernel_generated.ts";
import {
  type BufferedSeqFrame,
  DEFAULT_MAX_REPLAY_FRAMES,
  MAX_SAFE_INT53,
  type PriorityReplayBufferOptions,
} from "./types.ts";

/**
 * Bounded per-stream replay buffer with deterministic priority eviction,
 * monotonic sequence retention, and `minBufferedSeq` reporting.
 */
export class PriorityReplayBuffer<TFrame> {
  private readonly maxFrames: number;
  private readonly priorities: ReadonlyArray<(frame: TFrame) => boolean>;
  private meta: readonly ReplayEntry[] = [];
  private readonly payloads = new Map<number, TFrame>();
  private lastPushedSeq: number | undefined;

  constructor(opts: PriorityReplayBufferOptions<TFrame> = {}) {
    const rawMax = opts.maxFrames ?? DEFAULT_MAX_REPLAY_FRAMES;
    this.maxFrames = Number.isFinite(rawMax) && rawMax >= 1
      ? Math.min(MAX_SAFE_INT53, Math.floor(rawMax))
      : DEFAULT_MAX_REPLAY_FRAMES;
    this.priorities = opts.evictionPriorities ?? [];
  }

  get size(): number {
    return this.meta.length;
  }

  /** Lowest `seq` currently retained in the buffer, or `undefined` when empty. */
  get minBufferedSeq(): number | undefined {
    return this.meta[0]?.seq;
  }

  /** Highest `seq` currently retained in the buffer, or `undefined` when empty. */
  get maxBufferedSeq(): number | undefined {
    return this.meta[this.meta.length - 1]?.seq;
  }

  /** Snapshot of verified kernel metadata entries (for `client_plan_welcome_replay` / `client_recv_stream_ack`). */
  metaEntries(): readonly ReplayEntry[] {
    return this.meta;
  }

  /**
   * Apply a kernel-computed surviving `ReplayEntry[]` list (e.g. from
   * `client_plan_welcome_replay` or `client_recv_stream_ack`), prune dropped
   * payloads, and materialize surviving `BufferedSeqFrame`s in order.
   */
  applyRemaining(
    remaining: readonly ReplayEntry[],
  ): readonly BufferedSeqFrame<TFrame>[] {
    this.meta = remaining.length > this.maxFrames
      ? remaining.slice(remaining.length - this.maxFrames)
      : remaining;
    this.prunePayloads();
    return this.entries();
  }

  push(
    seq: number,
    frame: TFrame,
    opts?: { readonly terminal?: boolean },
  ): void {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq >= MAX_SAFE_INT53) {
      throw new DuplexProtocolError(
        `PriorityReplayBuffer seq must be a safe integer in [1, MAX_SAFE_INTEGER - 1] (got ${seq})`,
      );
    }
    if (this.lastPushedSeq !== undefined && seq <= this.lastPushedSeq) {
      throw new DuplexProtocolError(
        `PriorityReplayBuffer seq must be strictly increasing (got ${seq} after ${this.lastPushedSeq})`,
      );
    }
    const terminal = opts?.terminal === true;
    const priorityRank = this.classifyPriorityRank(frame, terminal);
    const willEvict = this.meta.length >= this.maxFrames;
    this.payloads.set(seq, frame);
    this.meta = replay_buffer_push({
      entries: this.meta,
      max_frames: this.maxFrames,
      seq,
      priority_rank: priorityRank,
      terminal,
    });
    this.lastPushedSeq = seq;
    if (willEvict) {
      this.prunePayloads();
    }
  }

  /** Prunes all buffered frames with `seq <= ackedSeq` and returns remaining count. */
  ack(ackedSeq: number): number {
    if (!Number.isSafeInteger(ackedSeq) || ackedSeq < 0) {
      throw new DuplexProtocolError(
        `PriorityReplayBuffer ackedSeq must be a non-negative safe integer (got ${ackedSeq})`,
      );
    }
    if (this.meta.length === 0) return 0;
    this.meta = replay_buffer_ack({
      entries: this.meta,
      acked_seq: ackedSeq,
    });
    this.prunePayloads();
    return this.meta.length;
  }

  /** Prunes buffered frames `<= ackedSeq` and returns all remaining unacked frames in `seq` order. */
  drainReplayAfter(ackedSeq: number): readonly BufferedSeqFrame<TFrame>[] {
    this.ack(ackedSeq);
    return this.entries();
  }

  entries(): readonly BufferedSeqFrame<TFrame>[] {
    return this.meta.map((entry) => ({
      seq: entry.seq,
      frame: this.payloads.get(entry.seq) as TFrame,
      terminal: entry.terminal,
    }));
  }

  clear(): void {
    this.meta = [];
    this.payloads.clear();
    this.lastPushedSeq = undefined;
  }

  private classifyPriorityRank(
    frame: TFrame,
    terminal: boolean,
  ): number | null {
    if (terminal) return null;
    for (let i = 0; i < this.priorities.length; i++) {
      if (this.priorities[i]!(frame)) return i;
    }
    return null;
  }

  private prunePayloads(): void {
    if (this.meta.length === 0) {
      this.payloads.clear();
      return;
    }
    const kept = new Set<number>();
    for (const entry of this.meta) {
      kept.add(entry.seq);
    }
    for (const seq of this.payloads.keys()) {
      if (!kept.has(seq)) {
        this.payloads.delete(seq);
      }
    }
  }
}
