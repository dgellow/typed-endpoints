module

public import Veil

/-! # DuplexBuggy — Faithful Model of Current `src/protocol/duplex.ts` Reattach Protocol

Models `PeerSession` vs ephemeral `Socket(conn)`, `PriorityReplayBuffer`,
pre-`welcome` replay barrier, and `reattachMaxSeq` sequence validation as
implemented in `src/protocol/duplex.ts:1068-1093, 2192-2212, 2404-2430,
4046-4053, 4181-4208`:

- On `hello`, the client reports `{ lastSeq: c_next_seq, minBufferedSeq }`.
- Server sets `s_reattach_max := max(s_last_acked, lastSeq)` and advances
  `s_last_acked` only when `minBufferedSeq > s_last_acked + 1`.
- On `welcome`, the client drains surviving buffered frames `> acked` and
  opens `c_welcomed := true` without signaling a post-replay cursor advance.
- **Defect (Tail Priority Eviction → False `4005 SEQUENCE_VIOLATION`):**
  When the newest frame(s) (`c_next_seq`) are low-priority and evicted from the
  tail of the replay buffer (either before `hello` OR during the `hello ↔ welcome`
  RTT), `maxBufferedSeq < c_next_seq`. After welcome replay completes, server
  `s_last_acked` stays stranded below `c_next_seq`, so the very next live frame
  (`succ c_next_seq > s_reattach_max`) violates `seq !== lastAcked + 1 &&
  seq > reattachMaxSeq` and kills the healthy connection with `4005`.

Lace `#model_check` (guarded by `#guard_msgs`) mechanically reproduces this
exact tail-eviction `4005` violation.
-/

veil module DuplexBuggy

type seq
type conn

instantiate seq_ord : TotalOrder seq
instantiate conn_ord : TotalOrder conn

enum Priority = {
  Low,
  High,
  Terminal
}

enum ServerState = {
  Disconnected,
  Connected
}

immutable individual seq0 : seq
immutable individual conn0 : conn

/- Client state (single resumable stream on a `DuplexClientPeer`). -/
individual c_conn : conn
individual c_attached : Bool
individual c_welcomed : Bool
individual c_next_seq : seq
individual c_finished : Bool
relation c_emitted : seq → Bool
relation c_buffered : seq → Bool
function c_prio : seq → Priority

/- Server state (persistent `PeerSession` across reconnects). -/
individual s_state : ServerState
individual s_active_conn : conn
individual s_last_acked : seq
individual s_reattach_max : seq
individual s_false_4005 : Bool
relation s_delivered : seq → Bool

/- In-flight wire messages keyed by socket epoch `conn` (FIFO per socket). -/
relation wire_hello : conn → Bool
function wire_hello_last : conn → seq
relation wire_hello_has_min : conn → Bool
function wire_hello_min : conn → seq

relation wire_welcome : conn → Bool
function wire_welcome_acked : conn → seq

relation wire_frame : conn → seq → Bool

#gen_state

assumption [seq0_min] ∀ S, seq_ord.le seq0 S
assumption [conn0_min] ∀ C, conn_ord.le conn0 C

/- Pure first-order discrete strict order & immediate successor on `TotalOrder seq`. -/
ghost relation s_lt (a b : seq) := seq_ord.le a b ∧ a ≠ b
ghost relation s_succ (a b : seq) := s_lt a b ∧ ∀ X, s_lt a X → seq_ord.le b X
ghost relation c_lt (a b : conn) := conn_ord.le a b ∧ a ≠ b

after_init {
  c_conn := conn0
  c_attached := false
  c_welcomed := false
  c_next_seq := seq0
  c_finished := false
  c_emitted S := false
  c_buffered S := false
  c_prio S := High

  s_state := Disconnected
  s_active_conn := conn0
  s_last_acked := seq0
  s_reattach_max := seq0
  s_false_4005 := false
  s_delivered S := false

  wire_hello C := false
  wire_hello_last C := seq0
  wire_hello_has_min C := false
  wire_hello_min C := seq0

  wire_welcome C := false
  wire_welcome_acked C := seq0

  wire_frame C S := false
}

/- Client emits the next sequenced frame (`seq = succ c_next_seq`).
   Always buffers it; if already `c_welcomed`, also writes it live on `c_conn`. -/
action clientEmit (next_s : seq) (p : Priority) {
  require !c_finished
  require s_succ c_next_seq next_s
  c_next_seq := next_s
  c_emitted next_s := true
  c_buffered next_s := true
  c_prio next_s := p
  if p = Terminal then
    c_finished := true
  if c_attached ∧ c_welcomed then
    wire_frame c_conn next_s := true
}

/- Priority eviction in `PriorityReplayBuffer.evictOne()`:
   non-deterministically evicts ANY buffered `Low`-priority frame (soundly
   over-approximating every finite buffer capacity `K ≥ 1`). -/
action clientEvictLow (s : seq) {
  require c_buffered s
  require c_prio s = Low
  c_buffered s := false
}

/- Client opens a fresh socket epoch `next_c` and sends `hello` carrying
   `lastSeq := c_next_seq` and `minBufferedSeq` (if buffer non-empty). -/
action clientConnectAndHello (next_c : conn) (has_min : Bool) (min_s : seq) {
  require c_lt c_conn next_c
  require if has_min then (c_buffered min_s ∧ ∀ X, c_buffered X → seq_ord.le min_s X)
          else (∀ X, ¬c_buffered X)
  c_conn := next_c
  c_attached := true
  c_welcomed := false
  wire_hello next_c := true
  wire_hello_last next_c := c_next_seq
  wire_hello_has_min next_c := has_min
  wire_hello_min next_c := if has_min then min_s else seq0
}

/- Transient TCP disconnect (leaves persistent session state intact). -/
action disconnect {
  c_attached := false
  c_welcomed := false
  s_state := Disconnected
}

/- Server processes `hello` (`duplex.ts:2192-2212`):
   supersedes older sockets, advances `s_last_acked` ONLY if `minBuf > lastAcked + 1`,
   sets `s_reattach_max := max(s_last_acked, lastSeq)`, and sends `welcome(s_last_acked)`. -/
action serverRecvHello (c : conn) (adv : Bool) (pred : seq) {
  require wire_hello c
  require c_lt s_active_conn c
  let min_b := wire_hello_min c
  require if adv then (wire_hello_has_min c ∧ s_lt s_last_acked pred ∧ s_succ pred min_b)
          else ¬(wire_hello_has_min c ∧ ∃ P, s_lt s_last_acked P ∧ s_succ P min_b)
  wire_hello c := false
  s_active_conn := c
  s_state := Connected
  let rep_last := wire_hello_last c
  if adv then
    s_last_acked := pred
  if seq_ord.le s_last_acked rep_last then
    s_reattach_max := rep_last
  else
    s_reattach_max := s_last_acked
  wire_welcome c := true
  wire_welcome_acked c := s_last_acked
}

/- Client handles `welcome` synchronously (`duplex.ts:4181-4208`):
   prunes `<= acked`, enqueues surviving buffered frames `> acked`, opens `c_welcomed`. -/
action clientRecvWelcome (c : conn) {
  require c_attached ∧ c_conn = c ∧ !c_welcomed
  require wire_welcome c
  wire_welcome c := false
  let acked := wire_welcome_acked c
  c_buffered S := if c_buffered S ∧ seq_ord.le acked S ∧ acked ≠ S then true else false
  wire_frame c S := if wire_frame c S ∨ (c_buffered S ∧ seq_ord.le acked S ∧ acked ≠ S) then true else false
  c_welcomed := true
}

/- Server receives the earliest FIFO frame on `s_active_conn` (`duplex.ts:2404-2430`). -/
action serverRecvFrame (c : conn) (s : seq) {
  require s_state = Connected ∧ s_active_conn = c
  require wire_frame c s
  -- FIFO on socket `c`: deliver smallest queued seq first.
  require ∀ X, wire_frame c X → seq_ord.le s X
  wire_frame c s := false
  if ¬seq_ord.le s s_last_acked then
    -- Exact `duplex.ts:2413` check: `seq !== lastAcked + 1 && seq > reattachMaxSeq`.
    if ¬s_succ s_last_acked s ∧ s_lt s_reattach_max s then
      s_false_4005 := true
      s_state := Disconnected
    else
      s_last_acked := s
      s_delivered s := true
}

/- Safety: an honest reconnecting client must NEVER be killed with `4005 SEQUENCE_VIOLATION`. -/
safety [no_false_4005] !s_false_4005

set_option veil.smt.trust false

#gen_spec

sat trace [non_vacuous] { }

/- Exhaustive explicit-state model checking (Lace): mechanically finds and asserts
   the exact tail-priority-eviction → false `4005 SEQUENCE_VIOLATION` trace!
   (1) Emit High `seq = 1`, (2) emit Low `seq = 2`, (3) evict Low `seq = 2` from tail,
   (4) connect + `hello(lastSeq = 2, minBuf = 1)`, (5) server `welcome(0)`,
   (6) client replays `[1]` & opens `welcomed`, (7) server delivers `1`,
   (8) client emits live `seq = 3`, (9) server checks `3 ≠ 1+1 ∧ 3 > reattachMax(2)` → `4005`! -/
/-- error: ❌ Violation: safety_failure (violates: no_false_4005) -/
#guard_msgs (substring := true) in
#model_check { seq := Fin 4, conn := Fin 2 } { seq0 := 0, conn0 := 0 }

end DuplexBuggy
