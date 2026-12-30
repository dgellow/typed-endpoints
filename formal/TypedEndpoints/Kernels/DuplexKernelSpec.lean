import TypedEndpoints.KernelIR.Syntax
import TypedEndpoints.KernelIR.EvalLemmas

/-! # Kernels.DuplexKernelSpec — Clean Native Lean 4 Specification for Duplex WebSocket Channels

Pure, total, idiomatic Lean 4 specification of the stateful duplex WebSocket
protocol kernel (`src/protocol/duplex/`). Every integer operation uses
saturating `Int53` arithmetic (`satAdd`, `satSub`, `satMul`, `clampInt53`)
matching `KernelIR` so that `DuplexKernelProofs.lean` proves:
1. Universal bit-exact IR equivalence against `DuplexKernelIR.duplexModule`, AND
2. Safety, multi-step reachability, and refinement connecting directly to
   `DuplexFixed.lean` (zero false `4005` under arbitrary priority eviction +
   `replay_sync`, monotonic acks, terminal-frame preservation) and
   `WireCore.QueryEvolution` (`omit_if_default` rolling-upgrade soundness).
-/

namespace TypedEndpoints.Kernels.DuplexKernelSpec

open TypedEndpoints.KernelIR

def zeroInt : Int := 0
def oneInt : Int := 1
def threeInt : Int := 3
def fourInt : Int := 4

inductive OlderPeerPolicy where
  | Reject
  | Omit
  | OmitIfDefault
  deriving DecidableEq, Repr, BEq, Inhabited

inductive InboundGateKind where
  | Allow
  | RejectFrameVersion
  | RejectFieldVersion
  deriving DecidableEq, Repr, BEq, Inhabited

inductive OutboundFieldPresence where
  | Absent
  | MaterializedDefault
  | CallerProvided
  deriving DecidableEq, Repr, BEq, Inhabited

inductive WireFieldStatus where
  | NotInSchema
  | WireOptional
  | WireRequired
  deriving DecidableEq, Repr, BEq, Inhabited

inductive DefaultMatchStatus where
  | NoDefault
  | MatchesDefault
  | DiffersFromDefault
  deriving DecidableEq, Repr, BEq, Inhabited

inductive OutboundGateKind where
  | Allow
  | RejectFrameVersion
  | RejectFieldVersion
  deriving DecidableEq, Repr, BEq, Inhabited

inductive StreamSyncMode where
  | Legacy
  | ReplaySyncReplaying
  | ReplaySyncLive
  deriving DecidableEq, Repr, BEq, Inhabited

inductive ServerFrameAction where
  | DeliverAndAck
  | DuplicateAck
  | CloseSequenceViolation
  deriving DecidableEq, Repr, BEq, Inhabited

inductive ReplaySyncAction where
  | EnterLive
  | CloseSequenceViolation
  deriving DecidableEq, Repr, BEq, Inhabited

inductive WatchdogMode where
  | ServerPing
  | ClientSilence
  deriving DecidableEq, Repr, BEq, Inhabited

inductive WatchdogAction where
  | StallDeferred
  | SendPing
  | KeepWaiting
  | CloseHeartbeatTimeout
  deriving DecidableEq, Repr, BEq, Inhabited

structure NegotiateVersionInput where
  local_min : Int
  local_max : Int
  peer_min : Option Int
  peer_max : Int
  deriving DecidableEq, Repr, BEq, Inhabited

structure InboundFieldCheck where
  name : String
  since_version : Int
  present : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure InboundVersionGateInput where
  negotiated_version : Option Int
  frame_since_version : Option Int
  fields : List InboundFieldCheck
  deriving DecidableEq, Repr, BEq, Inhabited

structure InboundVersionGateOutput where
  decision : InboundGateKind
  rejected_field : Option String
  required_version : Option Int
  deriving DecidableEq, Repr, BEq, Inhabited

structure OutboundFieldCheck where
  name : String
  since_version : Int
  on_older_peer : OlderPeerPolicy
  presence : OutboundFieldPresence
  wire_status : WireFieldStatus
  default_match : DefaultMatchStatus
  deriving DecidableEq, Repr, BEq, Inhabited

structure OutboundVersionGateInput where
  negotiated_version : Option Int
  frame_since_version : Option Int
  fields : List OutboundFieldCheck
  deriving DecidableEq, Repr, BEq, Inhabited

structure OutboundVersionGateOutput where
  decision : OutboundGateKind
  rejected_field : Option String
  required_version : Option Int
  strip_fields : List String
  deriving DecidableEq, Repr, BEq, Inhabited

structure ReplayEntry where
  seq : Int
  priority_rank : Option Int
  terminal : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure ReplayEvictInput where
  entries : List ReplayEntry
  deriving DecidableEq, Repr, BEq, Inhabited

structure ReplayPushInput where
  entries : List ReplayEntry
  max_frames : Int
  seq : Int
  priority_rank : Option Int
  terminal : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure ReplayAckInput where
  entries : List ReplayEntry
  acked_seq : Int
  deriving DecidableEq, Repr, BEq, Inhabited

structure ServerStreamState where
  last_acked_seq : Int
  reattach_max_seq : Int
  reattach_acked_seq : Int
  sync_mode : StreamSyncMode
  tail_eviction_boundary : Option Int
  reattached : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure ServerReattachInput where
  stream : ServerStreamState
  reported_last_seq : Int
  reported_min_buffered_seq : Option Int
  reported_max_buffered_seq : Option Int
  reported_buffered_count : Option Int
  supports_replay_sync : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure ServerRecvFrameInput where
  stream : ServerStreamState
  seq : Int
  terminal : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure ServerRecvFrameOutput where
  action : ServerFrameAction
  next_stream : ServerStreamState
  ack_seq : Option Int
  deriving DecidableEq, Repr, BEq, Inhabited

structure ServerRecvReplaySyncInput where
  stream : ServerStreamState
  synced_seq : Int
  deriving DecidableEq, Repr, BEq, Inhabited

structure ServerRecvReplaySyncOutput where
  action : ReplaySyncAction
  next_stream : ServerStreamState
  deriving DecidableEq, Repr, BEq, Inhabited

structure ClientWelcomeReplayInput where
  entries : List ReplayEntry
  acked_seq : Int
  next_seq : Int
  finished : Bool
  supports_replay_sync : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure ClientWelcomeReplayOutput where
  remaining_entries : List ReplayEntry
  emit_replay_sync : Bool
  replay_sync_seq : Option Int
  fully_acked : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure ClientRecvAckInput where
  entries : List ReplayEntry
  acked_seq : Int
  finished : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure ClientRecvAckOutput where
  remaining_entries : List ReplayEntry
  fully_acked : Bool
  deriving DecidableEq, Repr, BEq, Inhabited

structure WatchdogTickInput where
  mode : WatchdogMode
  now_ms : Int
  last_tick_ms : Int
  last_activity_ms : Int
  last_ping_sent_ms : Int
  ping_interval_ms : Int
  missed_ticks : Int
  max_missed_ticks : Int
  deriving DecidableEq, Repr, BEq, Inhabited

structure WatchdogTickOutput where
  action : WatchdogAction
  next_missed_ticks : Int
  next_last_tick_ms : Int
  tick_drift_ms : Int
  deriving DecidableEq, Repr, BEq, Inhabited

/-! ### Pure Kernel Functions -/

def negotiateVersion (inp : NegotiateVersionInput) : Option Int :=
  let pMin := inp.peer_min.getD inp.peer_max
  if inp.local_min < oneInt || inp.local_min > inp.local_max ||
      pMin < oneInt || pMin > inp.peer_max then
    none
  else
    let negotiated := if inp.peer_max ≤ inp.local_max then inp.peer_max else inp.local_max
    if negotiated < inp.local_min || negotiated > inp.local_max || negotiated < pMin then
      none
    else
      some negotiated

def evaluateInboundVersionGate (inp : InboundVersionGateInput) : InboundVersionGateOutput :=
  match inp.negotiated_version with
  | none => { decision := .Allow, rejected_field := none, required_version := none }
  | some neg =>
    let frameTooNew : Bool :=
      match inp.frame_since_version with
      | none => false
      | some fv => decide (neg < fv)
    if frameTooNew then
      { decision := .RejectFrameVersion, rejected_field := none, required_version := inp.frame_since_version }
    else
      match inp.fields.find? (fun fld => fld.present && decide (neg < fld.since_version)) with
      | none => { decision := .Allow, rejected_field := none, required_version := none }
      | some bad =>
        {
          decision := .RejectFieldVersion
          rejected_field := some bad.name
          required_version := some bad.since_version
        }

def outboundFieldStep (neg : Int) (acc : OutboundVersionGateOutput)
    (fld : OutboundFieldCheck) : OutboundVersionGateOutput :=
  if acc.decision != .Allow then
    acc
  else if neg < fld.since_version then
    match fld.presence with
    | .Absent => acc
    | .MaterializedDefault =>
      { acc with strip_fields := acc.strip_fields ++ [fld.name] }
    | .CallerProvided =>
      match fld.on_older_peer with
      | .Reject =>
        {
          decision := .RejectFieldVersion
          rejected_field := some fld.name
          required_version := some fld.since_version
          strip_fields := []
        }
      | .OmitIfDefault =>
        if fld.default_match == .MatchesDefault then
          { acc with strip_fields := acc.strip_fields ++ [fld.name] }
        else
          {
            decision := .RejectFieldVersion
            rejected_field := some fld.name
            required_version := some fld.since_version
            strip_fields := []
          }
      | .Omit =>
        if fld.wire_status == .WireRequired then
          {
            decision := .RejectFieldVersion
            rejected_field := some fld.name
            required_version := some fld.since_version
            strip_fields := []
          }
        else
          { acc with strip_fields := acc.strip_fields ++ [fld.name] }
  else
    acc

def evaluateOutboundVersionGate (inp : OutboundVersionGateInput) : OutboundVersionGateOutput :=
  let allowEmpty : OutboundVersionGateOutput := {
    decision := .Allow
    rejected_field := none
    required_version := none
    strip_fields := []
  }
  match inp.negotiated_version with
  | none => allowEmpty
  | some neg =>
    let frameTooNew : Bool :=
      match inp.frame_since_version with
      | none => false
      | some fv => decide (neg < fv)
    if frameTooNew then
      {
        decision := .RejectFrameVersion
        rejected_field := none
        required_version := inp.frame_since_version
        strip_fields := []
      }
    else
      inp.fields.foldl (outboundFieldStep neg) allowEmpty

def minNonTerminalRankStep (acc : Option Int) (entry : ReplayEntry) : Option Int :=
  if entry.terminal then
    acc
  else
    match entry.priority_rank with
    | none => acc
    | some r =>
      match acc with
      | none => some r
      | some br => some (if br ≤ r then br else r)

def replayEvictOne (inp : ReplayEvictInput) : List ReplayEntry :=
  let bestRank := inp.entries.foldl minNonTerminalRankStep none
  match bestRank with
  | some targetRank =>
    listRemoveFirstWhereSpec
      (fun cand =>
        !cand.terminal &&
          match cand.priority_rank with
          | none => false
          | some cr => cr == targetRank)
      inp.entries
  | none =>
    if inp.entries.any (fun e => !e.terminal) then
      listRemoveFirstWhereSpec (fun cand => !cand.terminal) inp.entries
    else if clampInt53 (Int.ofNat inp.entries.length) > oneInt then
      listRemoveFirstWhereSpec (fun cand => cand.terminal) inp.entries
    else
      inp.entries

def replayBufferPush (inp : ReplayPushInput) : List ReplayEntry :=
  let cap := if inp.max_frames ≥ oneInt then inp.max_frames else oneInt
  let newEntry : ReplayEntry := {
    seq := inp.seq
    priority_rank := inp.priority_rank
    terminal := inp.terminal
  }
  let pushed := inp.entries ++ [newEntry]
  if clampInt53 (Int.ofNat pushed.length) > cap then
    replayEvictOne { entries := pushed }
  else
    pushed

def replayBufferAck (inp : ReplayAckInput) : List ReplayEntry :=
  inp.entries.filter (fun entry => decide (entry.seq > inp.acked_seq))

def serverReconcileStreamReattach (inp : ServerReattachInput) : ServerStreamState :=
  let nextExpected := satAdd inp.stream.last_acked_seq oneInt
  let lastAfterMin :=
    match inp.reported_min_buffered_seq with
    | none => inp.stream.last_acked_seq
    | some minBuf =>
      if minBuf > nextExpected then
        let prevSeq := satSub minBuf oneInt
        if prevSeq ≤ inp.reported_last_seq then prevSeq else inp.reported_last_seq
      else
        inp.stream.last_acked_seq
  let reattachMaxBase :=
    if lastAfterMin ≥ inp.reported_last_seq then lastAfterMin else inp.reported_last_seq
  if inp.supports_replay_sync then
    {
      last_acked_seq := lastAfterMin
      reattach_max_seq := reattachMaxBase
      reattach_acked_seq := lastAfterMin
      sync_mode := .ReplaySyncReplaying
      tail_eviction_boundary := none
      reattached := true
    }
  else
    let emptyLegacy : Bool :=
      match inp.reported_buffered_count with
      | none => false
      | some cnt => cnt == zeroInt && decide (inp.reported_last_seq > lastAfterMin)
    if emptyLegacy then
      {
        last_acked_seq := inp.reported_last_seq
        reattach_max_seq := inp.reported_last_seq
        reattach_acked_seq := inp.reported_last_seq
        sync_mode := .Legacy
        tail_eviction_boundary := none
        reattached := true
      }
    else
      let tailBoundary : Option Int :=
        match inp.reported_max_buffered_seq with
        | none => none
        | some maxBuf =>
          if maxBuf < inp.reported_last_seq then
            some (if lastAfterMin ≥ maxBuf then lastAfterMin else maxBuf)
          else
            none
      {
        last_acked_seq := lastAfterMin
        reattach_max_seq := reattachMaxBase
        reattach_acked_seq := lastAfterMin
        sync_mode := .Legacy
        tail_eviction_boundary := tailBoundary
        reattached := true
      }

def serverRecvStreamFrame (inp : ServerRecvFrameInput) : ServerRecvFrameOutput :=
  let st := inp.stream
  if inp.seq ≤ st.last_acked_seq then
    if inp.terminal then
      { action := .CloseSequenceViolation, next_stream := st, ack_seq := none }
    else if st.sync_mode == .ReplaySyncReplaying && inp.seq > st.reattach_acked_seq then
      { action := .CloseSequenceViolation, next_stream := st, ack_seq := none }
    else
      { action := .DuplicateAck, next_stream := st, ack_seq := some st.last_acked_seq }
  else
    let expectedNext := satAdd st.last_acked_seq oneInt
    let isViolation : Bool :=
      match st.sync_mode with
      | .ReplaySyncReplaying => false
      | .ReplaySyncLive => inp.seq != expectedNext
      | .Legacy =>
        if inp.seq == expectedNext then
          false
        else if inp.seq ≤ st.reattach_max_seq then
          false
        else
          let tailJumpOk : Bool :=
            match st.tail_eviction_boundary with
            | none => false
            | some bnd =>
              decide (st.last_acked_seq ≥ bnd) &&
                decide (st.reattach_max_seq > st.last_acked_seq) &&
                inp.seq == satAdd st.reattach_max_seq oneInt
          !tailJumpOk
    if isViolation then
      { action := .CloseSequenceViolation, next_stream := st, ack_seq := none }
    else
      {
        action := .DeliverAndAck
        next_stream := { st with last_acked_seq := inp.seq }
        ack_seq := some inp.seq
      }

def serverRecvReplaySync (inp : ServerRecvReplaySyncInput) : ServerRecvReplaySyncOutput :=
  let st := inp.stream
  if st.sync_mode != .ReplaySyncReplaying || inp.synced_seq < st.last_acked_seq then
    { action := .CloseSequenceViolation, next_stream := st }
  else
    let finalSeq := if st.last_acked_seq ≥ inp.synced_seq then st.last_acked_seq else inp.synced_seq
    {
      action := .EnterLive
      next_stream := {
        last_acked_seq := finalSeq
        reattach_max_seq := finalSeq
        reattach_acked_seq := st.reattach_acked_seq
        sync_mode := .ReplaySyncLive
        tail_eviction_boundary := none
        reattached := st.reattached
      }
    }

def clientPlanWelcomeReplay (inp : ClientWelcomeReplayInput) : ClientWelcomeReplayOutput :=
  let remaining := replayBufferAck { entries := inp.entries, acked_seq := inp.acked_seq }
  let syncSeq : Option Int := if inp.supports_replay_sync then some inp.next_seq else none
  let fullyAcked : Bool := inp.finished && clampInt53 (Int.ofNat remaining.length) == zeroInt
  {
    remaining_entries := remaining
    emit_replay_sync := inp.supports_replay_sync
    replay_sync_seq := syncSeq
    fully_acked := fullyAcked
  }

def clientRecvStreamAck (inp : ClientRecvAckInput) : ClientRecvAckOutput :=
  let remaining := replayBufferAck { entries := inp.entries, acked_seq := inp.acked_seq }
  let fullyAcked : Bool := inp.finished && clampInt53 (Int.ofNat remaining.length) == zeroInt
  {
    remaining_entries := remaining
    fully_acked := fullyAcked
  }

def evaluateWatchdogTick (inp : WatchdogTickInput) : WatchdogTickOutput :=
  let tickDrift := satSub (satSub inp.now_ms inp.last_tick_ms) inp.ping_interval_ms
  if satMul tickDrift fourInt > satMul inp.ping_interval_ms threeInt then
    {
      action := .StallDeferred
      next_missed_ticks := inp.missed_ticks
      next_last_tick_ms := inp.now_ms
      tick_drift_ms := tickDrift
    }
  else
    match inp.mode with
    | .ServerPing =>
      if inp.max_missed_ticks > zeroInt &&
          inp.last_ping_sent_ms > zeroInt &&
          inp.last_ping_sent_ms > inp.last_activity_ms then
        let nextMissed := satAdd inp.missed_ticks oneInt
        if nextMissed ≥ inp.max_missed_ticks then
          {
            action := .CloseHeartbeatTimeout
            next_missed_ticks := nextMissed
            next_last_tick_ms := inp.now_ms
            tick_drift_ms := tickDrift
          }
        else
          {
            action := .SendPing
            next_missed_ticks := nextMissed
            next_last_tick_ms := inp.now_ms
            tick_drift_ms := tickDrift
          }
      else
        {
          action := .SendPing
          next_missed_ticks := inp.missed_ticks
          next_last_tick_ms := inp.now_ms
          tick_drift_ms := tickDrift
        }
    | .ClientSilence =>
      if inp.max_missed_ticks > zeroInt &&
          satSub inp.now_ms inp.last_activity_ms ≥ inp.ping_interval_ms then
        let nextMissed := satAdd inp.missed_ticks oneInt
        if nextMissed ≥ inp.max_missed_ticks then
          {
            action := .CloseHeartbeatTimeout
            next_missed_ticks := nextMissed
            next_last_tick_ms := inp.now_ms
            tick_drift_ms := tickDrift
          }
        else
          {
            action := .KeepWaiting
            next_missed_ticks := nextMissed
            next_last_tick_ms := inp.now_ms
            tick_drift_ms := tickDrift
          }
      else
        {
          action := .KeepWaiting
          next_missed_ticks := inp.missed_ticks
          next_last_tick_ms := inp.now_ms
          tick_drift_ms := tickDrift
        }

end TypedEndpoints.Kernels.DuplexKernelSpec
