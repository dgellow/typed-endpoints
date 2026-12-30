import TypedEndpoints.KernelIR.Eval
import TypedEndpoints.KernelIR.EvalLemmas
import TypedEndpoints.Kernels.DuplexKernelSpec
import TypedEndpoints.Kernels.DuplexKernelIR
import TypedEndpoints.WireCore.QueryEvolution
import TypedEndpoints.EngineCore.DuplexFixed

/-! # Kernels.DuplexKernelProofs — Universal IR Equivalence, Safety & Multi-Step Reachability Proofs

Machine-checked Lean 4 kernel proofs (standard axioms `propext`, `Classical.choice`,
`Quot.sound` only; zero `sorry`) closing the end-to-end trust chain for `DuplexKernel`:

1. **Static Validity:** `duplexModule_valid : checkModule duplexModule = .ok ()`.
2. **Universal IR Equivalence (all 12 functions):**
   `∀ inp, evalModuleFn duplexModule fn (enc inp) = .ok (enc (DuplexKernelSpec.fn inp))`
   proved universally over all symbolic strings, integers, and lists via
   `KernelIR.EvalLemmas`.
3. **Protocol & Safety Theorems (refining `DuplexFixed.lean` & `WireCore.QueryEvolution`):**
   - `negotiateVersion_sound`: highest common version in both `[local_min..local_max]`
     and `[peer_min..peer_max]`.
   - `outbound_gate_omit_if_default_sound` & `outbound_gate_omit_not_wire_required`:
     exact refinement of `WireCore.QueryEvolution.safeDowngrade_omitted_field_matches_default`.
   - `replayBufferPush_capacity`, `replayBufferPush_preserves_strict_seq`,
     `replayBufferPush_preserves_newest_terminal`, and `replayEvictOne_preserves_terminals`:
     bounded capacity, strictly ascending `seq`, and terminal protection.
   - `serverRecvStreamFrame_monotone_and_no_dup` & `serverRecvReplaySync_guards`:
     monotonic acks, duplicate suppression, strict `Live` sequence check, and
     `DuplexFixed.serverRecvSync` guard soundness.
   - `duplexTrace_sound`: multi-step inductive reachability over arbitrary sequences
     of emits, priority evictions, disconnects, `hello` reattaches, replay drains,
     `replay_sync` barriers, and acks proving ZERO false `4005`, monotonic watermarks,
     strictly ascending replay buffers, and terminal-frame preservation.
   - `evaluateWatchdogTick_stall_defers_eviction`: event-loop stalls never cause
     false `4006` eviction.
-/

namespace TypedEndpoints.Kernels.DuplexKernelProofs

open TypedEndpoints.KernelIR
open TypedEndpoints.Kernels.DuplexKernelSpec
open TypedEndpoints.Kernels.DuplexKernelIR

/-! ## 1. Canonical `toKVal` Encoders -/

def encOptInt : Option Int → KVal
  | none => .none
  | some n => .some (.int n)

def encOptStr : Option String → KVal
  | none => .none
  | some s => .some (.str s)

def encStrList (xs : List String) : KVal :=
  .listVal (xs.map KVal.str)

def encOlderPeerPolicy : OlderPeerPolicy → KVal
  | .Reject => .enumVal "OlderPeerPolicy" "Reject"
  | .Omit => .enumVal "OlderPeerPolicy" "Omit"
  | .OmitIfDefault => .enumVal "OlderPeerPolicy" "OmitIfDefault"

def encInboundGateKind : InboundGateKind → KVal
  | .Allow => .enumVal "InboundGateKind" "Allow"
  | .RejectFrameVersion => .enumVal "InboundGateKind" "RejectFrameVersion"
  | .RejectFieldVersion => .enumVal "InboundGateKind" "RejectFieldVersion"

def encOutboundFieldPresence : OutboundFieldPresence → KVal
  | .Absent => .enumVal "OutboundFieldPresence" "Absent"
  | .MaterializedDefault => .enumVal "OutboundFieldPresence" "MaterializedDefault"
  | .CallerProvided => .enumVal "OutboundFieldPresence" "CallerProvided"

def encWireFieldStatus : WireFieldStatus → KVal
  | .NotInSchema => .enumVal "WireFieldStatus" "NotInSchema"
  | .WireOptional => .enumVal "WireFieldStatus" "WireOptional"
  | .WireRequired => .enumVal "WireFieldStatus" "WireRequired"

def encDefaultMatchStatus : DefaultMatchStatus → KVal
  | .NoDefault => .enumVal "DefaultMatchStatus" "NoDefault"
  | .MatchesDefault => .enumVal "DefaultMatchStatus" "MatchesDefault"
  | .DiffersFromDefault => .enumVal "DefaultMatchStatus" "DiffersFromDefault"

def encOutboundGateKind : OutboundGateKind → KVal
  | .Allow => .enumVal "OutboundGateKind" "Allow"
  | .RejectFrameVersion => .enumVal "OutboundGateKind" "RejectFrameVersion"
  | .RejectFieldVersion => .enumVal "OutboundGateKind" "RejectFieldVersion"

def encStreamSyncMode : StreamSyncMode → KVal
  | .Legacy => .enumVal "StreamSyncMode" "Legacy"
  | .ReplaySyncReplaying => .enumVal "StreamSyncMode" "ReplaySyncReplaying"
  | .ReplaySyncLive => .enumVal "StreamSyncMode" "ReplaySyncLive"

def encServerFrameAction : ServerFrameAction → KVal
  | .DeliverAndAck => .enumVal "ServerFrameAction" "DeliverAndAck"
  | .DuplicateAck => .enumVal "ServerFrameAction" "DuplicateAck"
  | .CloseSequenceViolation => .enumVal "ServerFrameAction" "CloseSequenceViolation"

def encReplaySyncAction : ReplaySyncAction → KVal
  | .EnterLive => .enumVal "ReplaySyncAction" "EnterLive"
  | .CloseSequenceViolation => .enumVal "ReplaySyncAction" "CloseSequenceViolation"

def encWatchdogMode : WatchdogMode → KVal
  | .ServerPing => .enumVal "WatchdogMode" "ServerPing"
  | .ClientSilence => .enumVal "WatchdogMode" "ClientSilence"

def encWatchdogAction : WatchdogAction → KVal
  | .StallDeferred => .enumVal "WatchdogAction" "StallDeferred"
  | .SendPing => .enumVal "WatchdogAction" "SendPing"
  | .KeepWaiting => .enumVal "WatchdogAction" "KeepWaiting"
  | .CloseHeartbeatTimeout => .enumVal "WatchdogAction" "CloseHeartbeatTimeout"

def encNegotiateVersionInput (i : NegotiateVersionInput) : KVal :=
  .structVal "NegotiateVersionInput" [
    ("local_min", .int i.local_min),
    ("local_max", .int i.local_max),
    ("peer_min", encOptInt i.peer_min),
    ("peer_max", .int i.peer_max)
  ]

def encInboundFieldCheck (c : InboundFieldCheck) : KVal :=
  .structVal "InboundFieldCheck" [
    ("name", .str c.name),
    ("since_version", .int c.since_version),
    ("present", .bool c.present)
  ]

def encInboundVersionGateInput (i : InboundVersionGateInput) : KVal :=
  .structVal "InboundVersionGateInput" [
    ("negotiated_version", encOptInt i.negotiated_version),
    ("frame_since_version", encOptInt i.frame_since_version),
    ("fields", .listVal (i.fields.map encInboundFieldCheck))
  ]

def encInboundVersionGateOutput (o : InboundVersionGateOutput) : KVal :=
  .structVal "InboundVersionGateOutput" [
    ("decision", encInboundGateKind o.decision),
    ("rejected_field", encOptStr o.rejected_field),
    ("required_version", encOptInt o.required_version)
  ]

def encOutboundFieldCheck (c : OutboundFieldCheck) : KVal :=
  .structVal "OutboundFieldCheck" [
    ("name", .str c.name),
    ("since_version", .int c.since_version),
    ("on_older_peer", encOlderPeerPolicy c.on_older_peer),
    ("presence", encOutboundFieldPresence c.presence),
    ("wire_status", encWireFieldStatus c.wire_status),
    ("default_match", encDefaultMatchStatus c.default_match)
  ]

def encOutboundVersionGateInput (i : OutboundVersionGateInput) : KVal :=
  .structVal "OutboundVersionGateInput" [
    ("negotiated_version", encOptInt i.negotiated_version),
    ("frame_since_version", encOptInt i.frame_since_version),
    ("fields", .listVal (i.fields.map encOutboundFieldCheck))
  ]

def encOutboundVersionGateOutput (o : OutboundVersionGateOutput) : KVal :=
  .structVal "OutboundVersionGateOutput" [
    ("decision", encOutboundGateKind o.decision),
    ("rejected_field", encOptStr o.rejected_field),
    ("required_version", encOptInt o.required_version),
    ("strip_fields", encStrList o.strip_fields)
  ]

def encReplayEntry (e : ReplayEntry) : KVal :=
  .structVal "ReplayEntry" [
    ("seq", .int e.seq),
    ("priority_rank", encOptInt e.priority_rank),
    ("terminal", .bool e.terminal)
  ]

def encReplayEvictInput (i : ReplayEvictInput) : KVal :=
  .structVal "ReplayEvictInput" [
    ("entries", .listVal (i.entries.map encReplayEntry))
  ]

def encReplayPushInput (i : ReplayPushInput) : KVal :=
  .structVal "ReplayPushInput" [
    ("entries", .listVal (i.entries.map encReplayEntry)),
    ("max_frames", .int i.max_frames),
    ("seq", .int i.seq),
    ("priority_rank", encOptInt i.priority_rank),
    ("terminal", .bool i.terminal)
  ]

def encReplayAckInput (i : ReplayAckInput) : KVal :=
  .structVal "ReplayAckInput" [
    ("entries", .listVal (i.entries.map encReplayEntry)),
    ("acked_seq", .int i.acked_seq)
  ]

def encServerStreamState (s : ServerStreamState) : KVal :=
  .structVal "ServerStreamState" [
    ("last_acked_seq", .int s.last_acked_seq),
    ("reattach_max_seq", .int s.reattach_max_seq),
    ("reattach_acked_seq", .int s.reattach_acked_seq),
    ("sync_mode", encStreamSyncMode s.sync_mode),
    ("tail_eviction_boundary", encOptInt s.tail_eviction_boundary),
    ("reattached", .bool s.reattached)
  ]

def encServerReattachInput (i : ServerReattachInput) : KVal :=
  .structVal "ServerReattachInput" [
    ("stream", encServerStreamState i.stream),
    ("reported_last_seq", .int i.reported_last_seq),
    ("reported_min_buffered_seq", encOptInt i.reported_min_buffered_seq),
    ("reported_max_buffered_seq", encOptInt i.reported_max_buffered_seq),
    ("reported_buffered_count", encOptInt i.reported_buffered_count),
    ("supports_replay_sync", .bool i.supports_replay_sync)
  ]

def encServerRecvFrameInput (i : ServerRecvFrameInput) : KVal :=
  .structVal "ServerRecvFrameInput" [
    ("stream", encServerStreamState i.stream),
    ("seq", .int i.seq),
    ("terminal", .bool i.terminal)
  ]

def encServerRecvFrameOutput (o : ServerRecvFrameOutput) : KVal :=
  .structVal "ServerRecvFrameOutput" [
    ("action", encServerFrameAction o.action),
    ("next_stream", encServerStreamState o.next_stream),
    ("ack_seq", encOptInt o.ack_seq)
  ]

def encServerRecvReplaySyncInput (i : ServerRecvReplaySyncInput) : KVal :=
  .structVal "ServerRecvReplaySyncInput" [
    ("stream", encServerStreamState i.stream),
    ("synced_seq", .int i.synced_seq)
  ]

def encServerRecvReplaySyncOutput (o : ServerRecvReplaySyncOutput) : KVal :=
  .structVal "ServerRecvReplaySyncOutput" [
    ("action", encReplaySyncAction o.action),
    ("next_stream", encServerStreamState o.next_stream)
  ]

def encClientWelcomeReplayInput (i : ClientWelcomeReplayInput) : KVal :=
  .structVal "ClientWelcomeReplayInput" [
    ("entries", .listVal (i.entries.map encReplayEntry)),
    ("acked_seq", .int i.acked_seq),
    ("next_seq", .int i.next_seq),
    ("finished", .bool i.finished),
    ("supports_replay_sync", .bool i.supports_replay_sync)
  ]

def encClientWelcomeReplayOutput (o : ClientWelcomeReplayOutput) : KVal :=
  .structVal "ClientWelcomeReplayOutput" [
    ("remaining_entries", .listVal (o.remaining_entries.map encReplayEntry)),
    ("emit_replay_sync", .bool o.emit_replay_sync),
    ("replay_sync_seq", encOptInt o.replay_sync_seq),
    ("fully_acked", .bool o.fully_acked)
  ]

def encClientRecvAckInput (i : ClientRecvAckInput) : KVal :=
  .structVal "ClientRecvAckInput" [
    ("entries", .listVal (i.entries.map encReplayEntry)),
    ("acked_seq", .int i.acked_seq),
    ("finished", .bool i.finished)
  ]

def encClientRecvAckOutput (o : ClientRecvAckOutput) : KVal :=
  .structVal "ClientRecvAckOutput" [
    ("remaining_entries", .listVal (o.remaining_entries.map encReplayEntry)),
    ("fully_acked", .bool o.fully_acked)
  ]

def encWatchdogTickInput (i : WatchdogTickInput) : KVal :=
  .structVal "WatchdogTickInput" [
    ("mode", encWatchdogMode i.mode),
    ("now_ms", .int i.now_ms),
    ("last_tick_ms", .int i.last_tick_ms),
    ("last_activity_ms", .int i.last_activity_ms),
    ("last_ping_sent_ms", .int i.last_ping_sent_ms),
    ("ping_interval_ms", .int i.ping_interval_ms),
    ("missed_ticks", .int i.missed_ticks),
    ("max_missed_ticks", .int i.max_missed_ticks)
  ]

def encWatchdogTickOutput (o : WatchdogTickOutput) : KVal :=
  .structVal "WatchdogTickOutput" [
    ("action", encWatchdogAction o.action),
    ("next_missed_ticks", .int o.next_missed_ticks),
    ("next_last_tick_ms", .int o.next_last_tick_ms),
    ("tick_drift_ms", .int o.tick_drift_ms)
  ]

/-! ## 2. Universal IR Equivalence Proofs (All 12 Functions) -/

private def duplexConstEnv : KEnv := [
  ("ZERO", .int 0),
  ("ONE", .int 1),
  ("STALL_NUMERATOR", .int 3),
  ("STALL_DENOMINATOR", .int 4)
]

private theorem evalModuleConsts_duplex : evalModuleConsts duplexModule = duplexConstEnv := rfl

private theorem findFn_negotiate_version :
    duplexModule.fns.find? (fun fn => fn.name == "negotiate_version") = some fnNegotiateVersion := rfl
private theorem findFn_evaluate_inbound_version_gate :
    duplexModule.fns.find? (fun fn => fn.name == "evaluate_inbound_version_gate") = some fnEvaluateInboundVersionGate := rfl
private theorem findFn_evaluate_outbound_field :
    duplexModule.fns.find? (fun fn => fn.name == "evaluate_outbound_field") = some fnEvaluateOutboundField := rfl
private theorem findFn_evaluate_outbound_version_gate :
    duplexModule.fns.find? (fun fn => fn.name == "evaluate_outbound_version_gate") = some fnEvaluateOutboundVersionGate := rfl
private theorem findFn_replay_best_priority_rank :
    duplexModule.fns.find? (fun fn => fn.name == "replay_best_priority_rank") = some fnReplayBestPriorityRank := rfl
private theorem findFn_replay_evict_unranked :
    duplexModule.fns.find? (fun fn => fn.name == "replay_evict_unranked") = some fnReplayEvictUnranked := rfl
private theorem findFn_replay_evict_one :
    duplexModule.fns.find? (fun fn => fn.name == "replay_evict_one") = some fnReplayEvictOne := rfl
private theorem findFn_replay_buffer_push :
    duplexModule.fns.find? (fun fn => fn.name == "replay_buffer_push") = some fnReplayBufferPush := rfl
private theorem findFn_replay_buffer_ack :
    duplexModule.fns.find? (fun fn => fn.name == "replay_buffer_ack") = some fnReplayBufferAck := rfl
private theorem findFn_server_reconcile_stream_reattach :
    duplexModule.fns.find? (fun fn => fn.name == "server_reconcile_stream_reattach") = some fnServerReconcileStreamReattach := rfl
private theorem findFn_server_recv_stream_frame :
    duplexModule.fns.find? (fun fn => fn.name == "server_recv_stream_frame") = some fnServerRecvStreamFrame := rfl
private theorem findFn_server_recv_replay_sync :
    duplexModule.fns.find? (fun fn => fn.name == "server_recv_replay_sync") = some fnServerRecvReplaySync := rfl
private theorem findFn_client_plan_welcome_replay :
    duplexModule.fns.find? (fun fn => fn.name == "client_plan_welcome_replay") = some fnClientPlanWelcomeReplay := rfl
private theorem findFn_client_recv_stream_ack :
    duplexModule.fns.find? (fun fn => fn.name == "client_recv_stream_ack") = some fnClientRecvStreamAck := rfl
private theorem findFn_evaluate_watchdog_tick :
    duplexModule.fns.find? (fun fn => fn.name == "evaluate_watchdog_tick") = some fnEvaluateWatchdogTick := rfl

private theorem evalCall_negotiate_version (fuel : Nat) (inp : NegotiateVersionInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "negotiate_version" (encNegotiateVersionInput inp) =
      .ok (encOptInt (negotiateVersion inp)) := by
  unfold evalCall; rw [findFn_negotiate_version]
  dsimp only [fnNegotiateVersion, negotiateVersion]
  set pMin := inp.peer_min.getD inp.peer_max
  apply evalExprWith_letIn (rv := .int pMin)
  · cases hpm : inp.peer_min with
    | none =>
      apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encNegotiateVersionInput, hpm, encOptInt])
      simp [pMin, hpm, evalExprWith, lookupVal, encNegotiateVersionInput]
    | some pm =>
      apply evalExprWith_matchOption_some (v := .int pm)
        (by simp [evalExprWith, lookupVal, encNegotiateVersionInput, hpm, encOptInt])
      simp [pMin, hpm, evalExprWith, lookupVal]
  · set badRange : Bool :=
      decide (inp.local_min < oneInt) || decide (inp.local_min > inp.local_max) ||
        (decide (pMin < oneInt) || decide (pMin > inp.peer_max))
    apply evalExprWith_ifThenElse (b := badRange)
    · apply evalExprWith_or
      · apply evalExprWith_or
        · exact evalExprWith_lt_int (by simp [evalExprWith, lookupVal, encNegotiateVersionInput])
            (by simp [evalExprWith, lookupVal, duplexConstEnv, oneInt])
        · exact evalExprWith_gt_int (by simp [evalExprWith, lookupVal, encNegotiateVersionInput])
            (by simp [evalExprWith, lookupVal, encNegotiateVersionInput])
      · apply evalExprWith_or
        · exact evalExprWith_lt_int (by simp [evalExprWith, lookupVal])
            (by simp [evalExprWith, lookupVal, duplexConstEnv, oneInt])
        · exact evalExprWith_gt_int (by simp [evalExprWith, lookupVal])
            (by simp [evalExprWith, lookupVal, encNegotiateVersionInput])
    · cases hbad : badRange with
      | true =>
        have hbad' : (decide (inp.local_min < oneInt) || decide (inp.local_min > inp.local_max) ||
            decide (pMin < oneInt) || decide (pMin > inp.peer_max)) = true := by
          simpa [badRange, Bool.or_assoc] using hbad
        simp [hbad', evalExprWith, encOptInt]
      | false =>
        have hbad' : (decide (inp.local_min < oneInt) || decide (inp.local_min > inp.local_max) ||
            decide (pMin < oneInt) || decide (pMin > inp.peer_max)) = false := by
          simpa [badRange, Bool.or_assoc] using hbad
        simp only [hbad', Bool.false_eq_true, ↓reduceIte]
        set negotiated := if inp.peer_max ≤ inp.local_max then inp.peer_max else inp.local_max
        apply evalExprWith_letIn (rv := .int negotiated)
        · exact evalExprWith_min (by simp [evalExprWith, lookupVal, encNegotiateVersionInput])
            (by simp [evalExprWith, lookupVal, encNegotiateVersionInput])
        · set outOfRange : Bool :=
            decide (negotiated < inp.local_min) || decide (negotiated > inp.local_max) ||
              decide (negotiated < pMin)
          apply evalExprWith_ifThenElse (b := outOfRange)
          · apply evalExprWith_or
            · apply evalExprWith_or
              · exact evalExprWith_lt_int (by simp [evalExprWith, lookupVal])
                  (by simp [evalExprWith, lookupVal, encNegotiateVersionInput])
              · exact evalExprWith_gt_int (by simp [evalExprWith, lookupVal])
                  (by simp [evalExprWith, lookupVal, encNegotiateVersionInput])
            · exact evalExprWith_lt_int (by simp [evalExprWith, lookupVal])
                (by simp [evalExprWith, lookupVal])
          · cases hoor : outOfRange <;>
              simp [evalExprWith, lookupVal, encOptInt]

theorem eval_negotiate_version (inp : NegotiateVersionInput) :
    evalModuleFn duplexModule "negotiate_version" (encNegotiateVersionInput inp) =
      .ok (encOptInt (negotiateVersion inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_negotiate_version duplexModule.fns.length inp

private theorem evalCall_evaluate_inbound_version_gate (fuel : Nat) (inp : InboundVersionGateInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "evaluate_inbound_version_gate"
      (encInboundVersionGateInput inp) = .ok (encInboundVersionGateOutput (evaluateInboundVersionGate inp)) := by
  unfold evalCall; rw [findFn_evaluate_inbound_version_gate]
  dsimp only [fnEvaluateInboundVersionGate, evaluateInboundVersionGate]
  cases hneg : inp.negotiated_version with
  | none =>
    apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encInboundVersionGateInput, hneg, encOptInt])
    simp [evalExprWith, evalFieldExprs, encInboundVersionGateOutput, encInboundGateKind, encOptStr, encOptInt]
  | some neg =>
    apply evalExprWith_matchOption_some (v := .int neg)
      (by simp [evalExprWith, lookupVal, encInboundVersionGateInput, hneg, encOptInt])
    set frameTooNew : Bool :=
      match inp.frame_since_version with | none => false | some fv => decide (neg < fv)
    apply evalExprWith_letIn (rv := .bool frameTooNew)
    · cases hfv : inp.frame_since_version with
      | none =>
        apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encInboundVersionGateInput, hfv, encOptInt])
        simp [frameTooNew, hfv, evalExprWith]
      | some fv =>
        apply evalExprWith_matchOption_some (v := .int fv)
          (by simp [evalExprWith, lookupVal, encInboundVersionGateInput, hfv, encOptInt])
        simpa [frameTooNew, hfv] using evalExprWith_lt_int
          (c := duplexConstEnv) (ce := evalCall duplexConstEnv duplexModule.fns fuel)
          (env := [("fv", .int fv), ("neg", .int neg), ("inp", encInboundVersionGateInput inp)])
          (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal])
    · apply evalExprWith_ifThenElse (b := frameTooNew) (by simp [evalExprWith, lookupVal])
      have hRest : ∀ (hfvFalse : frameTooNew = false),
          evalExprWith duplexConstEnv (evalCall duplexConstEnv duplexModule.fns fuel)
            [("frame_too_new", .bool false), ("neg", .int neg), ("inp", encInboundVersionGateInput inp)]
            (.matchOption
              (.listFind (f (v "inp") "fields") "fld"
                (.bin .and (f (v "fld") "present") (.bin .lt (v "neg") (f (v "fld") "since_version"))))
              (.structLit "InboundVersionGateOutput" [
                ("decision", .enumLit "InboundGateKind" "Allow"),
                ("rejected_field", .none .string),
                ("required_version", .none .int)
              ])
              "bad"
              (.structLit "InboundVersionGateOutput" [
                ("decision", .enumLit "InboundGateKind" "RejectFieldVersion"),
                ("rejected_field", .some (f (v "bad") "name")),
                ("required_version", .some (f (v "bad") "since_version"))
              ])) =
          .ok (encInboundVersionGateOutput
            (match inp.fields.find? (fun fld => fld.present && decide (neg < fld.since_version)) with
            | none => { decision := .Allow, rejected_field := none, required_version := none }
            | some bad => { decision := .RejectFieldVersion, rejected_field := some bad.name, required_version := some bad.since_version })) := by
        intro _
        have hFind := evalExprWith_listFind (c := duplexConstEnv)
          (ce := evalCall duplexConstEnv duplexModule.fns fuel)
          (env := [("frame_too_new", .bool false), ("neg", .int neg), ("inp", encInboundVersionGateInput inp)])
          (xs := .field (.var "inp") "fields") (binder := "fld")
          (pred := .bin .and (.field (.var "fld") "present") (.bin .lt (.var "neg") (.field (.var "fld") "since_version")))
          encInboundFieldCheck (fun fld => fld.present && decide (neg < fld.since_version)) (ls := inp.fields)
          (by simp [evalExprWith, lookupVal, encInboundVersionGateInput])
          (fun fld => evalExprWith_and
            (by simp [evalExprWith, lookupVal, encInboundFieldCheck])
            (evalExprWith_lt_int (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal, encInboundFieldCheck])))
        cases hres : inp.fields.find? (fun fld => fld.present && decide (neg < fld.since_version)) with
        | none =>
          rw [hres] at hFind
          apply evalExprWith_matchOption_none hFind
          simp [evalExprWith, evalFieldExprs, encInboundVersionGateOutput, encInboundGateKind, encOptStr, encOptInt]
        | some bad =>
          rw [hres] at hFind
          apply evalExprWith_matchOption_some hFind
          simp [evalExprWith, evalFieldExprs, lookupVal, encInboundFieldCheck,
            encInboundVersionGateOutput, encInboundGateKind, encOptStr, encOptInt]
      cases hfv : inp.frame_since_version with
      | none =>
        have hftn : frameTooNew = false := by simp [frameTooNew, hfv]
        simp only [hftn, Bool.false_eq_true, ↓reduceIte]
        exact hRest hftn
      | some fv =>
        by_cases hlt : neg < fv
        · have hftn : frameTooNew = true := by simp [frameTooNew, hfv, hlt]
          simp [hftn, hlt, evalExprWith, evalFieldExprs, lookupVal, encInboundVersionGateInput,
            encInboundVersionGateOutput, encInboundGateKind, encOptStr, hfv]
        · have hftn : frameTooNew = false := by simp [frameTooNew, hfv, hlt]
          simp only [hftn, hlt, decide_false, Bool.false_eq_true, ↓reduceIte]
          exact hRest hftn

theorem eval_evaluate_inbound_version_gate (inp : InboundVersionGateInput) :
    evalModuleFn duplexModule "evaluate_inbound_version_gate" (encInboundVersionGateInput inp) =
      .ok (encInboundVersionGateOutput (evaluateInboundVersionGate inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_evaluate_inbound_version_gate duplexModule.fns.length inp

private theorem evalCall_evaluate_outbound_field (fuel : Nat) (neg : Int)
    (acc : OutboundVersionGateOutput) (fld : OutboundFieldCheck) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "evaluate_outbound_field"
      (.structVal "OutboundFieldEvalInput" [
        ("acc", encOutboundVersionGateOutput acc),
        ("negotiated_version", .int neg),
        ("field", encOutboundFieldCheck fld)
      ]) = .ok (encOutboundVersionGateOutput (outboundFieldStep neg acc fld)) := by
  unfold evalCall; rw [findFn_evaluate_outbound_field]
  dsimp only [fnEvaluateOutboundField, outboundFieldStep]
  apply evalExprWith_letIn (rv := encOutboundVersionGateOutput acc)
  · simp [evalExprWith, lookupVal]
  · apply evalExprWith_letIn (rv := encOutboundFieldCheck fld)
    · simp [evalExprWith, lookupVal]
    · set skip : Bool :=
        (acc.decision != .Allow) || (decide (neg ≥ fld.since_version) || (fld.presence == .Absent))
      apply evalExprWith_ifThenElse (b := skip)
      · apply evalExprWith_or
        · cases hd : acc.decision <;>
            (simp [hd, evalExprWith, lookupVal, encOutboundVersionGateOutput, encOutboundGateKind,
              evalBin, kValEq, bne]; rfl)
        · apply evalExprWith_or
          · exact evalExprWith_ge_int (by simp [evalExprWith, lookupVal])
              (by simp [evalExprWith, lookupVal, encOutboundFieldCheck])
          · cases hpr : fld.presence <;>
              (simp [hpr, evalExprWith, lookupVal, encOutboundFieldCheck, encOutboundFieldPresence,
                evalBin, kValEq]; rfl)
      · cases hd : acc.decision with
        | RejectFrameVersion =>
          have hsk : skip = true := by simp only [skip, hd]; rfl
          have hne : (OutboundGateKind.RejectFrameVersion != OutboundGateKind.Allow) = true := rfl
          simp [hsk, hne, evalExprWith, lookupVal]
        | RejectFieldVersion =>
          have hsk : skip = true := by simp only [skip, hd]; rfl
          have hne : (OutboundGateKind.RejectFieldVersion != OutboundGateKind.Allow) = true := rfl
          simp [hsk, hne, evalExprWith, lookupVal]
        | Allow =>
          by_cases hlt : neg < fld.since_version
          · have hge : ¬(neg ≥ fld.since_version) := by omega
            cases hpr : fld.presence with
            | Absent =>
              have hsk : skip = true := by simp only [skip, hd, hpr, hge, decide_false]; rfl
              have hallow : (OutboundGateKind.Allow != OutboundGateKind.Allow) = false := rfl
              simp [hsk, hallow, hlt, evalExprWith, lookupVal]
            | MaterializedDefault =>
              have hsk : skip = false := by simp only [skip, hd, hge, hpr, decide_false]; rfl
              simp only [hsk, hlt, Bool.false_eq_true, ↓reduceIte]
              set shouldStrip : Bool :=
                (fld.presence == .MaterializedDefault) ||
                  (((fld.on_older_peer == .Omit) && (fld.wire_status != .WireRequired)) ||
                   ((fld.on_older_peer == .OmitIfDefault) && (fld.default_match == .MatchesDefault)))
              apply evalExprWith_letIn (rv := .bool shouldStrip)
              · apply evalExprWith_or
                · simp [hpr, evalExprWith, lookupVal, encOutboundFieldCheck, encOutboundFieldPresence,
                    evalBin, kValEq]; rfl
                · apply evalExprWith_or
                  · apply evalExprWith_and
                    · cases hop : fld.on_older_peer <;>
                        (simp [hop, evalExprWith, lookupVal, encOutboundFieldCheck, encOlderPeerPolicy,
                          evalBin, kValEq]; rfl)
                    · cases hws : fld.wire_status <;>
                        (simp [hws, evalExprWith, lookupVal, encOutboundFieldCheck, encWireFieldStatus,
                          evalBin, kValEq, bne]; rfl)
                  · apply evalExprWith_and
                    · cases hop : fld.on_older_peer <;>
                        (simp [hop, evalExprWith, lookupVal, encOutboundFieldCheck, encOlderPeerPolicy,
                          evalBin, kValEq]; rfl)
                    · cases hdm : fld.default_match <;>
                        (simp [hdm, evalExprWith, lookupVal, encOutboundFieldCheck, encDefaultMatchStatus,
                          evalBin, kValEq]; rfl)
              · have hss : shouldStrip = true := by simp only [shouldStrip, hpr]; rfl
                apply evalExprWith_ifThenElse (b := true) (by simp [hss, evalExprWith, lookupVal])
                have hallow : (OutboundGateKind.Allow != OutboundGateKind.Allow) = false := rfl
                simp [hd, hallow, evalExprWith, evalFieldExprs, lookupVal, encOutboundVersionGateOutput,
                  encOutboundFieldCheck, encStrList, updateFieldList]
            | CallerProvided =>
              have hsk : skip = false := by simp only [skip, hd, hge, hpr, decide_false]; rfl
              simp only [hsk, hlt, Bool.false_eq_true, ↓reduceIte]
              set shouldStrip : Bool :=
                (fld.presence == .MaterializedDefault) ||
                  (((fld.on_older_peer == .Omit) && (fld.wire_status != .WireRequired)) ||
                   ((fld.on_older_peer == .OmitIfDefault) && (fld.default_match == .MatchesDefault)))
              apply evalExprWith_letIn (rv := .bool shouldStrip)
              · apply evalExprWith_or
                · simp [hpr, evalExprWith, lookupVal, encOutboundFieldCheck, encOutboundFieldPresence,
                    evalBin, kValEq]; rfl
                · apply evalExprWith_or
                  · apply evalExprWith_and
                    · cases hop : fld.on_older_peer <;>
                        (simp [hop, evalExprWith, lookupVal, encOutboundFieldCheck, encOlderPeerPolicy,
                          evalBin, kValEq]; rfl)
                    · cases hws : fld.wire_status <;>
                        (simp [hws, evalExprWith, lookupVal, encOutboundFieldCheck, encWireFieldStatus,
                          evalBin, kValEq, bne]; rfl)
                  · apply evalExprWith_and
                    · cases hop : fld.on_older_peer <;>
                        (simp [hop, evalExprWith, lookupVal, encOutboundFieldCheck, encOlderPeerPolicy,
                          evalBin, kValEq]; rfl)
                    · cases hdm : fld.default_match <;>
                        (simp [hdm, evalExprWith, lookupVal, encOutboundFieldCheck, encDefaultMatchStatus,
                          evalBin, kValEq]; rfl)
              · apply evalExprWith_ifThenElse (b := shouldStrip) (by simp [evalExprWith, lookupVal])
                have hallow : (OutboundGateKind.Allow != OutboundGateKind.Allow) = false := rfl
                cases hop : fld.on_older_peer with
                | Reject =>
                  have hss : shouldStrip = false := by simp only [shouldStrip, hpr, hop]; rfl
                  simp [hss, hallow, evalExprWith, evalFieldExprs, lookupVal, encOutboundFieldCheck,
                    encOutboundVersionGateOutput, encOutboundGateKind, encOptStr, encOptInt, encStrList]
                | Omit =>
                  cases hws : fld.wire_status with
                  | WireRequired =>
                    have hss : shouldStrip = false := by simp only [shouldStrip, hpr, hop, hws]; rfl
                    have hwr : (WireFieldStatus.WireRequired == WireFieldStatus.WireRequired) = true := rfl
                    simp [hss, hallow, hwr, evalExprWith, evalFieldExprs, lookupVal, encOutboundFieldCheck,
                      encOutboundVersionGateOutput, encOutboundGateKind, encOptStr, encOptInt, encStrList]
                  | NotInSchema =>
                    have hss : shouldStrip = true := by simp only [shouldStrip, hpr, hop, hws]; rfl
                    have hwr : (WireFieldStatus.NotInSchema == WireFieldStatus.WireRequired) = false := rfl
                    simp [hd, hss, hallow, hwr, evalExprWith, evalFieldExprs, lookupVal, encOutboundFieldCheck,
                      encOutboundVersionGateOutput, encStrList, updateFieldList]
                  | WireOptional =>
                    have hss : shouldStrip = true := by simp only [shouldStrip, hpr, hop, hws]; rfl
                    have hwr : (WireFieldStatus.WireOptional == WireFieldStatus.WireRequired) = false := rfl
                    simp [hd, hss, hallow, hwr, evalExprWith, evalFieldExprs, lookupVal, encOutboundFieldCheck,
                      encOutboundVersionGateOutput, encStrList, updateFieldList]
                | OmitIfDefault =>
                  cases hdm : fld.default_match with
                  | MatchesDefault =>
                    have hss : shouldStrip = true := by simp only [shouldStrip, hpr, hop, hdm]; rfl
                    have hmd : (DefaultMatchStatus.MatchesDefault == DefaultMatchStatus.MatchesDefault) = true := rfl
                    simp [hd, hss, hallow, hmd, evalExprWith, evalFieldExprs, lookupVal, encOutboundFieldCheck,
                      encOutboundVersionGateOutput, encStrList, updateFieldList]
                  | NoDefault =>
                    have hss : shouldStrip = false := by simp only [shouldStrip, hpr, hop, hdm]; rfl
                    have hmd : (DefaultMatchStatus.NoDefault == DefaultMatchStatus.MatchesDefault) = false := rfl
                    simp [hss, hallow, hmd, evalExprWith, evalFieldExprs, lookupVal, encOutboundFieldCheck,
                      encOutboundVersionGateOutput, encOutboundGateKind, encOptStr, encOptInt, encStrList]
                  | DiffersFromDefault =>
                    have hss : shouldStrip = false := by simp only [shouldStrip, hpr, hop, hdm]; rfl
                    have hmd : (DefaultMatchStatus.DiffersFromDefault == DefaultMatchStatus.MatchesDefault) = false := rfl
                    simp [hss, hallow, hmd, evalExprWith, evalFieldExprs, lookupVal, encOutboundFieldCheck,
                      encOutboundVersionGateOutput, encOutboundGateKind, encOptStr, encOptInt, encStrList]
          · have hge : neg ≥ fld.since_version := by omega
            have hsk : skip = true := by simp only [skip, hd, hge, decide_true]; rfl
            have hallow : (OutboundGateKind.Allow != OutboundGateKind.Allow) = false := rfl
            simp [hsk, hallow, hlt, evalExprWith, lookupVal]

private theorem evalCall_evaluate_outbound_version_gate (fuel : Nat) (inp : OutboundVersionGateInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 2) "evaluate_outbound_version_gate"
      (encOutboundVersionGateInput inp) = .ok (encOutboundVersionGateOutput (evaluateOutboundVersionGate inp)) := by
  unfold evalCall; rw [findFn_evaluate_outbound_version_gate]
  dsimp only [fnEvaluateOutboundVersionGate, evaluateOutboundVersionGate]
  set allowEmpty : OutboundVersionGateOutput := {
    decision := .Allow, rejected_field := none, required_version := none, strip_fields := []
  }
  apply evalExprWith_letIn (rv := encOutboundVersionGateOutput allowEmpty)
  · simp [allowEmpty, evalExprWith, evalFieldExprs, encOutboundVersionGateOutput,
      encOutboundGateKind, encOptStr, encOptInt, encStrList]
  · cases hneg : inp.negotiated_version with
    | none =>
      apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encOutboundVersionGateInput, hneg, encOptInt])
      simp [evalExprWith, lookupVal]
    | some neg =>
      apply evalExprWith_matchOption_some (v := .int neg)
        (by simp [evalExprWith, lookupVal, encOutboundVersionGateInput, hneg, encOptInt])
      set frameTooNew : Bool :=
        match inp.frame_since_version with | none => false | some fv => decide (neg < fv)
      apply evalExprWith_letIn (rv := .bool frameTooNew)
      · cases hfv : inp.frame_since_version with
        | none =>
          apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encOutboundVersionGateInput, hfv, encOptInt])
          simp [frameTooNew, hfv, evalExprWith]
        | some fv =>
          apply evalExprWith_matchOption_some (v := .int fv)
            (by simp [evalExprWith, lookupVal, encOutboundVersionGateInput, hfv, encOptInt])
          simpa [frameTooNew, hfv] using evalExprWith_lt_int
            (c := duplexConstEnv) (ce := evalCall duplexConstEnv duplexModule.fns (fuel + 1))
            (env := [("fv", .int fv), ("neg", .int neg), ("allow_empty", encOutboundVersionGateOutput allowEmpty),
                     ("inp", encOutboundVersionGateInput inp)])
            (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal])
      · apply evalExprWith_ifThenElse (b := frameTooNew) (by simp [evalExprWith, lookupVal])
        have hFold : ∀ (hfvFalse : frameTooNew = false),
            evalExprWith duplexConstEnv (evalCall duplexConstEnv duplexModule.fns (fuel + 1))
              [("frame_too_new", .bool false), ("neg", .int neg),
               ("allow_empty", encOutboundVersionGateOutput allowEmpty),
               ("inp", encOutboundVersionGateInput inp)]
              (.listFold (f (v "inp") "fields") (v "allow_empty") "acc" "fld"
                (.call "evaluate_outbound_field"
                  (.structLit "OutboundFieldEvalInput" [
                    ("acc", v "acc"),
                    ("negotiated_version", v "neg"),
                    ("field", v "fld")
                  ]))) =
            .ok (encOutboundVersionGateOutput (inp.fields.foldl (outboundFieldStep neg) allowEmpty)) := by
          intro _
          apply evalExprWith_listFold encOutboundFieldCheck encOutboundVersionGateOutput (outboundFieldStep neg)
          · simp [evalExprWith, lookupVal, encOutboundVersionGateInput]
          · simp [evalExprWith, lookupVal]
          · intro acc fld
            apply evalExprWith_call (av := .structVal "OutboundFieldEvalInput" [
              ("acc", encOutboundVersionGateOutput acc),
              ("negotiated_version", .int neg),
              ("field", encOutboundFieldCheck fld)
            ])
            · simp [evalExprWith, evalFieldExprs, lookupVal]
            · exact evalCall_evaluate_outbound_field fuel neg acc fld
        cases hfv : inp.frame_since_version with
        | none =>
          have hftn : frameTooNew = false := by simp [frameTooNew, hfv]
          simp only [hftn, Bool.false_eq_true, ↓reduceIte]
          exact hFold hftn
        | some fv =>
          by_cases hlt : neg < fv
          · have hftn : frameTooNew = true := by simp [frameTooNew, hfv, hlt]
            simp [hftn, hlt, hfv, evalExprWith, evalFieldExprs, lookupVal, encOutboundVersionGateInput,
              encOutboundVersionGateOutput, encOutboundGateKind, encOptStr, encStrList]
          · have hftn : frameTooNew = false := by simp [frameTooNew, hfv, hlt]
            simp only [hftn, hlt, decide_false, Bool.false_eq_true, ↓reduceIte]
            exact hFold hftn

theorem eval_evaluate_outbound_version_gate (inp : OutboundVersionGateInput) :
    evalModuleFn duplexModule "evaluate_outbound_version_gate" (encOutboundVersionGateInput inp) =
      .ok (encOutboundVersionGateOutput (evaluateOutboundVersionGate inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_evaluate_outbound_version_gate (duplexModule.fns.length - 1) inp

private theorem evalCall_replay_best_priority_rank (fuel : Nat) (inp : ReplayEvictInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "replay_best_priority_rank" (encReplayEvictInput inp) =
      .ok (encOptInt (inp.entries.foldl minNonTerminalRankStep none)) := by
  unfold evalCall; rw [findFn_replay_best_priority_rank]
  dsimp only [fnReplayBestPriorityRank]
  apply evalExprWith_listFold encReplayEntry encOptInt minNonTerminalRankStep
  · simp [evalExprWith, lookupVal, encReplayEvictInput]
  · simp [evalExprWith, encOptInt]
  · intro acc entry
    dsimp only [minNonTerminalRankStep]
    apply evalExprWith_ifThenElse (b := entry.terminal)
    · simp [evalExprWith, lookupVal, encReplayEntry]
    · cases hterm : entry.terminal with
      | true => simp [evalExprWith, lookupVal]
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte]
        cases hpr : entry.priority_rank with
        | none =>
          apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encReplayEntry, hpr, encOptInt])
          simp [evalExprWith, lookupVal]
        | some r =>
          apply evalExprWith_matchOption_some (v := .int r)
            (by simp [evalExprWith, lookupVal, encReplayEntry, hpr, encOptInt])
          cases hacc : acc with
          | none =>
            apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encOptInt])
            simp [evalExprWith, lookupVal, encOptInt]
          | some br =>
            apply evalExprWith_matchOption_some (v := .int br) (by simp [evalExprWith, lookupVal, encOptInt])
            have hmin := evalExprWith_min (c := duplexConstEnv)
              (ce := evalCall duplexConstEnv duplexModule.fns fuel)
              (env := [("cur_best", .int br), ("rank_val", .int r), ("entry", encReplayEntry entry),
                       ("acc", encOptInt (some br)), ("inp", encReplayEvictInput inp)])
              (a := .var "cur_best") (b := .var "rank_val") (na := br) (nb := r)
              (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal])
            unfold evalExprWith
            rw [hmin]
            rfl

private theorem evalCall_replay_evict_unranked (fuel : Nat) (inp : ReplayEvictInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "replay_evict_unranked" (encReplayEvictInput inp) =
      .ok (.listVal (
        (if inp.entries.any (fun e => !e.terminal) then
          listRemoveFirstWhereSpec (fun e => !e.terminal) inp.entries
        else if clampInt53 (Int.ofNat inp.entries.length) > oneInt then
          listRemoveFirstWhereSpec (fun e => e.terminal) inp.entries
        else inp.entries).map encReplayEntry)) := by
  unfold evalCall; rw [findFn_replay_evict_unranked]
  dsimp only [fnReplayEvictUnranked]
  apply evalExprWith_ifThenElse (b := inp.entries.any (fun e => !e.terminal))
  · apply evalExprWith_listAny encReplayEntry (fun e => !e.terminal)
    · simp [evalExprWith, lookupVal, encReplayEvictInput]
    · intro e; exact evalExprWith_not (by simp [evalExprWith, lookupVal, encReplayEntry])
  · cases hany : inp.entries.any (fun e => !e.terminal) with
    | true =>
      simp only [↓reduceIte]
      apply evalExprWith_listRemoveFirstWhere encReplayEntry (fun cand => !cand.terminal)
      · simp [evalExprWith, lookupVal, encReplayEvictInput]
      · intro cand; exact evalExprWith_not (by simp [evalExprWith, lookupVal, encReplayEntry])
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte]
      apply evalExprWith_ifThenElse (b := decide (clampInt53 (Int.ofNat inp.entries.length) > oneInt))
      · exact evalExprWith_gt_int
          (by simp [evalExprWith, lookupVal, encReplayEvictInput, List.length_map])
          (by simp [evalExprWith, lookupVal, duplexConstEnv, oneInt])
      · by_cases hgt : clampInt53 (Int.ofNat inp.entries.length) > oneInt
        · simp only [hgt, decide_true, ↓reduceIte]
          apply evalExprWith_listRemoveFirstWhere encReplayEntry (fun cand => cand.terminal)
          · simp [evalExprWith, lookupVal, encReplayEvictInput]
          · intro cand; simp [evalExprWith, lookupVal, encReplayEntry]
        · simp only [hgt, decide_false, Bool.false_eq_true, ↓reduceIte]
          simp [evalExprWith, lookupVal, encReplayEvictInput]

private theorem evalCall_replay_evict_one (fuel : Nat) (inp : ReplayEvictInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 2) "replay_evict_one" (encReplayEvictInput inp) =
      .ok (.listVal ((replayEvictOne inp).map encReplayEntry)) := by
  unfold evalCall; rw [findFn_replay_evict_one]
  dsimp only [fnReplayEvictOne, replayEvictOne]
  set bestRank := inp.entries.foldl minNonTerminalRankStep none
  apply evalExprWith_letIn (rv := encOptInt bestRank)
  · apply evalExprWith_call (av := encReplayEvictInput inp)
    · simp [evalExprWith, evalFieldExprs, lookupVal, encReplayEvictInput]
    · exact evalCall_replay_best_priority_rank fuel inp
  · cases hbr : bestRank with
    | some targetRank =>
      apply evalExprWith_matchOption_some (v := .int targetRank) (by simp [evalExprWith, lookupVal, encOptInt])
      apply evalExprWith_listRemoveFirstWhere encReplayEntry
        (fun cand => !cand.terminal && match cand.priority_rank with | none => false | some cr => cr == targetRank)
      · simp [evalExprWith, lookupVal, encReplayEvictInput]
      · intro cand
        apply evalExprWith_and
        · exact evalExprWith_not (by simp [evalExprWith, lookupVal, encReplayEntry])
        · cases hpr : cand.priority_rank with
          | none =>
            apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encReplayEntry, hpr, encOptInt])
            simp [evalExprWith]
          | some cr =>
            apply evalExprWith_matchOption_some (v := .int cr)
              (by simp [evalExprWith, lookupVal, encReplayEntry, hpr, encOptInt])
            exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal])
    | none =>
      apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encOptInt])
      apply evalExprWith_call (av := encReplayEvictInput inp)
      · simp [evalExprWith, evalFieldExprs, lookupVal, encReplayEvictInput]
      · exact evalCall_replay_evict_unranked fuel inp

theorem eval_replay_evict_one (inp : ReplayEvictInput) :
    evalModuleFn duplexModule "replay_evict_one" (encReplayEvictInput inp) =
      .ok (.listVal ((replayEvictOne inp).map encReplayEntry)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_replay_evict_one (duplexModule.fns.length - 1) inp

private theorem evalCall_replay_buffer_push (fuel : Nat) (inp : ReplayPushInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 3) "replay_buffer_push" (encReplayPushInput inp) =
      .ok (.listVal ((replayBufferPush inp).map encReplayEntry)) := by
  unfold evalCall; rw [findFn_replay_buffer_push]
  dsimp only [fnReplayBufferPush, replayBufferPush]
  set cap := if inp.max_frames ≥ oneInt then inp.max_frames else oneInt
  apply evalExprWith_letIn (rv := .int cap)
  · exact evalExprWith_max (by simp [evalExprWith, lookupVal, encReplayPushInput])
      (by simp [evalExprWith, lookupVal, duplexConstEnv, oneInt])
  · set newEntry : ReplayEntry := { seq := inp.seq, priority_rank := inp.priority_rank, terminal := inp.terminal }
    set pushed := inp.entries ++ [newEntry]
    apply evalExprWith_letIn (rv := .listVal (pushed.map encReplayEntry))
    · simp [pushed, newEntry, evalExprWith, evalFieldExprs, lookupVal, encReplayPushInput,
        encReplayEntry, List.map_append]
    · apply evalExprWith_ifThenElse (b := decide (clampInt53 (Int.ofNat pushed.length) > cap))
      · exact evalExprWith_gt_int
          (by simp [evalExprWith, lookupVal, List.length_map])
          (by simp [evalExprWith, lookupVal])
      · by_cases hgt : clampInt53 (Int.ofNat pushed.length) > cap
        · simp only [hgt, decide_true, ↓reduceIte]
          apply evalExprWith_call (av := encReplayEvictInput { entries := pushed })
          · simp [evalExprWith, evalFieldExprs, lookupVal, encReplayEvictInput]
          · exact evalCall_replay_evict_one fuel { entries := pushed }
        · simp only [hgt, decide_false, Bool.false_eq_true, ↓reduceIte]
          simp [evalExprWith, lookupVal]

theorem eval_replay_buffer_push (inp : ReplayPushInput) :
    evalModuleFn duplexModule "replay_buffer_push" (encReplayPushInput inp) =
      .ok (.listVal ((replayBufferPush inp).map encReplayEntry)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_replay_buffer_push (duplexModule.fns.length - 2) inp

private theorem evalCall_replay_buffer_ack (fuel : Nat) (inp : ReplayAckInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "replay_buffer_ack" (encReplayAckInput inp) =
      .ok (.listVal ((replayBufferAck inp).map encReplayEntry)) := by
  unfold evalCall; rw [findFn_replay_buffer_ack]
  dsimp only [fnReplayBufferAck, replayBufferAck]
  apply evalExprWith_listFilter encReplayEntry (fun entry => decide (entry.seq > inp.acked_seq))
  · simp [evalExprWith, lookupVal, encReplayAckInput]
  · intro entry
    exact evalExprWith_gt_int (by simp [evalExprWith, lookupVal, encReplayEntry])
      (by simp [evalExprWith, lookupVal, encReplayAckInput])

theorem eval_replay_buffer_ack (inp : ReplayAckInput) :
    evalModuleFn duplexModule "replay_buffer_ack" (encReplayAckInput inp) =
      .ok (.listVal ((replayBufferAck inp).map encReplayEntry)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_replay_buffer_ack duplexModule.fns.length inp

private theorem evalCall_server_reconcile_stream_reattach (fuel : Nat) (inp : ServerReattachInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "server_reconcile_stream_reattach"
      (encServerReattachInput inp) = .ok (encServerStreamState (serverReconcileStreamReattach inp)) := by
  unfold evalCall; rw [findFn_server_reconcile_stream_reattach]
  dsimp only [fnServerReconcileStreamReattach, serverReconcileStreamReattach]
  set nextExpected := satAdd inp.stream.last_acked_seq oneInt
  apply evalExprWith_letIn (rv := .int nextExpected)
  · exact evalExprWith_add
      (by simp [evalExprWith, lookupVal, encServerReattachInput, encServerStreamState])
      (by simp [evalExprWith, lookupVal, duplexConstEnv, oneInt])
  · set lastAfterMin :=
      match inp.reported_min_buffered_seq with
      | none => inp.stream.last_acked_seq
      | some minBuf =>
        if minBuf > nextExpected then
          let prevSeq := satSub minBuf oneInt
          if prevSeq ≤ inp.reported_last_seq then prevSeq else inp.reported_last_seq
        else inp.stream.last_acked_seq
    apply evalExprWith_letIn (rv := .int lastAfterMin)
    · cases hmin : inp.reported_min_buffered_seq with
      | none =>
        apply evalExprWith_matchOption_none (by simp [evalExprWith, lookupVal, encServerReattachInput, hmin, encOptInt])
        simp [lastAfterMin, hmin, evalExprWith, lookupVal, encServerReattachInput, encServerStreamState]
      | some minBuf =>
        apply evalExprWith_matchOption_some (v := .int minBuf)
          (by simp [evalExprWith, lookupVal, encServerReattachInput, hmin, encOptInt])
        apply evalExprWith_ifThenElse (b := decide (minBuf > nextExpected))
        · exact evalExprWith_gt_int (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal])
        · by_cases hgt : minBuf > nextExpected
          · simp only [hgt, decide_true, ↓reduceIte]
            simpa [lastAfterMin, hmin, hgt] using evalExprWith_min
              (c := duplexConstEnv) (ce := evalCall duplexConstEnv duplexModule.fns fuel)
              (env := [("min_buf", .int minBuf), ("next_expected", .int nextExpected),
                       ("inp", encServerReattachInput inp)])
              (evalExprWith_sub (by simp [evalExprWith, lookupVal])
                (by simp [evalExprWith, lookupVal, duplexConstEnv, oneInt]))
              (by simp [evalExprWith, lookupVal, encServerReattachInput])
          · simp [lastAfterMin, hmin, hgt, evalExprWith, lookupVal, encServerReattachInput, encServerStreamState]
    · set reattachMaxBase := if lastAfterMin ≥ inp.reported_last_seq then lastAfterMin else inp.reported_last_seq
      apply evalExprWith_letIn (rv := .int reattachMaxBase)
      · exact evalExprWith_max (by simp [evalExprWith, lookupVal])
          (by simp [evalExprWith, lookupVal, encServerReattachInput])
      · apply evalExprWith_ifThenElse (b := inp.supports_replay_sync)
        · simp [evalExprWith, lookupVal, encServerReattachInput]
        · cases hsup : inp.supports_replay_sync with
          | true =>
            cases hmin : inp.reported_min_buffered_seq <;>
              simp [lastAfterMin, reattachMaxBase, hmin, evalExprWith, evalFieldExprs, lookupVal,
                encServerStreamState, encStreamSyncMode, encOptInt]
          | false =>
            simp only [Bool.false_eq_true, ↓reduceIte]
            set emptyLegacy : Bool :=
              match inp.reported_buffered_count with
              | none => false
              | some cnt => cnt == zeroInt && decide (inp.reported_last_seq > lastAfterMin)
            apply evalExprWith_letIn (rv := .bool emptyLegacy)
            · cases hcnt : inp.reported_buffered_count with
              | none =>
                apply evalExprWith_matchOption_none
                  (by simp [evalExprWith, lookupVal, encServerReattachInput, hcnt, encOptInt])
                simp [emptyLegacy, hcnt, evalExprWith]
              | some cnt =>
                apply evalExprWith_matchOption_some (v := .int cnt)
                  (by simp [evalExprWith, lookupVal, encServerReattachInput, hcnt, encOptInt])
                simpa [emptyLegacy, hcnt] using evalExprWith_and
                  (c := duplexConstEnv) (ce := evalCall duplexConstEnv duplexModule.fns fuel)
                  (env := [("cnt", .int cnt), ("reattach_max_base", .int reattachMaxBase),
                           ("last_after_min", .int lastAfterMin), ("next_expected", .int nextExpected),
                           ("inp", encServerReattachInput inp)])
                  (evalExprWith_eq_int (by simp [evalExprWith, lookupVal])
                    (by simp [evalExprWith, lookupVal, duplexConstEnv, zeroInt]))
                  (evalExprWith_gt_int (by simp [evalExprWith, lookupVal, encServerReattachInput])
                    (by simp [evalExprWith, lookupVal]))
            · apply evalExprWith_ifThenElse (b := emptyLegacy) (by simp [evalExprWith, lookupVal])
              have hTailBranch : ∀ (hempFalse : emptyLegacy = false),
                  evalExprWith duplexConstEnv (evalCall duplexConstEnv duplexModule.fns fuel)
                    [("empty_legacy", .bool false), ("reattach_max_base", .int reattachMaxBase),
                     ("last_after_min", .int lastAfterMin), ("next_expected", .int nextExpected),
                     ("inp", encServerReattachInput inp)]
                    (.letIn "tail_boundary"
                      (.matchOption (f (v "inp") "reported_max_buffered_seq")
                        (.none .int)
                        "max_buf"
                        (.ifThenElse
                          (.bin .lt (v "max_buf") (f (v "inp") "reported_last_seq"))
                          (.some (.bin .max (v "last_after_min") (v "max_buf")))
                          (.none .int)))
                      (.structLit "ServerStreamState" [
                        ("last_acked_seq", v "last_after_min"),
                        ("reattach_max_seq", v "reattach_max_base"),
                        ("reattach_acked_seq", v "last_after_min"),
                        ("sync_mode", .enumLit "StreamSyncMode" "Legacy"),
                        ("tail_eviction_boundary", v "tail_boundary"),
                        ("reattached", .litBool true)
                      ])) =
                  .ok (encServerStreamState {
                    last_acked_seq := lastAfterMin
                    reattach_max_seq := reattachMaxBase
                    reattach_acked_seq := lastAfterMin
                    sync_mode := .Legacy
                    tail_eviction_boundary :=
                      match inp.reported_max_buffered_seq with
                      | none => none
                      | some maxBuf =>
                        if maxBuf < inp.reported_last_seq then
                          some (if lastAfterMin ≥ maxBuf then lastAfterMin else maxBuf)
                        else none
                    reattached := true
                  }) := by
                intro _
                set tailBoundary : Option Int :=
                  match inp.reported_max_buffered_seq with
                  | none => none
                  | some maxBuf =>
                    if maxBuf < inp.reported_last_seq then
                      some (if lastAfterMin ≥ maxBuf then lastAfterMin else maxBuf)
                    else none
                apply evalExprWith_letIn (rv := encOptInt tailBoundary)
                · cases hmax : inp.reported_max_buffered_seq with
                  | none =>
                    apply evalExprWith_matchOption_none
                      (by simp [evalExprWith, lookupVal, encServerReattachInput, hmax, encOptInt])
                    simp [tailBoundary, hmax, evalExprWith, encOptInt]
                  | some maxBuf =>
                    apply evalExprWith_matchOption_some (v := .int maxBuf)
                      (by simp [evalExprWith, lookupVal, encServerReattachInput, hmax, encOptInt])
                    apply evalExprWith_ifThenElse (b := decide (maxBuf < inp.reported_last_seq))
                    · exact evalExprWith_lt_int (by simp [evalExprWith, lookupVal])
                        (by simp [evalExprWith, lookupVal, encServerReattachInput])
                    · by_cases hlt : maxBuf < inp.reported_last_seq
                      · simp only [hlt, decide_true, ↓reduceIte]
                        have hmx := evalExprWith_max (c := duplexConstEnv)
                          (ce := evalCall duplexConstEnv duplexModule.fns fuel)
                          (env := [("max_buf", .int maxBuf), ("empty_legacy", .bool false),
                                   ("reattach_max_base", .int reattachMaxBase),
                                   ("last_after_min", .int lastAfterMin), ("next_expected", .int nextExpected),
                                   ("inp", encServerReattachInput inp)])
                          (a := .var "last_after_min") (b := .var "max_buf") (na := lastAfterMin) (nb := maxBuf)
                          (by simp [evalExprWith, lookupVal]) (by simp [evalExprWith, lookupVal])
                        have htb : tailBoundary = some (if lastAfterMin ≥ maxBuf then lastAfterMin else maxBuf) := by
                          simp [tailBoundary, hmax, hlt]
                        rw [htb]
                        unfold evalExprWith
                        rw [hmx]
                        rfl
                      · simp [tailBoundary, hmax, hlt, evalExprWith, encOptInt]
                · simp [evalExprWith, evalFieldExprs, lookupVal, encServerStreamState, encStreamSyncMode]
              cases hcnt : inp.reported_buffered_count with
              | none =>
                have hemp : emptyLegacy = false := by simp [emptyLegacy, hcnt]
                simp only [hemp, Bool.false_eq_true, ↓reduceIte]
                have h := hTailBranch hemp
                cases hmin : inp.reported_min_buffered_seq <;> cases hmax : inp.reported_max_buffered_seq <;>
                  simpa [lastAfterMin, reattachMaxBase, hmin, hmax] using h
              | some cnt =>
                by_cases hcond : (cnt == zeroInt && decide (inp.reported_last_seq > lastAfterMin)) = true
                · have hemp : emptyLegacy = true := by simp [emptyLegacy, hcnt, hcond]
                  cases hmin : inp.reported_min_buffered_seq <;>
                    (simp only [lastAfterMin, hmin] at hcond;
                     simp [hemp, hcnt, hmin, hcond, evalExprWith, evalFieldExprs, lookupVal, encServerReattachInput,
                       encServerStreamState, encStreamSyncMode, encOptInt])
                · have hcondF : (cnt == zeroInt && decide (inp.reported_last_seq > lastAfterMin)) = false := by
                    cases hc : (cnt == zeroInt && decide (inp.reported_last_seq > lastAfterMin))
                    · rfl
                    · exact absurd hc hcond
                  have hemp : emptyLegacy = false := by simp [emptyLegacy, hcnt, hcondF]
                  have h := hTailBranch hemp
                  cases hmin : inp.reported_min_buffered_seq <;> cases hmax : inp.reported_max_buffered_seq <;>
                    (simp only [lastAfterMin, hmin] at hcondF;
                     simp only [hemp, hcondF, Bool.false_eq_true, ↓reduceIte];
                     simpa [lastAfterMin, reattachMaxBase, hmin, hmax] using h)

theorem eval_server_reconcile_stream_reattach (inp : ServerReattachInput) :
    evalModuleFn duplexModule "server_reconcile_stream_reattach" (encServerReattachInput inp) =
      .ok (encServerStreamState (serverReconcileStreamReattach inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_server_reconcile_stream_reattach duplexModule.fns.length inp

private theorem evalCall_server_recv_stream_frame (fuel : Nat) (inp : ServerRecvFrameInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "server_recv_stream_frame"
      (encServerRecvFrameInput inp) = .ok (encServerRecvFrameOutput (serverRecvStreamFrame inp)) := by
  unfold evalCall; rw [findFn_server_recv_stream_frame]
  dsimp only [fnServerRecvStreamFrame, serverRecvStreamFrame]
  set st := inp.stream
  apply evalExprWith_letIn (rv := encServerStreamState st)
  · simp [st, evalExprWith, lookupVal, encServerRecvFrameInput]
  · apply evalExprWith_ifThenElse (b := decide (inp.seq ≤ st.last_acked_seq))
    · exact evalExprWith_le_int (by simp [evalExprWith, lookupVal, encServerRecvFrameInput])
        (by simp [evalExprWith, lookupVal, encServerStreamState])
    · by_cases hle : inp.seq ≤ st.last_acked_seq
      · simp only [hle, decide_true, ↓reduceIte]
        set badDup : Bool :=
          inp.terminal || ((st.sync_mode == .ReplaySyncReplaying) && decide (inp.seq > st.reattach_acked_seq))
        apply evalExprWith_ifThenElse (b := badDup)
        · apply evalExprWith_or
          · simp [evalExprWith, lookupVal, encServerRecvFrameInput]
          · apply evalExprWith_and
            · cases hm : st.sync_mode <;>
                (simp [hm, evalExprWith, lookupVal, encServerStreamState, encStreamSyncMode, evalBin, kValEq]; rfl)
            · exact evalExprWith_gt_int (by simp [evalExprWith, lookupVal, encServerRecvFrameInput])
                (by simp [evalExprWith, lookupVal, encServerStreamState])
        · cases hterm : inp.terminal with
          | true =>
            have hbd : badDup = true := by simp [badDup, hterm]
            simp [hbd, evalExprWith, evalFieldExprs, lookupVal, encServerRecvFrameOutput,
              encServerFrameAction, encOptInt]
          | false =>
            cases hbr : ((st.sync_mode == .ReplaySyncReplaying) && decide (inp.seq > st.reattach_acked_seq)) <;>
              (have hbd : badDup = ((st.sync_mode == .ReplaySyncReplaying) && decide (inp.seq > st.reattach_acked_seq)) := by
                 simp [badDup, hterm];
               simp [hbd, hbr, evalExprWith, evalFieldExprs, lookupVal, encServerStreamState,
                 encServerRecvFrameOutput, encServerFrameAction, encOptInt])
      · simp only [hle, decide_false, Bool.false_eq_true, ↓reduceIte]
        set expectedNext := satAdd st.last_acked_seq oneInt
        apply evalExprWith_letIn (rv := .int expectedNext)
        · exact evalExprWith_add (by simp [evalExprWith, lookupVal, encServerStreamState])
            (by simp [evalExprWith, lookupVal, duplexConstEnv, oneInt])
        · set isViolation : Bool :=
            match st.sync_mode with
            | .ReplaySyncReplaying => false
            | .ReplaySyncLive => inp.seq != expectedNext
            | .Legacy =>
              if inp.seq == expectedNext then false
              else if inp.seq ≤ st.reattach_max_seq then false
              else
                !(match st.tail_eviction_boundary with
                  | none => false
                  | some bnd =>
                    decide (st.last_acked_seq ≥ bnd) &&
                      decide (st.reattach_max_seq > st.last_acked_seq) &&
                      inp.seq == satAdd st.reattach_max_seq oneInt)
          apply evalExprWith_letIn (rv := .bool isViolation)
          · cases hmode : st.sync_mode with
            | ReplaySyncReplaying =>
              apply evalExprWith_matchEnum (variant := "ReplaySyncReplaying")
                (hs := by simp [evalExprWith, lookupVal, encServerStreamState, hmode, encStreamSyncMode])
                (ha := rfl)
              simp [isViolation, hmode, evalExprWith]
            | ReplaySyncLive =>
              apply evalExprWith_matchEnum (variant := "ReplaySyncLive")
                (hs := by simp [evalExprWith, lookupVal, encServerStreamState, hmode, encStreamSyncMode])
                (ha := rfl)
              simpa [isViolation, hmode] using evalExprWith_ne_int
                (c := duplexConstEnv) (ce := evalCall duplexConstEnv duplexModule.fns fuel)
                (env := [("expected_next", .int expectedNext), ("st", encServerStreamState st),
                         ("inp", encServerRecvFrameInput inp)])
                (by simp [evalExprWith, lookupVal, encServerRecvFrameInput])
                (by simp [evalExprWith, lookupVal])
            | Legacy =>
              apply evalExprWith_matchEnum (variant := "Legacy")
                (hs := by simp [evalExprWith, lookupVal, encServerStreamState, hmode, encStreamSyncMode])
                (ha := rfl)
              apply evalExprWith_ifThenElse (b := ((inp.seq == expectedNext) || decide (inp.seq ≤ st.reattach_max_seq)))
              · apply evalExprWith_or
                · exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal, encServerRecvFrameInput])
                    (by simp [evalExprWith, lookupVal])
                · exact evalExprWith_le_int (by simp [evalExprWith, lookupVal, encServerRecvFrameInput])
                    (by simp [evalExprWith, lookupVal, encServerStreamState])
              · cases heq1 : (inp.seq == expectedNext) with
                | true => simp [isViolation, hmode, heq1, evalExprWith]
                | false =>
                  by_cases hrm : inp.seq ≤ st.reattach_max_seq
                  · simp [isViolation, hmode, heq1, hrm, evalExprWith]
                  · simp only [hrm, decide_false, Bool.or_self, Bool.false_eq_true, ↓reduceIte]
                    have hTail : evalExprWith duplexConstEnv (evalCall duplexConstEnv duplexModule.fns fuel)
                        [("expected_next", .int expectedNext), ("st", encServerStreamState st),
                         ("inp", encServerRecvFrameInput inp)]
                        (.matchOption (.field (.var "st") "tail_eviction_boundary") (.litBool false) "bnd"
                          (.bin .and (.bin .ge (.field (.var "st") "last_acked_seq") (.var "bnd"))
                            (.bin .and (.bin .gt (.field (.var "st") "reattach_max_seq") (.field (.var "st") "last_acked_seq"))
                              (.bin .eq (.field (.var "inp") "seq") (.bin .add (.field (.var "st") "reattach_max_seq") (.constRef "ONE"))))))
                        = .ok (.bool (match st.tail_eviction_boundary with
                          | none => false
                          | some bnd =>
                            decide (st.last_acked_seq ≥ bnd) &&
                              (decide (st.reattach_max_seq > st.last_acked_seq) &&
                               inp.seq == satAdd st.reattach_max_seq oneInt))) := by
                      cases hbnd : st.tail_eviction_boundary with
                      | none =>
                        apply evalExprWith_matchOption_none
                          (by simp [evalExprWith, lookupVal, encServerStreamState, hbnd, encOptInt])
                        rfl
                      | some bnd =>
                        apply evalExprWith_matchOption_some (v := .int bnd)
                          (by simp [evalExprWith, lookupVal, encServerStreamState, hbnd, encOptInt])
                        apply evalExprWith_and
                        · exact evalExprWith_ge_int (by simp [evalExprWith, lookupVal, encServerStreamState])
                            (by simp [evalExprWith, lookupVal])
                        · apply evalExprWith_and
                          · exact evalExprWith_gt_int (by simp [evalExprWith, lookupVal, encServerStreamState])
                              (by simp [evalExprWith, lookupVal, encServerStreamState])
                          · exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal, encServerRecvFrameInput])
                              (evalExprWith_add (by simp [evalExprWith, lookupVal, encServerStreamState])
                                (by simp [evalExprWith, lookupVal, duplexConstEnv, oneInt]))
                    have hNot := evalExprWith_not hTail
                    simpa [isViolation, hmode, heq1, hrm, Bool.and_assoc] using hNot
          · apply evalExprWith_ifThenElse (b := isViolation) (by simp [evalExprWith, lookupVal])
            have hT : isViolation = true →
                evalExprWith duplexConstEnv (evalCall duplexConstEnv duplexModule.fns fuel)
                  [("is_violation", .bool true), ("expected_next", .int expectedNext),
                   ("st", encServerStreamState st), ("inp", encServerRecvFrameInput inp)]
                  (.structLit "ServerRecvFrameOutput" [
                    ("action", .enumLit "ServerFrameAction" "CloseSequenceViolation"),
                    ("next_stream", v "st"),
                    ("ack_seq", .none .int)
                  ]) =
                .ok (encServerRecvFrameOutput { action := .CloseSequenceViolation, next_stream := st, ack_seq := none }) := by
              intro _; simp [evalExprWith, evalFieldExprs, lookupVal, encServerRecvFrameOutput, encServerFrameAction, encOptInt]
            have hF : isViolation = false →
                evalExprWith duplexConstEnv (evalCall duplexConstEnv duplexModule.fns fuel)
                  [("is_violation", .bool false), ("expected_next", .int expectedNext),
                   ("st", encServerStreamState st), ("inp", encServerRecvFrameInput inp)]
                  (.structLit "ServerRecvFrameOutput" [
                    ("action", .enumLit "ServerFrameAction" "DeliverAndAck"),
                    ("next_stream", .structUpdate "ServerStreamState" (v "st") [("last_acked_seq", f (v "inp") "seq")]),
                    ("ack_seq", .some (f (v "inp") "seq"))
                  ]) =
                .ok (encServerRecvFrameOutput { action := .DeliverAndAck, next_stream := { st with last_acked_seq := inp.seq }, ack_seq := some inp.seq }) := by
              intro _
              simp [evalExprWith, evalFieldExprs, lookupVal, encServerRecvFrameInput,
                encServerStreamState, encServerRecvFrameOutput, encServerFrameAction, encOptInt, updateFieldList]
            cases hmode : st.sync_mode with
            | ReplaySyncReplaying =>
              have hv : isViolation = false := by simp [isViolation, hmode]
              simp only [hv, Bool.false_eq_true, ↓reduceIte]
              simpa [hmode] using hF hv
            | ReplaySyncLive =>
              cases hne : (inp.seq != expectedNext) with
              | true =>
                have hv : isViolation = true := by simp [isViolation, hmode, hne]
                simp only [hv, ↓reduceIte]
                simpa [hmode] using hT hv
              | false =>
                have hv : isViolation = false := by simp [isViolation, hmode, hne]
                simp only [hv, Bool.false_eq_true, ↓reduceIte]
                simpa [hmode] using hF hv
            | Legacy =>
              cases heq1 : (inp.seq == expectedNext) with
              | true =>
                have hv : isViolation = false := by simp [isViolation, hmode, heq1]
                simp only [hv, Bool.false_eq_true, ↓reduceIte]
                simpa [hmode] using hF hv
              | false =>
                by_cases hrm : inp.seq ≤ st.reattach_max_seq
                · have hv : isViolation = false := by simp [isViolation, hmode, heq1, hrm]
                  simp only [hv, Bool.false_eq_true, ↓reduceIte]
                  simpa [hmode, heq1, hrm] using hF hv
                · cases hbnd : st.tail_eviction_boundary with
                  | none =>
                    have hv : isViolation = true := by simp [isViolation, hmode, heq1, hrm, hbnd]
                    simp only [hv, ↓reduceIte]
                    simpa [hmode, heq1, hrm, hbnd] using hT hv
                  | some bnd =>
                    cases htok : (decide (st.last_acked_seq ≥ bnd) &&
                        decide (st.reattach_max_seq > st.last_acked_seq) &&
                        inp.seq == satAdd st.reattach_max_seq oneInt) with
                    | true =>
                      have hv : isViolation = false := by simp [isViolation, hmode, heq1, hrm, hbnd, htok]
                      simp only [hv, Bool.false_eq_true, ↓reduceIte]
                      have htok' : st.last_acked_seq ≥ bnd ∧ st.reattach_max_seq > st.last_acked_seq ∧
                          inp.seq = satAdd st.reattach_max_seq oneInt := by
                        simp only [Bool.and_eq_true, decide_eq_true_eq, beq_iff_eq] at htok
                        exact ⟨htok.1.1, htok.1.2, htok.2⟩
                      simpa [hmode, heq1, hrm, hbnd, show ¬(st.last_acked_seq < bnd) by omega,
                        show ¬(st.reattach_max_seq ≤ st.last_acked_seq) by omega, htok'.2.2] using hF hv
                    | false =>
                      have hv : isViolation = true := by simp [isViolation, hmode, heq1, hrm, hbnd, htok]
                      simp only [hv, ↓reduceIte]
                      have htok' : (st.last_acked_seq < bnd ∨ st.reattach_max_seq ≤ st.last_acked_seq) ∨
                          inp.seq ≠ satAdd st.reattach_max_seq oneInt := by
                        by_cases h1 : st.last_acked_seq ≥ bnd
                        · by_cases h2 : st.reattach_max_seq > st.last_acked_seq
                          · by_cases h3 : inp.seq = satAdd st.reattach_max_seq oneInt
                            · simp [h1, h2, h3] at htok
                            · exact Or.inr h3
                          · exact Or.inl (Or.inr (by omega))
                        · exact Or.inl (Or.inl (by omega))
                      simpa [hmode, heq1, show st.reattach_max_seq < inp.seq by omega, hbnd, htok'] using hT hv

theorem eval_server_recv_stream_frame (inp : ServerRecvFrameInput) :
    evalModuleFn duplexModule "server_recv_stream_frame" (encServerRecvFrameInput inp) =
      .ok (encServerRecvFrameOutput (serverRecvStreamFrame inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_server_recv_stream_frame duplexModule.fns.length inp

private theorem evalCall_server_recv_replay_sync (fuel : Nat) (inp : ServerRecvReplaySyncInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "server_recv_replay_sync"
      (encServerRecvReplaySyncInput inp) = .ok (encServerRecvReplaySyncOutput (serverRecvReplaySync inp)) := by
  unfold evalCall; rw [findFn_server_recv_replay_sync]
  dsimp only [fnServerRecvReplaySync, serverRecvReplaySync]
  set st := inp.stream
  apply evalExprWith_letIn (rv := encServerStreamState st)
  · simp [st, evalExprWith, lookupVal, encServerRecvReplaySyncInput]
  · set bad : Bool := (st.sync_mode != .ReplaySyncReplaying) || decide (inp.synced_seq < st.last_acked_seq)
    apply evalExprWith_ifThenElse (b := bad)
    · apply evalExprWith_or
      · cases hm : st.sync_mode <;>
          (simp [hm, evalExprWith, lookupVal, encServerStreamState, encStreamSyncMode, evalBin, kValEq, bne]; rfl)
      · exact evalExprWith_lt_int (by simp [evalExprWith, lookupVal, encServerRecvReplaySyncInput])
          (by simp [evalExprWith, lookupVal, encServerStreamState])
    · cases hbad : bad with
      | true =>
        simp [evalExprWith, evalFieldExprs, lookupVal, encServerRecvReplaySyncOutput, encReplaySyncAction]
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte]
        set finalSeq := if st.last_acked_seq ≥ inp.synced_seq then st.last_acked_seq else inp.synced_seq
        apply evalExprWith_letIn (rv := .int finalSeq)
        · exact evalExprWith_max (by simp [evalExprWith, lookupVal, encServerStreamState])
            (by simp [evalExprWith, lookupVal, encServerRecvReplaySyncInput])
        · simp [evalExprWith, evalFieldExprs, lookupVal, encServerStreamState, encStreamSyncMode,
            encOptInt, encServerRecvReplaySyncOutput, encReplaySyncAction]

theorem eval_server_recv_replay_sync (inp : ServerRecvReplaySyncInput) :
    evalModuleFn duplexModule "server_recv_replay_sync" (encServerRecvReplaySyncInput inp) =
      .ok (encServerRecvReplaySyncOutput (serverRecvReplaySync inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_server_recv_replay_sync duplexModule.fns.length inp

private theorem evalCall_client_plan_welcome_replay (fuel : Nat) (inp : ClientWelcomeReplayInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 2) "client_plan_welcome_replay"
      (encClientWelcomeReplayInput inp) = .ok (encClientWelcomeReplayOutput (clientPlanWelcomeReplay inp)) := by
  unfold evalCall; rw [findFn_client_plan_welcome_replay]
  dsimp only [fnClientPlanWelcomeReplay, clientPlanWelcomeReplay]
  set remaining := replayBufferAck { entries := inp.entries, acked_seq := inp.acked_seq }
  apply evalExprWith_letIn (rv := .listVal (remaining.map encReplayEntry))
  · apply evalExprWith_call (av := encReplayAckInput { entries := inp.entries, acked_seq := inp.acked_seq })
    · simp [evalExprWith, evalFieldExprs, lookupVal, encClientWelcomeReplayInput, encReplayAckInput]
    · exact evalCall_replay_buffer_ack fuel { entries := inp.entries, acked_seq := inp.acked_seq }
  · set syncSeq : Option Int := if inp.supports_replay_sync then some inp.next_seq else none
    apply evalExprWith_letIn (rv := encOptInt syncSeq)
    · apply evalExprWith_ifThenElse (b := inp.supports_replay_sync)
      · simp [evalExprWith, lookupVal, encClientWelcomeReplayInput]
      · cases hsup : inp.supports_replay_sync <;>
          simp [syncSeq, hsup, evalExprWith, lookupVal, encClientWelcomeReplayInput, encOptInt]
    · set fullyAcked : Bool := inp.finished && (clampInt53 (Int.ofNat remaining.length) == zeroInt)
      apply evalExprWith_letIn (rv := .bool fullyAcked)
      · apply evalExprWith_and
        · simp [evalExprWith, lookupVal, encClientWelcomeReplayInput]
        · exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal, List.length_map])
            (by simp [evalExprWith, lookupVal, duplexConstEnv, zeroInt])
      · simp [evalExprWith, evalFieldExprs, lookupVal, encClientWelcomeReplayInput, encClientWelcomeReplayOutput]

theorem eval_client_plan_welcome_replay (inp : ClientWelcomeReplayInput) :
    evalModuleFn duplexModule "client_plan_welcome_replay" (encClientWelcomeReplayInput inp) =
      .ok (encClientWelcomeReplayOutput (clientPlanWelcomeReplay inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_client_plan_welcome_replay (duplexModule.fns.length - 1) inp

private theorem evalCall_client_recv_stream_ack (fuel : Nat) (inp : ClientRecvAckInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 2) "client_recv_stream_ack"
      (encClientRecvAckInput inp) = .ok (encClientRecvAckOutput (clientRecvStreamAck inp)) := by
  unfold evalCall; rw [findFn_client_recv_stream_ack]
  dsimp only [fnClientRecvStreamAck, clientRecvStreamAck]
  set remaining := replayBufferAck { entries := inp.entries, acked_seq := inp.acked_seq }
  apply evalExprWith_letIn (rv := .listVal (remaining.map encReplayEntry))
  · apply evalExprWith_call (av := encReplayAckInput { entries := inp.entries, acked_seq := inp.acked_seq })
    · simp [evalExprWith, evalFieldExprs, lookupVal, encClientRecvAckInput, encReplayAckInput]
    · exact evalCall_replay_buffer_ack fuel { entries := inp.entries, acked_seq := inp.acked_seq }
  · set fullyAcked : Bool := inp.finished && (clampInt53 (Int.ofNat remaining.length) == zeroInt)
    apply evalExprWith_letIn (rv := .bool fullyAcked)
    · apply evalExprWith_and
      · simp [evalExprWith, lookupVal, encClientRecvAckInput]
      · exact evalExprWith_eq_int (by simp [evalExprWith, lookupVal, List.length_map])
          (by simp [evalExprWith, lookupVal, duplexConstEnv, zeroInt])
    · simp [evalExprWith, evalFieldExprs, lookupVal, encClientRecvAckOutput]

theorem eval_client_recv_stream_ack (inp : ClientRecvAckInput) :
    evalModuleFn duplexModule "client_recv_stream_ack" (encClientRecvAckInput inp) =
      .ok (encClientRecvAckOutput (clientRecvStreamAck inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_client_recv_stream_ack (duplexModule.fns.length - 1) inp

private theorem evalCall_evaluate_watchdog_tick (fuel : Nat) (inp : WatchdogTickInput) :
    evalCall duplexConstEnv duplexModule.fns (fuel + 1) "evaluate_watchdog_tick"
      (encWatchdogTickInput inp) = .ok (encWatchdogTickOutput (evaluateWatchdogTick inp)) := by
  unfold evalCall; rw [findFn_evaluate_watchdog_tick]
  dsimp only [fnEvaluateWatchdogTick, evaluateWatchdogTick]
  set tickDrift := satSub (satSub inp.now_ms inp.last_tick_ms) inp.ping_interval_ms
  apply evalExprWith_letIn (rv := .int tickDrift)
  · exact evalExprWith_sub
      (evalExprWith_sub (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
        (by simp [evalExprWith, lookupVal, encWatchdogTickInput]))
      (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
  · apply evalExprWith_ifThenElse
      (b := decide (satMul tickDrift fourInt > satMul inp.ping_interval_ms threeInt))
    · exact evalExprWith_gt_int
        (evalExprWith_mul (by simp [evalExprWith, lookupVal])
          (by simp [evalExprWith, lookupVal, duplexConstEnv, fourInt]))
        (evalExprWith_mul (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
          (by simp [evalExprWith, lookupVal, duplexConstEnv, threeInt]))
    · by_cases hstall : satMul tickDrift fourInt > satMul inp.ping_interval_ms threeInt
      · simp only [hstall, decide_true, ↓reduceIte]
        simp [evalExprWith, evalFieldExprs, lookupVal, encWatchdogTickInput,
          encWatchdogTickOutput, encWatchdogAction]
      · simp only [hstall, decide_false, Bool.false_eq_true, ↓reduceIte]
        set isMissed : Bool :=
          match inp.mode with
          | .ServerPing =>
            decide (inp.max_missed_ticks > zeroInt) &&
              (decide (inp.last_ping_sent_ms > zeroInt) &&
               decide (inp.last_ping_sent_ms > inp.last_activity_ms))
          | .ClientSilence =>
            decide (inp.max_missed_ticks > zeroInt) &&
              decide (satSub inp.now_ms inp.last_activity_ms ≥ inp.ping_interval_ms)
        apply evalExprWith_letIn (rv := .bool isMissed)
        · cases hmode : inp.mode with
          | ServerPing =>
            apply evalExprWith_matchEnum (variant := "ServerPing")
              (hs := by simp [evalExprWith, lookupVal, encWatchdogTickInput, hmode, encWatchdogMode])
              (ha := rfl)
            simpa [isMissed, hmode] using evalExprWith_and
              (c := duplexConstEnv) (ce := evalCall duplexConstEnv duplexModule.fns fuel)
              (env := [("tick_drift", .int tickDrift), ("inp", encWatchdogTickInput inp)])
              (evalExprWith_gt_int (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
                (by simp [evalExprWith, lookupVal, duplexConstEnv, zeroInt]))
              (evalExprWith_and
                (evalExprWith_gt_int (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
                  (by simp [evalExprWith, lookupVal, duplexConstEnv, zeroInt]))
                (evalExprWith_gt_int (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
                  (by simp [evalExprWith, lookupVal, encWatchdogTickInput])))
          | ClientSilence =>
            apply evalExprWith_matchEnum (variant := "ClientSilence")
              (hs := by simp [evalExprWith, lookupVal, encWatchdogTickInput, hmode, encWatchdogMode])
              (ha := rfl)
            simpa [isMissed, hmode] using evalExprWith_and
              (c := duplexConstEnv) (ce := evalCall duplexConstEnv duplexModule.fns fuel)
              (env := [("tick_drift", .int tickDrift), ("inp", encWatchdogTickInput inp)])
              (evalExprWith_gt_int (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
                (by simp [evalExprWith, lookupVal, duplexConstEnv, zeroInt]))
              (evalExprWith_ge_int
                (evalExprWith_sub (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
                  (by simp [evalExprWith, lookupVal, encWatchdogTickInput]))
                (by simp [evalExprWith, lookupVal, encWatchdogTickInput]))
        · set normalAction : WatchdogAction :=
            match inp.mode with | .ServerPing => .SendPing | .ClientSilence => .KeepWaiting
          apply evalExprWith_letIn (rv := encWatchdogAction normalAction)
          · cases hmode : inp.mode with
            | ServerPing =>
              apply evalExprWith_matchEnum (variant := "ServerPing")
                (hs := by simp [evalExprWith, lookupVal, encWatchdogTickInput, hmode, encWatchdogMode])
                (ha := rfl)
              simp [normalAction, hmode, evalExprWith, encWatchdogAction]
            | ClientSilence =>
              apply evalExprWith_matchEnum (variant := "ClientSilence")
                (hs := by simp [evalExprWith, lookupVal, encWatchdogTickInput, hmode, encWatchdogMode])
                (ha := rfl)
              simp [normalAction, hmode, evalExprWith, encWatchdogAction]
          · set nextMissed : Int := if isMissed then satAdd inp.missed_ticks oneInt else inp.missed_ticks
            apply evalExprWith_letIn (rv := .int nextMissed)
            · apply evalExprWith_ifThenElse (b := isMissed) (by simp [evalExprWith, lookupVal])
              cases hm : isMissed with
              | true =>
                simpa [nextMissed, hm] using evalExprWith_add
                  (c := duplexConstEnv) (ce := evalCall duplexConstEnv duplexModule.fns fuel)
                  (env := [("normal_action", encWatchdogAction normalAction), ("is_missed", .bool true),
                           ("tick_drift", .int tickDrift), ("inp", encWatchdogTickInput inp)])
                  (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
                  (by simp [evalExprWith, lookupVal, duplexConstEnv, oneInt])
              | false =>
                simp [nextMissed, hm, evalExprWith, lookupVal, encWatchdogTickInput]
            · set chosenAction : WatchdogAction :=
                if isMissed && decide (nextMissed ≥ inp.max_missed_ticks) then .CloseHeartbeatTimeout else normalAction
              apply evalExprWith_letIn (rv := encWatchdogAction chosenAction)
              · apply evalExprWith_ifThenElse (b := (isMissed && decide (nextMissed ≥ inp.max_missed_ticks)))
                · apply evalExprWith_and
                  · simp [evalExprWith, lookupVal]
                  · exact evalExprWith_ge_int (by simp [evalExprWith, lookupVal])
                      (by simp [evalExprWith, lookupVal, encWatchdogTickInput])
                · cases hact : (isMissed && decide (nextMissed ≥ inp.max_missed_ticks)) <;>
                    simp [chosenAction, hact, evalExprWith, lookupVal, encWatchdogAction]
              · have hBuild : evalExprWith duplexConstEnv (evalCall duplexConstEnv duplexModule.fns fuel)
                    [("action", encWatchdogAction chosenAction), ("next_missed", .int nextMissed),
                     ("normal_action", encWatchdogAction normalAction), ("is_missed", .bool isMissed),
                     ("tick_drift", .int tickDrift), ("inp", encWatchdogTickInput inp)]
                    (.structLit "WatchdogTickOutput" [
                      ("action", v "action"),
                      ("next_missed_ticks", v "next_missed"),
                      ("next_last_tick_ms", f (v "inp") "now_ms"),
                      ("tick_drift_ms", v "tick_drift")
                    ]) =
                    .ok (encWatchdogTickOutput {
                      action := chosenAction, next_missed_ticks := nextMissed,
                      next_last_tick_ms := inp.now_ms, tick_drift_ms := tickDrift
                    }) := by
                  simp [evalExprWith, evalFieldExprs, lookupVal, encWatchdogTickInput, encWatchdogTickOutput]
                rw [hBuild]
                cases hmode : inp.mode with
                | ServerPing =>
                  cases hsil : (decide (inp.max_missed_ticks > zeroInt) &&
                      decide (inp.last_ping_sent_ms > zeroInt) &&
                      decide (inp.last_ping_sent_ms > inp.last_activity_ms)) with
                  | false =>
                    have him : isMissed = false := by simpa [isMissed, hmode, Bool.and_assoc] using hsil
                    simp [chosenAction, nextMissed, normalAction, hmode, him]
                  | true =>
                    have him : isMissed = true := by simpa [isMissed, hmode, Bool.and_assoc] using hsil
                    by_cases hge : satAdd inp.missed_ticks oneInt ≥ inp.max_missed_ticks <;>
                      simp [chosenAction, nextMissed, normalAction, hmode, him, hge]
                | ClientSilence =>
                  cases hsil : (decide (inp.max_missed_ticks > zeroInt) &&
                      decide (satSub inp.now_ms inp.last_activity_ms ≥ inp.ping_interval_ms)) with
                  | false =>
                    have him : isMissed = false := by simpa [isMissed, hmode] using hsil
                    simp [chosenAction, nextMissed, normalAction, hmode, him]
                  | true =>
                    have him : isMissed = true := by simpa [isMissed, hmode] using hsil
                    by_cases hge : satAdd inp.missed_ticks oneInt ≥ inp.max_missed_ticks <;>
                      simp [chosenAction, nextMissed, normalAction, hmode, him, hge]

theorem eval_evaluate_watchdog_tick (inp : WatchdogTickInput) :
    evalModuleFn duplexModule "evaluate_watchdog_tick" (encWatchdogTickInput inp) =
      .ok (encWatchdogTickOutput (evaluateWatchdogTick inp)) := by
  unfold evalModuleFn; rw [evalModuleConsts_duplex]
  exact evalCall_evaluate_watchdog_tick duplexModule.fns.length inp

/-! ## 3. Protocol Safety & Refinement Theorems (`DuplexFixed` & `WireCore.QueryEvolution`) -/

/-- Theorem D1: `negotiateVersion` returns the highest mutually supported version
    in `[local_min..local_max] ∩ [peer_min..peer_max]`, and always `≥ 1`. -/
theorem negotiateVersion_sound (inp : NegotiateVersionInput) (v : Int)
    (h : negotiateVersion inp = some v) :
    let pMin := inp.peer_min.getD inp.peer_max
    1 ≤ v ∧ inp.local_min ≤ v ∧ v ≤ inp.local_max ∧ pMin ≤ v ∧ v ≤ inp.peer_max ∧
    (∀ w : Int, inp.local_min ≤ w → w ≤ inp.local_max → pMin ≤ w → w ≤ inp.peer_max → w ≤ v) := by
  unfold negotiateVersion at h
  dsimp only [oneInt] at h ⊢
  simp at h
  rcases h with ⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, ⟨⟨⟨h5, h6⟩, h7⟩, h8⟩⟩
  have h1' : ¬(inp.local_min < 1) := of_decide_eq_false h1
  have h3' : ¬(inp.peer_min.getD inp.peer_max < 1) := of_decide_eq_false h3
  by_cases hle : inp.peer_max ≤ inp.local_max <;> simp_all <;> omega

private theorem outboundFieldStep_preserves_reject (neg : Int) (acc : OutboundVersionGateOutput)
    (fld : OutboundFieldCheck) (h : acc.decision ≠ .Allow) :
    outboundFieldStep neg acc fld = acc := by
  unfold outboundFieldStep
  have hne : (acc.decision != .Allow) = true := by
    cases hd : acc.decision with
    | Allow => exact absurd hd h
    | RejectFrameVersion => rfl
    | RejectFieldVersion => rfl
  simp [hne]

private theorem foldl_outboundFieldStep_preserves_reject (neg : Int)
    (fs : List OutboundFieldCheck) (acc : OutboundVersionGateOutput)
    (h : acc.decision ≠ .Allow) :
    (fs.foldl (outboundFieldStep neg) acc).decision ≠ .Allow := by
  induction fs generalizing acc with
  | nil => exact h
  | cons hd tl ih =>
    simp only [List.foldl_cons, outboundFieldStep_preserves_reject neg acc hd h]
    exact ih acc h

/-- Helper: every field added to `strip_fields` during an `Allow` fold either came
    from `acc.strip_fields` or satisfies the exact rolling-upgrade safety predicate. -/
private theorem foldl_outboundFieldStep_allow_invariants (neg : Int)
    (fs : List OutboundFieldCheck) (acc : OutboundVersionGateOutput)
    (hallow : (fs.foldl (outboundFieldStep neg) acc).decision = .Allow) :
    ∀ s ∈ (fs.foldl (outboundFieldStep neg) acc).strip_fields,
      s ∈ acc.strip_fields ∨
      ∃ fld ∈ fs,
        fld.name = s ∧
        neg < fld.since_version ∧
        (fld.presence = .MaterializedDefault ∨
          (fld.presence = .CallerProvided ∧
            ((fld.on_older_peer = .OmitIfDefault ∧ fld.default_match = .MatchesDefault) ∨
             (fld.on_older_peer = .Omit ∧ fld.wire_status ≠ .WireRequired)))) := by
  induction fs generalizing acc with
  | nil =>
    intro s hs; exact Or.inl hs
  | cons hd tl ih =>
    simp only [List.foldl_cons] at hallow ⊢
    have haccAllow : acc.decision = .Allow := by
      by_contra hne
      exact foldl_outboundFieldStep_preserves_reject neg tl (outboundFieldStep neg acc hd)
        (by rw [outboundFieldStep_preserves_reject neg acc hd hne]; exact hne) hallow
    have hstepAllow : (outboundFieldStep neg acc hd).decision = .Allow := by
      by_contra hne
      exact foldl_outboundFieldStep_preserves_reject neg tl (outboundFieldStep neg acc hd) hne hallow
    intro s hs
    rcases ih (outboundFieldStep neg acc hd) hallow s hs with hcur | ⟨fld, hmem, hrest⟩
    · unfold outboundFieldStep at hcur hstepAllow
      have hAllowNe : (OutboundGateKind.Allow != OutboundGateKind.Allow) = false := rfl
      simp only [haccAllow, hAllowNe, Bool.false_eq_true, ↓reduceIte] at hcur hstepAllow
      by_cases hlt : neg < hd.since_version
      · simp only [hlt, ↓reduceIte] at hcur hstepAllow
        cases hpr : hd.presence with
        | Absent =>
          simp only [hpr] at hcur; exact Or.inl hcur
        | MaterializedDefault =>
          simp only [hpr, List.mem_append, List.mem_singleton] at hcur
          rcases hcur with ha | rfl
          · exact Or.inl ha
          · exact Or.inr ⟨hd, List.Mem.head _, rfl, hlt, Or.inl hpr⟩
        | CallerProvided =>
          simp only [hpr] at hcur hstepAllow
          cases hop : hd.on_older_peer with
          | Reject => simp [hop] at hstepAllow
          | OmitIfDefault =>
            simp only [hop] at hcur hstepAllow
            cases hdm : hd.default_match with
            | NoDefault =>
              have hne : (DefaultMatchStatus.NoDefault == DefaultMatchStatus.MatchesDefault) = false := rfl
              simp [hdm, hne] at hstepAllow
            | DiffersFromDefault =>
              have hne : (DefaultMatchStatus.DiffersFromDefault == DefaultMatchStatus.MatchesDefault) = false := rfl
              simp [hdm, hne] at hstepAllow
            | MatchesDefault =>
              have heq : (DefaultMatchStatus.MatchesDefault == DefaultMatchStatus.MatchesDefault) = true := rfl
              simp only [hdm, heq, ↓reduceIte, List.mem_append, List.mem_singleton] at hcur
              rcases hcur with ha | rfl
              · exact Or.inl ha
              · exact Or.inr ⟨hd, List.Mem.head _, rfl, hlt, Or.inr ⟨hpr, Or.inl ⟨hop, hdm⟩⟩⟩
          | Omit =>
            simp only [hop] at hcur hstepAllow
            cases hws : hd.wire_status with
            | WireRequired =>
              have heq : (WireFieldStatus.WireRequired == WireFieldStatus.WireRequired) = true := rfl
              simp [hws, heq] at hstepAllow
            | NotInSchema =>
              have hne : (WireFieldStatus.NotInSchema == WireFieldStatus.WireRequired) = false := rfl
              simp only [hws, hne, Bool.false_eq_true, ↓reduceIte, List.mem_append, List.mem_singleton] at hcur
              rcases hcur with ha | rfl
              · exact Or.inl ha
              · exact Or.inr ⟨hd, List.Mem.head _, rfl, hlt, Or.inr ⟨hpr, Or.inr ⟨hop, by simp [hws]⟩⟩⟩
            | WireOptional =>
              have hne : (WireFieldStatus.WireOptional == WireFieldStatus.WireRequired) = false := rfl
              simp only [hws, hne, Bool.false_eq_true, ↓reduceIte, List.mem_append, List.mem_singleton] at hcur
              rcases hcur with ha | rfl
              · exact Or.inl ha
              · exact Or.inr ⟨hd, List.Mem.head _, rfl, hlt, Or.inr ⟨hpr, Or.inr ⟨hop, by simp [hws]⟩⟩⟩
      · simp only [hlt, ↓reduceIte] at hcur; exact Or.inl hcur
    · exact Or.inr ⟨fld, List.Mem.tail _ hmem, hrest⟩

/-- Theorem D2a (Inbound Version Gate Soundness & Completeness):
    `evaluateInboundVersionGate` allows a frame iff either no version is negotiated
    yet, or the frame's `since_version` and every present field's `since_version`
    are `≤ neg`. -/
theorem inbound_gate_sound_and_complete (inp : InboundVersionGateInput) :
    (evaluateInboundVersionGate inp).decision = .Allow ↔
      ∀ neg, inp.negotiated_version = some neg →
        (∀ fv, inp.frame_since_version = some fv → fv ≤ neg) ∧
        (∀ fld ∈ inp.fields, fld.present = true → fld.since_version ≤ neg) := by
  unfold evaluateInboundVersionGate
  cases hneg : inp.negotiated_version with
  | none =>
    simp
  | some neg =>
    dsimp only
    cases hfv : inp.frame_since_version with
    | none =>
      dsimp only
      simp only [Bool.false_eq_true, ↓reduceIte, Option.some.injEq, forall_eq', reduceCtorEq, false_implies, implies_true, true_and]
      cases hfind : inp.fields.find? (fun fld => fld.present && decide (neg < fld.since_version)) with
      | none =>
        simp only [true_iff]
        intro fld hmem hpres
        have hnone := List.find?_eq_none.mp hfind fld hmem
        simp only [hpres, Bool.true_and, decide_eq_true_eq] at hnone
        omega
      | some bad =>
        simp only [reduceCtorEq, false_iff]
        intro h
        have hmem := List.mem_of_find?_eq_some hfind
        have hpred := List.find?_some hfind
        simp only [Bool.and_eq_true, decide_eq_true_eq] at hpred
        have := h bad hmem hpred.1
        omega
    | some fv =>
      dsimp only
      by_cases hlt : neg < fv
      · simp only [hlt, decide_true, ↓reduceIte, reduceCtorEq, false_iff, Option.some.injEq, forall_eq']
        intro h
        have := h.1
        omega
      · simp only [hlt, decide_false, Bool.false_eq_true, ↓reduceIte, Option.some.injEq, forall_eq']
        cases hfind : inp.fields.find? (fun fld => fld.present && decide (neg < fld.since_version)) with
        | none =>
          simp only [true_iff]
          refine ⟨by omega, ?_⟩
          intro fld hmem hpres
          have hnone := List.find?_eq_none.mp hfind fld hmem
          simp only [hpres, Bool.true_and, decide_eq_true_eq] at hnone
          omega
        | some bad =>
          simp only [reduceCtorEq, false_iff]
          intro h
          have hmem := List.mem_of_find?_eq_some hfind
          have hpred := List.find?_some hfind
          simp only [Bool.and_eq_true, decide_eq_true_eq] at hpred
          have := h.2 bad hmem hpred.1
          omega

private theorem foldl_outboundFieldStep_strip_mono (neg : Int) (fs : List OutboundFieldCheck)
    (acc : OutboundVersionGateOutput) (s : String)
    (hallow : (fs.foldl (outboundFieldStep neg) acc).decision = .Allow)
    (hs : s ∈ acc.strip_fields) :
    s ∈ (fs.foldl (outboundFieldStep neg) acc).strip_fields := by
  induction fs generalizing acc with
  | nil => exact hs
  | cons hd tl ih =>
    simp only [List.foldl_cons] at hallow ⊢
    have haccAllow : acc.decision = .Allow := by
      by_contra hne
      exact foldl_outboundFieldStep_preserves_reject neg tl (outboundFieldStep neg acc hd)
        (by rw [outboundFieldStep_preserves_reject neg acc hd hne]; exact hne) hallow
    have hstepAllow : (outboundFieldStep neg acc hd).decision = .Allow := by
      by_contra hne
      exact foldl_outboundFieldStep_preserves_reject neg tl (outboundFieldStep neg acc hd) hne hallow
    apply ih (outboundFieldStep neg acc hd) hallow
    unfold outboundFieldStep at hstepAllow ⊢
    have hAllowNe : (OutboundGateKind.Allow != OutboundGateKind.Allow) = false := rfl
    simp only [haccAllow, hAllowNe, Bool.false_eq_true, ↓reduceIte] at hstepAllow ⊢
    by_cases hlt : neg < hd.since_version
    · simp only [hlt, ↓reduceIte] at hstepAllow ⊢
      cases hpr : hd.presence with
      | Absent => exact hs
      | MaterializedDefault => simp [hs]
      | CallerProvided =>
        simp only [hpr] at hstepAllow
        cases hop : hd.on_older_peer with
        | Reject => simp [hop] at hstepAllow
        | OmitIfDefault =>
          simp only [hop] at hstepAllow
          cases hdm : hd.default_match with
          | MatchesDefault =>
            have heq : (DefaultMatchStatus.MatchesDefault == DefaultMatchStatus.MatchesDefault) = true := rfl
            simp [heq, hs]
          | NoDefault =>
            have hne : (DefaultMatchStatus.NoDefault == DefaultMatchStatus.MatchesDefault) = false := rfl
            simp [hdm, hne] at hstepAllow
          | DiffersFromDefault =>
            have hne : (DefaultMatchStatus.DiffersFromDefault == DefaultMatchStatus.MatchesDefault) = false := rfl
            simp [hdm, hne] at hstepAllow
        | Omit =>
          simp only [hop] at hstepAllow
          cases hws : hd.wire_status with
          | WireRequired =>
            have heq : (WireFieldStatus.WireRequired == WireFieldStatus.WireRequired) = true := rfl
            simp [hws, heq] at hstepAllow
          | NotInSchema =>
            have hne : (WireFieldStatus.NotInSchema == WireFieldStatus.WireRequired) = false := rfl
            simp [hne, hs]
          | WireOptional =>
            have hne : (WireFieldStatus.WireOptional == WireFieldStatus.WireRequired) = false := rfl
            simp [hne, hs]
    · simpa [hlt] using hs

private theorem foldl_outboundFieldStep_complete (neg : Int) (fs : List OutboundFieldCheck)
    (acc : OutboundVersionGateOutput)
    (hallow : (fs.foldl (outboundFieldStep neg) acc).decision = .Allow) :
    ∀ fld ∈ fs, neg < fld.since_version → fld.presence ≠ .Absent →
      fld.name ∈ (fs.foldl (outboundFieldStep neg) acc).strip_fields := by
  induction fs generalizing acc with
  | nil => intro _ hm; cases hm
  | cons hd tl ih =>
    simp only [List.foldl_cons] at hallow ⊢
    have haccAllow : acc.decision = .Allow := by
      by_contra hne
      exact foldl_outboundFieldStep_preserves_reject neg tl (outboundFieldStep neg acc hd)
        (by rw [outboundFieldStep_preserves_reject neg acc hd hne]; exact hne) hallow
    have hstepAllow : (outboundFieldStep neg acc hd).decision = .Allow := by
      by_contra hne
      exact foldl_outboundFieldStep_preserves_reject neg tl (outboundFieldStep neg acc hd) hne hallow
    intro fld hm hlt hneAbs
    cases hm with
    | tail _ htl => exact ih (outboundFieldStep neg acc hd) hallow fld htl hlt hneAbs
    | head =>
      apply foldl_outboundFieldStep_strip_mono neg tl (outboundFieldStep neg acc hd) hd.name hallow
      unfold outboundFieldStep at hstepAllow ⊢
      have hAllowNe : (OutboundGateKind.Allow != OutboundGateKind.Allow) = false := rfl
      simp only [haccAllow, hAllowNe, Bool.false_eq_true, ↓reduceIte, hlt, ↓reduceIte] at hstepAllow ⊢
      cases hpr : hd.presence with
      | Absent => exact absurd hpr hneAbs
      | MaterializedDefault => simp
      | CallerProvided =>
        simp only [hpr] at hstepAllow
        cases hop : hd.on_older_peer with
        | Reject => simp [hop] at hstepAllow
        | OmitIfDefault =>
          simp only [hop] at hstepAllow
          cases hdm : hd.default_match with
          | MatchesDefault =>
            have heq : (DefaultMatchStatus.MatchesDefault == DefaultMatchStatus.MatchesDefault) = true := rfl
            simp [heq]
          | NoDefault =>
            have hne : (DefaultMatchStatus.NoDefault == DefaultMatchStatus.MatchesDefault) = false := rfl
            simp [hdm, hne] at hstepAllow
          | DiffersFromDefault =>
            have hne : (DefaultMatchStatus.DiffersFromDefault == DefaultMatchStatus.MatchesDefault) = false := rfl
            simp [hdm, hne] at hstepAllow
        | Omit =>
          simp only [hop] at hstepAllow
          cases hws : hd.wire_status with
          | WireRequired =>
            have heq : (WireFieldStatus.WireRequired == WireFieldStatus.WireRequired) = true := rfl
            simp [hws, heq] at hstepAllow
          | NotInSchema =>
            have hne : (WireFieldStatus.NotInSchema == WireFieldStatus.WireRequired) = false := rfl
            simp [hne]
          | WireOptional =>
            have hne : (WireFieldStatus.WireOptional == WireFieldStatus.WireRequired) = false := rfl
            simp [hne]

/-- Theorem D2b (Rolling-Upgrade Completeness — Non-Vacuity):
    Whenever `evaluateOutboundVersionGate` allows a frame at negotiated version `neg`,
    the frame's own `since_version` is `≤ neg`, AND every present field whose
    `since_version > neg` is guaranteed to be listed in `strip_fields` (no newer
    field can silently leak onto the wire to an older peer). -/
theorem outbound_gate_allow_complete (inp : OutboundVersionGateInput) (neg : Int)
    (hneg : inp.negotiated_version = some neg)
    (hallow : (evaluateOutboundVersionGate inp).decision = .Allow) :
    (∀ fv, inp.frame_since_version = some fv → fv ≤ neg) ∧
    (∀ fld ∈ inp.fields, neg < fld.since_version → fld.presence ≠ .Absent →
      fld.name ∈ (evaluateOutboundVersionGate inp).strip_fields) := by
  unfold evaluateOutboundVersionGate at hallow ⊢
  simp only [hneg] at hallow ⊢
  cases hfv : inp.frame_since_version with
  | none =>
    simp only [hfv] at hallow
    dsimp only at hallow ⊢
    simp only [Bool.false_eq_true, ↓reduceIte] at hallow ⊢
    refine ⟨fun _ heq => ?_, foldl_outboundFieldStep_complete neg inp.fields _ hallow⟩
    cases heq
  | some fv =>
    simp only [hfv] at hallow
    dsimp only at hallow ⊢
    by_cases hlt : neg < fv
    · simp [hlt] at hallow
    · simp only [hlt, decide_false, Bool.false_eq_true, ↓reduceIte] at hallow ⊢
      refine ⟨fun _ heq => ?_, foldl_outboundFieldStep_complete neg inp.fields _ hallow⟩
      cases heq; omega

/-- Theorem D2c (Rolling-Upgrade `omit_if_default` & `omit` Soundness, refining
    `WireCore.QueryEvolution.safeDowngrade_omitted_field_matches_default`):
    Whenever `evaluateOutboundVersionGate` allows a frame and schedules field `s`
    for wire stripping, `s` is either a non-caller-supplied `MaterializedDefault`,
    an `OmitIfDefault` field whose value `MatchesDefault`, or an `Omit` field that
    is NOT `WireRequired`! Non-default `OmitIfDefault` values are NEVER stripped. -/
theorem outbound_gate_strip_sound (inp : OutboundVersionGateInput) (s : String)
    (hallow : (evaluateOutboundVersionGate inp).decision = .Allow)
    (hstrip : s ∈ (evaluateOutboundVersionGate inp).strip_fields) :
    ∃ neg, inp.negotiated_version = some neg ∧
      ∃ fld ∈ inp.fields,
        fld.name = s ∧
        neg < fld.since_version ∧
        (fld.presence = .MaterializedDefault ∨
          (fld.presence = .CallerProvided ∧
            ((fld.on_older_peer = .OmitIfDefault ∧ fld.default_match = .MatchesDefault) ∨
             (fld.on_older_peer = .Omit ∧ fld.wire_status ≠ .WireRequired)))) := by
  unfold evaluateOutboundVersionGate at hallow hstrip
  dsimp only at hallow hstrip
  cases hneg : inp.negotiated_version with
  | none => simp [hneg] at hstrip
  | some neg =>
    simp only [hneg] at hallow hstrip
    have hrun : (inp.fields.foldl (outboundFieldStep neg)
        { decision := .Allow, rejected_field := none, required_version := none, strip_fields := [] }).decision = .Allow →
        s ∈ (inp.fields.foldl (outboundFieldStep neg)
        { decision := .Allow, rejected_field := none, required_version := none, strip_fields := [] }).strip_fields →
        ∃ fld ∈ inp.fields,
          fld.name = s ∧
          neg < fld.since_version ∧
          (fld.presence = .MaterializedDefault ∨
            (fld.presence = .CallerProvided ∧
              ((fld.on_older_peer = .OmitIfDefault ∧ fld.default_match = .MatchesDefault) ∨
               (fld.on_older_peer = .Omit ∧ fld.wire_status ≠ .WireRequired)))) := by
      intro ha hs
      have hres := foldl_outboundFieldStep_allow_invariants neg inp.fields
        { decision := .Allow, rejected_field := none, required_version := none, strip_fields := [] }
        ha s hs
      rcases hres with hnil | hex
      · cases hnil
      · exact hex
    cases hfv : inp.frame_since_version with
    | none =>
      simp only [hfv, Bool.false_eq_true, ↓reduceIte] at hallow hstrip
      exact ⟨neg, rfl, hrun hallow hstrip⟩
    | some fv =>
      by_cases hlt : neg < fv
      · simp [hfv, hlt] at hallow
      · simp only [hfv, hlt, decide_false, Bool.false_eq_true, ↓reduceIte] at hallow hstrip
        exact ⟨neg, rfl, hrun hallow hstrip⟩

/-! ### Replay Buffer Invariants (`PriorityReplayBuffer`) -/

private theorem listRemoveFirstWhereSpec_sublist {α : Type} (p : α → Bool) :
    ∀ xs : List α, (listRemoveFirstWhereSpec p xs).Sublist xs
  | [] => .slnil
  | x :: xs => by
    simp only [listRemoveFirstWhereSpec]
    cases p x with
    | true => exact .cons x (List.Sublist.refl xs)
    | false => exact .cons_cons x (listRemoveFirstWhereSpec_sublist p xs)

private theorem listRemoveFirstWhereSpec_length_of_any {α : Type} (p : α → Bool) :
    ∀ xs : List α, xs.any p = true → (listRemoveFirstWhereSpec p xs).length + 1 = xs.length
  | [], h => by simp at h
  | x :: xs, h => by
    simp only [List.any_cons, listRemoveFirstWhereSpec] at h ⊢
    cases hpx : p x with
    | true => simp
    | false =>
      simp only [hpx, Bool.false_or] at h
      have ih := listRemoveFirstWhereSpec_length_of_any p xs h
      simp [ih]

private theorem listRemoveFirstWhereSpec_mem_of_not_pred {α : Type} (p : α → Bool) :
    ∀ (xs : List α) {y : α}, y ∈ xs → p y = false → y ∈ listRemoveFirstWhereSpec p xs
  | [], _, hy, _ => by cases hy
  | x :: xs, y, hy, hpy => by
    simp only [listRemoveFirstWhereSpec]
    cases hpx : p x with
    | true =>
      cases hy with
      | head => rw [hpx] at hpy; cases hpy
      | tail _ hmem => exact hmem
    | false =>
      cases hy with
      | head => exact List.Mem.head _
      | tail _ hmem => exact List.Mem.tail _ (listRemoveFirstWhereSpec_mem_of_not_pred p xs hmem hpy)

private theorem minNonTerminalRankStep_some_exists (xs : List ReplayEntry) (init : Option Int) (r : Int)
    (h : xs.foldl minNonTerminalRankStep init = some r) :
    (init = some r) ∨ (∃ e ∈ xs, e.terminal = false ∧ e.priority_rank = some r) := by
  induction xs generalizing init with
  | nil =>
    simp only [List.foldl_nil] at h
    exact Or.inl h
  | cons hd tl ih =>
    simp only [List.foldl_cons] at h
    rcases ih (minNonTerminalRankStep init hd) h with hinit | ⟨e, hmem, ht, hp⟩
    · unfold minNonTerminalRankStep at hinit
      cases hht : hd.terminal with
      | true =>
        simp only [hht, ↓reduceIte] at hinit
        exact Or.inl hinit
      | false =>
        simp only [hht, Bool.false_eq_true, ↓reduceIte] at hinit
        cases hpr : hd.priority_rank with
        | none =>
          simp only [hpr] at hinit
          exact Or.inl hinit
        | some hr =>
          simp only [hpr] at hinit
          cases init with
          | none =>
            injection hinit with hreq
            subst hreq
            exact Or.inr ⟨hd, List.Mem.head _, hht, hpr⟩
          | some br =>
            simp only at hinit
            split at hinit
            · injection hinit with hbreq
              subst hbreq
              exact Or.inl rfl
            · injection hinit with hreq
              subst hreq
              exact Or.inr ⟨hd, List.Mem.head _, hht, hpr⟩
    · exact Or.inr ⟨e, List.Mem.tail _ hmem, ht, hp⟩

theorem replayEvictOne_sublist (xs : List ReplayEntry) :
    (replayEvictOne { entries := xs }).Sublist xs := by
  unfold replayEvictOne
  dsimp only
  split
  · exact listRemoveFirstWhereSpec_sublist _ xs
  · split
    · exact listRemoveFirstWhereSpec_sublist _ xs
    · split
      · exact listRemoveFirstWhereSpec_sublist _ xs
      · exact List.Sublist.refl xs

theorem replayEvictOne_length_dec (xs : List ReplayEntry)
    (hlen : 2 ≤ xs.length) (hbound : Int.ofNat xs.length ≤ maxInt53) :
    (replayEvictOne { entries := xs }).length + 1 = xs.length := by
  unfold replayEvictOne
  dsimp only
  cases hbr : xs.foldl minNonTerminalRankStep none with
  | some targetRank =>
    rcases minNonTerminalRankStep_some_exists xs none targetRank hbr with hnone | ⟨e, hmem, ht, hp⟩
    · cases hnone
    · apply listRemoveFirstWhereSpec_length_of_any
      rw [List.any_eq_true]
      exact ⟨e, hmem, by simp [ht, hp]⟩
  | none =>
    cases hany : xs.any (fun e => !e.terminal) with
    | true =>
      exact listRemoveFirstWhereSpec_length_of_any _ xs hany
    | false =>
      have hclamp : clampInt53 (Int.ofNat xs.length) = Int.ofNat xs.length := by
        unfold clampInt53 maxInt53 minInt53
        unfold maxInt53 at hbound
        change (xs.length : Int) ≤ 9007199254740991 at hbound
        change (if (xs.length : Int) > 9007199254740991 then 9007199254740991 else if (xs.length : Int) < -9007199254740991 then -9007199254740991 else (xs.length : Int)) = (xs.length : Int)
        split
        · omega
        · split <;> omega
      have hgt : clampInt53 (Int.ofNat xs.length) > oneInt := by
        rw [hclamp]; dsimp only [oneInt]; change (xs.length : Int) > 1; omega
      simp only [hgt, ↓reduceIte]
      apply listRemoveFirstWhereSpec_length_of_any
      rw [List.any_eq_true]
      cases xs with
      | nil => simp at hlen
      | cons hd tl =>
        have hhd : hd.terminal = true := by
          simp only [List.any_cons, Bool.or_eq_false_iff, Bool.not_eq_false'] at hany
          exact hany.1
        exact ⟨hd, List.Mem.head _, hhd⟩

/-- Theorem D3a: `replayBufferPush` preserves bounded capacity `≤ max 1 max_frames`. -/
theorem replayBufferPush_capacity (inp : ReplayPushInput)
    (hcap : (inp.entries.length : Int) ≤ (if inp.max_frames ≥ 1 then inp.max_frames else 1))
    (hbound : Int.ofNat (inp.entries.length + 1) ≤ maxInt53) :
    ((replayBufferPush inp).length : Int) ≤ (if inp.max_frames ≥ 1 then inp.max_frames else 1) := by
  unfold replayBufferPush
  dsimp only
  let cap := if inp.max_frames ≥ oneInt then inp.max_frames else oneInt
  have hcapEq : cap = (if inp.max_frames ≥ 1 then inp.max_frames else 1) := by
    dsimp only [cap, oneInt]; rfl
  let newEntry : ReplayEntry := { seq := inp.seq, priority_rank := inp.priority_rank, terminal := inp.terminal }
  let pushed := inp.entries ++ [newEntry]
  have hlen : pushed.length = inp.entries.length + 1 := by simp [pushed]
  have hclamp : clampInt53 (Int.ofNat pushed.length) = Int.ofNat pushed.length := by
    rw [hlen]
    unfold clampInt53 maxInt53 minInt53
    unfold maxInt53 at hbound
    change ((inp.entries.length + 1 : Nat) : Int) ≤ 9007199254740991 at hbound
    change (if ((inp.entries.length + 1 : Nat) : Int) > 9007199254740991 then 9007199254740991 else if ((inp.entries.length + 1 : Nat) : Int) < -9007199254740991 then -9007199254740991 else ((inp.entries.length + 1 : Nat) : Int)) = ((inp.entries.length + 1 : Nat) : Int)
    split
    · omega
    · split <;> omega
  by_cases hgt : clampInt53 (Int.ofNat pushed.length) > cap
  · rw [ite_eq_left_iff.mpr (fun h => absurd hgt h)]
    have hge2 : 2 ≤ pushed.length := by
      have hcap1 : 1 ≤ cap := by
        rw [hcapEq]
        by_cases hm : inp.max_frames ≥ 1 <;> simp [hm]
      rw [hclamp] at hgt
      change (pushed.length : Int) > cap at hgt
      omega
    have hdec := replayEvictOne_length_dec pushed hge2 (by rw [hlen]; exact hbound)
    change ((replayEvictOne { entries := pushed }).length : Int) ≤ _
    omega
  · rw [ite_eq_right_iff.mpr (fun h => absurd h hgt)]
    rw [hclamp] at hgt
    change (pushed.length : Int) ≤ _
    rw [← hcapEq]
    change ¬((pushed.length : Int) > cap) at hgt
    omega

/-- Theorem D3b: `replayBufferPush` preserves strictly ascending `seq` ordering. -/
theorem replayBufferPush_preserves_strict_seq (inp : ReplayPushInput)
    (hsorted : inp.entries.Pairwise (fun a b => a.seq < b.seq))
    (hgt : ∀ e ∈ inp.entries, e.seq < inp.seq) :
    (replayBufferPush inp).Pairwise (fun a b => a.seq < b.seq) := by
  unfold replayBufferPush
  dsimp only
  let newEntry : ReplayEntry := { seq := inp.seq, priority_rank := inp.priority_rank, terminal := inp.terminal }
  have hpushed : (inp.entries ++ [newEntry]).Pairwise (fun a b => a.seq < b.seq) := by
    rw [List.pairwise_append]
    refine ⟨hsorted, List.pairwise_singleton _ _, ?_⟩
    intro a ha b hb
    simp only [List.mem_singleton] at hb
    subst hb
    exact hgt a ha
  by_cases hcond : clampInt53 (Int.ofNat (inp.entries ++ [newEntry]).length) >
      (if inp.max_frames ≥ oneInt then inp.max_frames else oneInt)
  · rw [ite_eq_left_iff.mpr (fun h => absurd hcond h)]
    exact hpushed.sublist (replayEvictOne_sublist _)
  · rw [ite_eq_right_iff.mpr (fun h => absurd h hcond)]
    exact hpushed

/-- Theorem D4a: Whenever at least one non-terminal entry exists, `replayEvictOne`
    NEVER evicts any terminal entry. -/
theorem replayEvictOne_preserves_terminals_while_nonterminal (xs : List ReplayEntry)
    (hne : ∃ nt ∈ xs, nt.terminal = false) (t : ReplayEntry) (ht : t ∈ xs) (hterm : t.terminal = true) :
    t ∈ replayEvictOne { entries := xs } := by
  unfold replayEvictOne
  dsimp only
  cases hbr : xs.foldl minNonTerminalRankStep none with
  | some targetRank =>
    apply listRemoveFirstWhereSpec_mem_of_not_pred _ xs ht
    simp [hterm]
  | none =>
    have hany : xs.any (fun e => !e.terminal) = true := by
      rw [List.any_eq_true]
      rcases hne with ⟨nt, hntm, hntf⟩
      exact ⟨nt, hntm, by simp [hntf]⟩
    simp only [hany, ↓reduceIte]
    apply listRemoveFirstWhereSpec_mem_of_not_pred _ xs ht
    simp [hterm]

/-- Theorem D4b: Pushing a terminal entry (`inp.terminal = true`) ALWAYS preserves
    the newly pushed terminal entry in the resulting buffer (even when `max_frames = 1`
    and all prior entries were terminal!). -/
theorem replayBufferPush_preserves_newest_terminal (inp : ReplayPushInput)
    (hterm : inp.terminal = true) :
    ({ seq := inp.seq, priority_rank := inp.priority_rank, terminal := true } : ReplayEntry) ∈
      replayBufferPush inp := by
  unfold replayBufferPush
  dsimp only
  let newEntry : ReplayEntry := { seq := inp.seq, priority_rank := inp.priority_rank, terminal := true }
  have hne : ({ seq := inp.seq, priority_rank := inp.priority_rank, terminal := inp.terminal } : ReplayEntry) = newEntry := by
    simp [newEntry, hterm]
  rw [hne]
  by_cases hcond : clampInt53 (Int.ofNat (inp.entries ++ [newEntry]).length) >
      (if inp.max_frames ≥ oneInt then inp.max_frames else oneInt)
  · rw [ite_eq_left_iff.mpr (fun h => absurd hcond h)]
    unfold replayEvictOne
    dsimp only
    cases hbr : (inp.entries ++ [newEntry]).foldl minNonTerminalRankStep none with
    | some targetRank =>
      apply listRemoveFirstWhereSpec_mem_of_not_pred _ (inp.entries ++ [newEntry]) (by simp [newEntry])
      simp
    | none =>
      cases hany : (inp.entries ++ [newEntry]).any (fun e => !e.terminal) with
      | true =>
        simp only [↓reduceIte]
        apply listRemoveFirstWhereSpec_mem_of_not_pred _ (inp.entries ++ [newEntry]) (by simp [newEntry])
        simp
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte]
        by_cases hgt1 : clampInt53 (Int.ofNat (inp.entries ++ [newEntry]).length) > oneInt
        · rw [ite_eq_left_iff.mpr (fun h => absurd hgt1 h)]
          cases hxs : inp.entries with
          | nil =>
            simp [hxs, clampInt53, maxInt53, minInt53, oneInt] at hgt1
          | cons hd tl =>
            have hhdTerm : hd.terminal = true := by
              rw [hxs] at hany
              simp only [List.cons_append, List.any_cons, Bool.or_eq_false_iff, Bool.not_eq_false'] at hany
              exact hany.1
            simp [List.cons_append, listRemoveFirstWhereSpec, hhdTerm, newEntry]
        · rw [ite_eq_right_iff.mpr (fun h => absurd h hgt1)]
          simp [newEntry]
  · rw [ite_eq_right_iff.mpr (fun h => absurd h hcond)]
    simp [newEntry]

/-- Theorem D5: `serverRecvStreamFrame` delivers strictly monotonic `seq`, never
    delivers duplicates, and enforces strict `seq == last_acked_seq + 1` in `ReplaySyncLive`. -/
theorem serverRecvStreamFrame_monotone_and_live_strict (inp : ServerRecvFrameInput) :
    let out := serverRecvStreamFrame inp
    (out.action = .DeliverAndAck →
      inp.stream.last_acked_seq < inp.seq ∧
      out.next_stream.last_acked_seq = inp.seq ∧
      out.ack_seq = some inp.seq) ∧
    (out.action = .DuplicateAck →
      inp.seq ≤ inp.stream.last_acked_seq ∧
      inp.terminal = false ∧
      out.next_stream = inp.stream) ∧
    (inp.stream.sync_mode = .ReplaySyncLive →
      inp.stream.last_acked_seq < inp.seq →
      inp.seq ≠ satAdd inp.stream.last_acked_seq 1 →
      out.action = .CloseSequenceViolation) := by
  unfold serverRecvStreamFrame
  dsimp only [oneInt]
  refine ⟨?_, ?_, ?_⟩
  · intro hdel
    by_cases hle : inp.seq ≤ inp.stream.last_acked_seq
    · simp only [hle, ↓reduceIte] at hdel
      split at hdel
      · cases hdel
      · split at hdel <;> cases hdel
    · simp only [hle, ↓reduceIte] at hdel ⊢
      cases hmode : inp.stream.sync_mode with
      | ReplaySyncReplaying =>
        simp only [Bool.false_eq_true, ↓reduceIte]
        exact ⟨by omega, trivial, trivial⟩
      | ReplaySyncLive =>
        cases hne : (inp.seq != satAdd inp.stream.last_acked_seq 1) with
        | true => simp [hmode, hne] at hdel
        | false =>
          simp only [Bool.false_eq_true, ↓reduceIte]
          exact ⟨by omega, trivial, trivial⟩
      | Legacy =>
        cases heq1 : (inp.seq == satAdd inp.stream.last_acked_seq 1) with
        | true =>
          simp only [↓reduceIte, Bool.false_eq_true]
          exact ⟨by omega, trivial, trivial⟩
        | false =>
          by_cases hrm : inp.seq ≤ inp.stream.reattach_max_seq
          · simp only [Bool.false_eq_true, hrm, ↓reduceIte]
            exact ⟨by omega, trivial, trivial⟩
          · cases hbnd : inp.stream.tail_eviction_boundary with
            | none => simp [hmode, heq1, hrm, hbnd] at hdel
            | some bnd =>
              cases htok : (decide (inp.stream.last_acked_seq ≥ bnd) &&
                  decide (inp.stream.reattach_max_seq > inp.stream.last_acked_seq) &&
                  inp.seq == satAdd inp.stream.reattach_max_seq 1) with
              | false => simp [hmode, heq1, hrm, hbnd, htok] at hdel
              | true =>
                simp only [Bool.false_eq_true, hrm, htok, Bool.not_true, ↓reduceIte]
                exact ⟨by omega, trivial, trivial⟩
  · intro hdup
    by_cases hle : inp.seq ≤ inp.stream.last_acked_seq
    · simp only [hle, ↓reduceIte] at hdup ⊢
      cases hterm : inp.terminal with
      | true => simp [hterm] at hdup
      | false =>
        simp only [hterm, Bool.false_eq_true, ↓reduceIte] at hdup ⊢
        by_cases hbr : ((inp.stream.sync_mode == .ReplaySyncReplaying) && decide (inp.seq > inp.stream.reattach_acked_seq)) = true
        · simp [hbr] at hdup
        · simp only [hbr]
          exact ⟨trivial, trivial, rfl⟩
    · simp only [hle, ↓reduceIte] at hdup
      cases hmode : inp.stream.sync_mode with
      | ReplaySyncReplaying => simp [hmode] at hdup
      | ReplaySyncLive =>
        cases hne : (inp.seq != satAdd inp.stream.last_acked_seq 1) <;> simp [hmode, hne] at hdup
      | Legacy =>
        cases heq1 : (inp.seq == satAdd inp.stream.last_acked_seq 1) with
        | true => simp [hmode, heq1] at hdup
        | false =>
          by_cases hrm : inp.seq ≤ inp.stream.reattach_max_seq
          · simp [hmode, heq1, hrm] at hdup
          · cases hbnd : inp.stream.tail_eviction_boundary with
            | none => simp [hmode, heq1, hrm, hbnd] at hdup
            | some bnd =>
              cases htok : (decide (inp.stream.last_acked_seq ≥ bnd) &&
                  decide (inp.stream.reattach_max_seq > inp.stream.last_acked_seq) &&
                  inp.seq == satAdd inp.stream.reattach_max_seq 1) <;>
                simp [hmode, heq1, hrm, hbnd, htok] at hdup
  · intro hlive hgt hne
    have hnotle : ¬ (inp.seq ≤ inp.stream.last_acked_seq) := by omega
    simp only [hnotle, ↓reduceIte, hlive]
    have hbne : (inp.seq != satAdd inp.stream.last_acked_seq 1) = true := by
      simp [bne, hne]
    simp [hbne]

/-- Theorem D6: `serverRecvReplaySync` matches `DuplexFixed.serverRecvSync` guards:
    `EnterLive` succeeds iff `sync_mode = ReplaySyncReplaying ∧ synced_seq ≥ last_acked_seq`,
    advancing `last_acked_seq` monotonically and transitioning to `ReplaySyncLive`. -/
theorem serverRecvReplaySync_guards (inp : ServerRecvReplaySyncInput) :
    let out := serverRecvReplaySync inp
    (out.action = .EnterLive ↔
      inp.stream.sync_mode = .ReplaySyncReplaying ∧ inp.stream.last_acked_seq ≤ inp.synced_seq) ∧
    (out.action = .EnterLive →
      out.next_stream.sync_mode = .ReplaySyncLive ∧
      out.next_stream.last_acked_seq = inp.synced_seq ∧
      inp.stream.last_acked_seq ≤ out.next_stream.last_acked_seq ∧
      out.next_stream.tail_eviction_boundary = none) := by
  unfold serverRecvReplaySync
  dsimp only
  have hmodeEq : ∀ m : StreamSyncMode, (m != .ReplaySyncReplaying) = false ↔ m = .ReplaySyncReplaying := by
    intro m; cases m <;> simp [bne] <;> decide
  constructor
  · constructor
    · intro h
      split at h
      · cases h
      · rename_i hnotbad
        simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hnotbad
        have hmfalse : (inp.stream.sync_mode != .ReplaySyncReplaying) = false := by
          cases hb : (inp.stream.sync_mode != .ReplaySyncReplaying)
          · rfl
          · exact absurd hb hnotbad.1
        exact ⟨(hmodeEq _).mp hmfalse, by omega⟩
    · rintro ⟨hm, hle⟩
      have hnotlt : ¬ (inp.synced_seq < inp.stream.last_acked_seq) := by omega
      have hneF : (StreamSyncMode.ReplaySyncReplaying != StreamSyncMode.ReplaySyncReplaying) = false := rfl
      have hcond : ((inp.stream.sync_mode != .ReplaySyncReplaying) || decide (inp.synced_seq < inp.stream.last_acked_seq)) = false := by
        simp [hm, hneF, hnotlt]
      simp [hcond]
  · intro h
    split at h
    · cases h
    · rename_i hnotbad
      simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hnotbad
      have hmfalse : (inp.stream.sync_mode != .ReplaySyncReplaying) = false := by
        cases hb : (inp.stream.sync_mode != .ReplaySyncReplaying)
        · rfl
        · exact absurd hb hnotbad.1
      have hcond : ((inp.stream.sync_mode != .ReplaySyncReplaying) || decide (inp.synced_seq < inp.stream.last_acked_seq)) = false := by
        simp [hmfalse, hnotbad.2]
      have hmax : (if inp.stream.last_acked_seq ≥ inp.synced_seq then inp.stream.last_acked_seq else inp.synced_seq) = inp.synced_seq := by
        split <;> omega
      simp [hcond, hmax, show inp.stream.last_acked_seq ≤ inp.synced_seq by omega]

/-! ## 4. Multi-Step Inductive Reachability (`DuplexFixed` Refinement over Live Kernel Functions) -/

/-- Paired client+server stream state driven exclusively by `DuplexKernelSpec` functions.
    Models full asynchronous delivery, non-atomic replay queues (`pending_replay`),
    mid-replay disconnects, and delayed/lost server ACKs. -/
structure DuplexTraceState where
  cap : Int
  client_entries : List ReplayEntry
  client_next_seq : Int
  client_finished : Bool
  server : ServerStreamState
  connected : Bool
  pending_replay : List ReplayEntry
  replay_sync_target : Option Int
  false_4005 : Bool
  deriving Repr

/-- Initial connected live stream state (at `seq = 0`, `ReplaySyncLive`). -/
def duplexTraceInit (cap : Int) : DuplexTraceState := {
  cap := cap
  client_entries := []
  client_next_seq := 0
  client_finished := false
  server := {
    last_acked_seq := 0
    reattach_max_seq := 0
    reattach_acked_seq := 0
    sync_mode := .ReplaySyncLive
    tail_eviction_boundary := none
    reattached := false
  }
  connected := true
  pending_replay := []
  replay_sync_target := none
  false_4005 := false
}

def duplexStepEmit (s : DuplexTraceState) (prio : Option Int) (isTerm : Bool) : DuplexTraceState :=
  let nextSeq := s.client_next_seq + 1
  let nextEntries := replayBufferPush {
    entries := s.client_entries
    max_frames := s.cap
    seq := nextSeq
    priority_rank := prio
    terminal := isTerm
  }
  let liveNow := s.connected && (s.server.sync_mode == .ReplaySyncLive)
  let nextSrv :=
    if liveNow then
      (serverRecvStreamFrame { stream := s.server, seq := nextSeq, terminal := isTerm }).next_stream
    else s.server
  let bad4005 :=
    s.false_4005 ||
    (liveNow &&
      ((serverRecvStreamFrame { stream := s.server, seq := nextSeq, terminal := isTerm }).action == .CloseSequenceViolation))
  {
    cap := s.cap
    client_entries := nextEntries
    client_next_seq := nextSeq
    client_finished := isTerm
    server := nextSrv
    connected := s.connected
    pending_replay := s.pending_replay
    replay_sync_target := s.replay_sync_target
    false_4005 := bad4005
  }

/-- Non-atomic reconnect step (`hello` → `welcome` → enqueue replay buffer),
    leaving the server genuinely in `ReplaySyncReplaying` so subsequent steps can
    deliver replay frames one-by-one, interleave duplicates/ACKs, or disconnect
    mid-replay! -/
def duplexStepReattachHello (s : DuplexTraceState) : DuplexTraceState :=
  let minBuf := s.client_entries.head?.map (·.seq)
  let maxBuf := s.client_entries.getLast?.map (·.seq)
  let reattached := serverReconcileStreamReattach {
    stream := s.server
    reported_last_seq := s.client_next_seq
    reported_min_buffered_seq := minBuf
    reported_max_buffered_seq := maxBuf
    reported_buffered_count := some (Int.ofNat s.client_entries.length)
    supports_replay_sync := true
  }
  let plan := clientPlanWelcomeReplay {
    entries := s.client_entries
    acked_seq := reattached.last_acked_seq
    next_seq := s.client_next_seq
    finished := s.client_finished
    supports_replay_sync := true
  }
  {
    cap := s.cap
    client_entries := plan.remaining_entries
    client_next_seq := s.client_next_seq
    client_finished := s.client_finished
    server := reattached
    connected := true
    pending_replay := plan.remaining_entries
    replay_sync_target := some (plan.replay_sync_seq.getD s.client_next_seq)
    false_4005 := s.false_4005
  }

/-- Deliver one queued replay frame from `pending_replay` to `serverRecvStreamFrame`. -/
def duplexStepDeliverReplayFrame (s : DuplexTraceState) (e : ReplayEntry)
    (rest : List ReplayEntry) : DuplexTraceState :=
  let out := serverRecvStreamFrame { stream := s.server, seq := e.seq, terminal := e.terminal }
  let bad := out.action == .CloseSequenceViolation
  { s with
    server := out.next_stream
    pending_replay := rest
    false_4005 := s.false_4005 || bad
  }

/-- Deliver a non-terminal duplicate frame (from an unacked wire retransmission)
    to `serverRecvStreamFrame`. -/
def duplexStepDeliverDuplicate (s : DuplexTraceState) (dupSeq : Int) : DuplexTraceState :=
  let out := serverRecvStreamFrame { stream := s.server, seq := dupSeq, terminal := false }
  let bad := out.action == .CloseSequenceViolation
  { s with
    server := out.next_stream
    false_4005 := s.false_4005 || bad
  }

/-- Deliver the `replay_sync` barrier once `pending_replay` is empty,
    transitioning `ReplaySyncReplaying` → `ReplaySyncLive`. -/
def duplexStepDeliverReplaySync (s : DuplexTraceState) (targetSeq : Int) : DuplexTraceState :=
  let syncOut := serverRecvReplaySync { stream := s.server, synced_seq := targetSeq }
  let bad := syncOut.action == .CloseSequenceViolation
  { s with
    server := syncOut.next_stream
    replay_sync_target := none
    false_4005 := s.false_4005 || bad
  }

def duplexStepDisconnect (s : DuplexTraceState) : DuplexTraceState :=
  { s with
    connected := false
    pending_replay := []
    replay_sync_target := none
  }

def duplexStepRecvAck (s : DuplexTraceState) (ackSeq : Int) : DuplexTraceState :=
  let ackOut := clientRecvStreamAck {
    entries := s.client_entries
    acked_seq := ackSeq
    finished := s.client_finished
  }
  { s with client_entries := ackOut.remaining_entries }

/-- Granular asynchronous multi-step reachability relation executing arbitrary
    interleavings of:
    1. `emit`: client emits next sequenced frame (with arbitrary priority eviction;
       delivered immediately iff live-connected, else buffered until reconnect),
    2. `disconnect`: transport drops at ANY time — including mid-`ReplaySyncReplaying`!,
    3. `reattachHello`: non-atomic `hello → serverReconcileStreamReattach →
       clientPlanWelcomeReplay` entering `ReplaySyncReplaying` with queued `pending_replay`,
    4. `deliverReplayFrame`: step-by-step server delivery of queued replay frames,
    5. `deliverDuplicate`: non-terminal duplicate retransmission delivery (`DuplicateAck`),
    6. `deliverReplaySync`: barrier delivery transitioning `ReplaySyncReplaying → ReplaySyncLive`,
    7. `recvAck`: asynchronous/optional server ACK pruning (ACKs may be arbitrarily delayed or lost!). -/
inductive DuplexTraceReachable (cap : Int) (hcap : 1 ≤ cap) (hcapMax : cap < maxInt53) :
    DuplexTraceState → Prop where
  | init : DuplexTraceReachable cap hcap hcapMax (duplexTraceInit cap)
  | emit (s : DuplexTraceState) (prio : Option Int) (isTerm : Bool)
      (hreach : DuplexTraceReachable cap hcap hcapMax s)
      (hnotfin : s.client_finished = false)
      (hbarrier : s.connected = false ∨ s.server.sync_mode = .ReplaySyncLive)
      (hseqBound : s.client_next_seq + 1 < maxInt53) :
      DuplexTraceReachable cap hcap hcapMax (duplexStepEmit s prio isTerm)
  | disconnect (s : DuplexTraceState)
      (hreach : DuplexTraceReachable cap hcap hcapMax s) :
      DuplexTraceReachable cap hcap hcapMax (duplexStepDisconnect s)
  | reattachHello (s : DuplexTraceState)
      (hreach : DuplexTraceReachable cap hcap hcapMax s)
      (hdisc : s.connected = false)
      (hseqBound : s.client_next_seq + 1 < maxInt53) :
      DuplexTraceReachable cap hcap hcapMax (duplexStepReattachHello s)
  | deliverReplayFrame (s : DuplexTraceState) (e : ReplayEntry) (rest : List ReplayEntry)
      (hreach : DuplexTraceReachable cap hcap hcapMax s)
      (hconn : s.connected = true)
      (hq : s.pending_replay = e :: rest) :
      DuplexTraceReachable cap hcap hcapMax (duplexStepDeliverReplayFrame s e rest)
  | deliverDuplicate (s : DuplexTraceState) (dupSeq : Int)
      (hreach : DuplexTraceReachable cap hcap hcapMax s)
      (hconn : s.connected = true)
      (hle : dupSeq ≤ s.server.last_acked_seq)
      (hreattachOk : s.server.sync_mode = .ReplaySyncReplaying → dupSeq ≤ s.server.reattach_acked_seq) :
      DuplexTraceReachable cap hcap hcapMax (duplexStepDeliverDuplicate s dupSeq)
  | deliverReplaySync (s : DuplexTraceState) (targetSeq : Int)
      (hreach : DuplexTraceReachable cap hcap hcapMax s)
      (hconn : s.connected = true)
      (hempty : s.pending_replay = [])
      (htarget : s.replay_sync_target = some targetSeq) :
      DuplexTraceReachable cap hcap hcapMax (duplexStepDeliverReplaySync s targetSeq)
  | recvAck (s : DuplexTraceState) (ackSeq : Int)
      (hreach : DuplexTraceReachable cap hcap hcapMax s)
      (hackBound : ackSeq ≤ s.server.last_acked_seq) :
      DuplexTraceReachable cap hcap hcapMax (duplexStepRecvAck s ackSeq)

/-- Inductive invariant maintained across EVERY granular state (disconnected,
    mid-replay `ReplaySyncReplaying`, and live `ReplaySyncLive`). -/
structure DuplexTraceInv (cap : Int) (s : DuplexTraceState) : Prop where
  cap_eq : s.cap = cap
  no_false_4005 : s.false_4005 = false
  nonneg_next : 0 ≤ s.client_next_seq
  nonneg_acked : 0 ≤ s.server.last_acked_seq
  acked_le_next : s.server.last_acked_seq ≤ s.client_next_seq
  live_eq : s.connected = true → s.server.sync_mode = .ReplaySyncLive →
    s.server.last_acked_seq = s.client_next_seq
  disc_no_target : s.connected = false → s.replay_sync_target = none
  replay_mode_iff : s.connected = true →
    (s.replay_sync_target.isSome ↔ s.server.sync_mode = .ReplaySyncReplaying)
  replay_target_eq : ∀ t, s.replay_sync_target = some t → t = s.client_next_seq
  pending_sorted : s.pending_replay.Pairwise (fun a b => a.seq < b.seq)
  pending_gt_acked : s.connected = true → ∀ e ∈ s.pending_replay, s.server.last_acked_seq < e.seq
  pending_le_next : ∀ e ∈ s.pending_replay, e.seq ≤ s.client_next_seq
  pending_nonempty_replaying : s.connected = true → s.pending_replay ≠ [] →
    s.server.sync_mode = .ReplaySyncReplaying
  entries_cap : (s.client_entries.length : Int) ≤ cap
  entries_sorted : s.client_entries.Pairwise (fun a b => a.seq < b.seq)
  entries_bounded : ∀ e ∈ s.client_entries, 1 ≤ e.seq ∧ e.seq ≤ s.client_next_seq
  terminal_unique : s.client_finished = false → ∀ e ∈ s.client_entries, e.terminal = false
  terminal_preserved : s.client_finished = true →
    s.server.last_acked_seq = s.client_next_seq ∨
    ∃ e ∈ s.client_entries, e.seq = s.client_next_seq ∧ e.terminal = true

/-- Theorem D7 (Granular Multi-Step Inductive Reachability — `DuplexFixed` Kernel Refinement):
    Across ANY asynchronous sequence of frame emits (with arbitrary priority eviction),
    mid-replay or live disconnects, non-atomic `reattachHello`, step-by-step replay
    delivery, duplicate wire retransmissions, `replay_sync` barriers, and delayed/lost
    server ACKs:
    1. `false_4005 = false` (ZERO false sequence violations!),
    2. `0 ≤ server.last_acked_seq ≤ client_next_seq` (and exact equality when live),
    3. `client_entries.length ≤ cap` and strictly ascending `seq`,
    4. Once emitted, the terminal frame is NEVER lost before being acknowledged! -/
theorem duplexTrace_sound (cap : Int) (hcap : 1 ≤ cap) (hcapMax : cap < maxInt53)
    (s : DuplexTraceState) (h : DuplexTraceReachable cap hcap hcapMax s) :
    DuplexTraceInv cap s := by
  induction h with
  | init =>
    exact {
      cap_eq := rfl
      no_false_4005 := rfl
      nonneg_next := by dsimp only [duplexTraceInit]; omega
      nonneg_acked := by dsimp only [duplexTraceInit]; omega
      acked_le_next := by dsimp only [duplexTraceInit]; omega
      live_eq := fun _ _ => rfl
      disc_no_target := fun h => by cases h
      replay_mode_iff := fun _ => by simp [duplexTraceInit]
      replay_target_eq := fun _ h => by cases h
      pending_sorted := .nil
      pending_gt_acked := fun _ _ hm => by cases hm
      pending_le_next := fun _ hm => by cases hm
      pending_nonempty_replaying := fun _ hne => absurd rfl hne
      entries_cap := by dsimp only [duplexTraceInit]; simp; omega
      entries_sorted := .nil
      entries_bounded := fun _ hm => by cases hm
      terminal_unique := fun _ _ hm => by cases hm
      terminal_preserved := fun h => by cases h
    }
  | @emit s prio isTerm hreach hnotfin hbarrier hseqBound ih =>
    have hcapEq : s.cap = cap := ih.cap_eq
    have hcapMax' : (if s.cap ≥ 1 then s.cap else 1) = cap := by
      rw [hcapEq]; simp [hcap]
    have hlenBound : Int.ofNat (s.client_entries.length + 1) ≤ maxInt53 := by
      have := ih.entries_cap
      change ((s.client_entries.length + 1 : Nat) : Int) ≤ maxInt53
      omega
    have hpushCap : ((replayBufferPush {
        entries := s.client_entries, max_frames := s.cap,
        seq := s.client_next_seq + 1, priority_rank := prio, terminal := isTerm
      }).length : Int) ≤ cap := by
      rw [← hcapMax']
      exact replayBufferPush_capacity _ (by rw [hcapMax']; exact ih.entries_cap) hlenBound
    have hpushSub : (replayBufferPush {
        entries := s.client_entries, max_frames := s.cap,
        seq := s.client_next_seq + 1, priority_rank := prio, terminal := isTerm
      }).Sublist (s.client_entries ++ [({ seq := s.client_next_seq + 1, priority_rank := prio, terminal := isTerm } : ReplayEntry)]) := by
      unfold replayBufferPush
      dsimp only
      let ne : ReplayEntry := { seq := s.client_next_seq + 1, priority_rank := prio, terminal := isTerm }
      by_cases hcond : clampInt53 (Int.ofNat (s.client_entries ++ [ne]).length) >
          (if s.cap ≥ oneInt then s.cap else oneInt)
      · rw [ite_eq_left_iff.mpr (fun h => absurd hcond h)]
        exact replayEvictOne_sublist _
      · rw [ite_eq_right_iff.mpr (fun h => absurd h hcond)]
        exact List.Sublist.refl _
    have hpushSorted : (replayBufferPush {
        entries := s.client_entries, max_frames := s.cap,
        seq := s.client_next_seq + 1, priority_rank := prio, terminal := isTerm
      }).Pairwise (fun a b => a.seq < b.seq) :=
      replayBufferPush_preserves_strict_seq _ ih.entries_sorted
        (fun e he => by dsimp only; have := (ih.entries_bounded e he).2; omega)
    have hpushBounded : ∀ e ∈ replayBufferPush {
        entries := s.client_entries, max_frames := s.cap,
        seq := s.client_next_seq + 1, priority_rank := prio, terminal := isTerm
      }, 1 ≤ e.seq ∧ e.seq ≤ s.client_next_seq + 1 := by
      intro e he
      have hm := hpushSub.subset he
      simp only [List.mem_append, List.mem_singleton] at hm
      rcases hm with foldm | rfl
      · have hb := ih.entries_bounded e foldm; omega
      · dsimp only; have := ih.nonneg_next; omega
    have hsatNext : satAdd s.client_next_seq 1 = s.client_next_seq + 1 := by
      unfold satAdd clampInt53 maxInt53 minInt53
      unfold maxInt53 at hseqBound
      have := ih.nonneg_next
      split
      · omega
      · split <;> omega
    dsimp only [duplexStepEmit]
    rcases hbarrier with hdisc | hlive
    · -- Disconnected emit: buffers only, never touches server state
      have hliveNow : (s.connected && (s.server.sync_mode == .ReplaySyncLive)) = false := by
        simp [hdisc]
      refine {
        cap_eq := hcapEq
        no_false_4005 := by simp [hliveNow, ih.no_false_4005]
        nonneg_next := by dsimp only; have := ih.nonneg_next; omega
        nonneg_acked := by simp [hliveNow, ih.nonneg_acked]
        acked_le_next := by simp [hliveNow]; have := ih.acked_le_next; omega
        live_eq := fun hc => by simp [hdisc] at hc
        disc_no_target := fun _ => ih.disc_no_target hdisc
        replay_mode_iff := fun hc => by simp [hdisc] at hc
        replay_target_eq := fun _ ht => by
          have hnone := ih.disc_no_target hdisc
          rw [hnone] at ht; cases ht
        pending_sorted := ih.pending_sorted
        pending_gt_acked := fun hc => by simp [hdisc] at hc
        pending_le_next := fun e he => by dsimp only; have := ih.pending_le_next e he; omega
        pending_nonempty_replaying := fun hc => by simp [hdisc] at hc
        entries_cap := hpushCap
        entries_sorted := hpushSorted
        entries_bounded := hpushBounded
        terminal_unique := fun hf e he => by
          have hm := hpushSub.subset he
          simp only [List.mem_append, List.mem_singleton] at hm
          rcases hm with foldm | rfl
          · exact ih.terminal_unique hnotfin e foldm
          · exact hf
        terminal_preserved := fun ht => by
          refine Or.inr ⟨{ seq := s.client_next_seq + 1, priority_rank := prio, terminal := true }, ?_, rfl, rfl⟩
          exact replayBufferPush_preserves_newest_terminal _ ht
      }
    · -- Connected in ReplaySyncLive (or disconnected in ReplaySyncLive)
      cases hconn : s.connected with
      | false =>
        have hliveNow : (false && (s.server.sync_mode == .ReplaySyncLive)) = false := rfl
        refine {
          cap_eq := hcapEq
          no_false_4005 := by simp [hliveNow, ih.no_false_4005]
          nonneg_next := by dsimp only; have := ih.nonneg_next; omega
          nonneg_acked := by simp [hliveNow, ih.nonneg_acked]
          acked_le_next := by simp [hliveNow]; have := ih.acked_le_next; omega
          live_eq := fun hc => by simp at hc
          disc_no_target := fun _ => ih.disc_no_target hconn
          replay_mode_iff := fun hc => by simp at hc
          replay_target_eq := fun _ ht => by
            have hnone := ih.disc_no_target hconn
            rw [hnone] at ht; cases ht
          pending_sorted := ih.pending_sorted
          pending_gt_acked := fun hc => by simp at hc
          pending_le_next := fun e he => by dsimp only; have := ih.pending_le_next e he; omega
          pending_nonempty_replaying := fun hc => by simp at hc
          entries_cap := hpushCap
          entries_sorted := hpushSorted
          entries_bounded := hpushBounded
          terminal_unique := fun hf e he => by
            have hm := hpushSub.subset he
            simp only [List.mem_append, List.mem_singleton] at hm
            rcases hm with foldm | rfl
            · exact ih.terminal_unique hnotfin e foldm
            · exact hf
          terminal_preserved := fun ht => by
            refine Or.inr ⟨{ seq := s.client_next_seq + 1, priority_rank := prio, terminal := true }, ?_, rfl, rfl⟩
            exact replayBufferPush_preserves_newest_terminal _ ht
        }
      | true =>
        have hliveNow : (true && (s.server.sync_mode == .ReplaySyncLive)) = true := by
          rw [hlive]; rfl
        have hackEq : s.server.last_acked_seq = s.client_next_seq := ih.live_eq hconn hlive
        have hnoTarget : s.replay_sync_target = none := by
          cases ht : s.replay_sync_target with
          | none => rfl
          | some _ =>
            have hrep := (ih.replay_mode_iff hconn).mp (by simp [ht])
            rw [hlive] at hrep; cases hrep
        have hnoPending : s.pending_replay = [] := by
          cases hp : s.pending_replay with
          | nil => rfl
          | cons _ _ =>
            have hrep := ih.pending_nonempty_replaying hconn (by simp [hp])
            rw [hlive] at hrep; cases hrep
        have hstep : serverRecvStreamFrame {
            stream := s.server, seq := s.client_next_seq + 1, terminal := isTerm
          } = {
            action := .DeliverAndAck
            next_stream := { s.server with last_acked_seq := s.client_next_seq + 1 }
            ack_seq := some (s.client_next_seq + 1)
          } := by
          unfold serverRecvStreamFrame
          dsimp only [oneInt]
          have hnotle : ¬ (s.client_next_seq + 1 ≤ s.server.last_acked_seq) := by omega
          rw [ite_eq_right_iff.mpr (fun h => absurd h hnotle)]
          simp [hlive, hackEq, hsatNext]
        have hneq4005 : (ServerFrameAction.DeliverAndAck == ServerFrameAction.CloseSequenceViolation) = false := rfl
        refine {
          cap_eq := hcapEq
          no_false_4005 := by simp [hliveNow, hstep, hneq4005, ih.no_false_4005]
          nonneg_next := by dsimp only; have := ih.nonneg_next; omega
          nonneg_acked := by simp [hliveNow, hstep]; have := ih.nonneg_next; omega
          acked_le_next := by simp [hliveNow, hstep]
          live_eq := fun _ _ => by simp [hliveNow, hstep]
          disc_no_target := fun hc => by simp at hc
          replay_mode_iff := fun _ => by
            have hliveBeq : (StreamSyncMode.ReplaySyncLive == StreamSyncMode.ReplaySyncLive) = true := rfl
            simp [hstep, hnoTarget, hlive, hliveBeq]
          replay_target_eq := fun _ ht => by rw [hnoTarget] at ht; cases ht
          pending_sorted := by rw [hnoPending]; exact .nil
          pending_gt_acked := fun _ _ hm => by rw [hnoPending] at hm; cases hm
          pending_le_next := fun _ hm => by rw [hnoPending] at hm; cases hm
          pending_nonempty_replaying := fun _ hne => absurd hnoPending hne
          entries_cap := hpushCap
          entries_sorted := hpushSorted
          entries_bounded := hpushBounded
          terminal_unique := fun hf e he => by
            have hm := hpushSub.subset he
            simp only [List.mem_append, List.mem_singleton] at hm
            rcases hm with foldm | rfl
            · exact ih.terminal_unique hnotfin e foldm
            · exact hf
          terminal_preserved := fun _ => Or.inl (by simp [hliveNow, hstep])
        }
  | @disconnect s hreach ih =>
    exact {
      cap_eq := ih.cap_eq
      no_false_4005 := ih.no_false_4005
      nonneg_next := ih.nonneg_next
      nonneg_acked := ih.nonneg_acked
      acked_le_next := ih.acked_le_next
      live_eq := fun hc => by cases hc
      disc_no_target := fun _ => rfl
      replay_mode_iff := fun hc => by cases hc
      replay_target_eq := fun _ ht => by cases ht
      pending_sorted := .nil
      pending_gt_acked := fun hc => by cases hc
      pending_le_next := fun _ hm => by cases hm
      pending_nonempty_replaying := fun hc => by cases hc
      entries_cap := ih.entries_cap
      entries_sorted := ih.entries_sorted
      entries_bounded := ih.entries_bounded
      terminal_unique := ih.terminal_unique
      terminal_preserved := ih.terminal_preserved
    }
  | @reattachHello s hreach hdisc hseqBound ih =>
    dsimp only [duplexStepReattachHello]
    set minBuf := s.client_entries.head?.map (·.seq)
    set maxBuf := s.client_entries.getLast?.map (·.seq)
    set reattached := serverReconcileStreamReattach {
      stream := s.server
      reported_last_seq := s.client_next_seq
      reported_min_buffered_seq := minBuf
      reported_max_buffered_seq := maxBuf
      reported_buffered_count := some (Int.ofNat s.client_entries.length)
      supports_replay_sync := true
    }
    have hreattachMode : reattached.sync_mode = .ReplaySyncReplaying := by
      simp [reattached, serverReconcileStreamReattach]
    have hreattachNonneg : 0 ≤ reattached.last_acked_seq := by
      dsimp only [reattached]
      unfold serverReconcileStreamReattach
      simp only [↓reduceIte, oneInt]
      cases hmin : minBuf with
      | none => exact ih.nonneg_acked
      | some mb =>
        dsimp only
        by_cases hgt : mb > satAdd s.server.last_acked_seq 1
        · simp only [hgt, ↓reduceIte]
          have hmb1 : 1 ≤ mb := by
            cases hce : s.client_entries with
            | nil => simp [minBuf, hce] at hmin
            | cons hd tl =>
              simp only [minBuf, hce, List.head?_cons, Option.map_some, Option.some.injEq] at hmin
              rw [← hmin]
              exact (ih.entries_bounded hd (by simp [hce])).1
          have hmbMax : mb ≤ s.client_next_seq := by
            cases hce : s.client_entries with
            | nil => simp [minBuf, hce] at hmin
            | cons hd tl =>
              simp only [minBuf, hce, List.head?_cons, Option.map_some, Option.some.injEq] at hmin
              rw [← hmin]
              exact (ih.entries_bounded hd (by simp [hce])).2
          have hsubNonneg : 0 ≤ satSub mb 1 := by
            unfold satSub clampInt53 maxInt53 minInt53
            unfold maxInt53 at hseqBound
            split
            · omega
            · split <;> omega
          by_cases hle : satSub mb 1 ≤ s.client_next_seq
          · simp [hle, hsubNonneg]
          · simp [hle, ih.nonneg_next]
        · simp only [hgt, ↓reduceIte]; exact ih.nonneg_acked
    have hreattachLe : reattached.last_acked_seq ≤ s.client_next_seq := by
      dsimp only [reattached]
      unfold serverReconcileStreamReattach
      simp only [↓reduceIte, oneInt]
      cases hmin : minBuf with
      | none => exact ih.acked_le_next
      | some mb =>
        dsimp only
        by_cases hgt : mb > satAdd s.server.last_acked_seq 1
        · simp only [hgt, ↓reduceIte]
          by_cases hle : satSub mb 1 ≤ s.client_next_seq
          · simp [hle]
          · simp [hle]
        · simp only [hgt, ↓reduceIte]; exact ih.acked_le_next
    have hreattachGeOld : s.server.last_acked_seq ≤ reattached.last_acked_seq := by
      dsimp only [reattached]
      unfold serverReconcileStreamReattach
      simp only [↓reduceIte, oneInt]
      cases hmin : minBuf with
      | none => exact Int.le_refl _
      | some mb =>
        dsimp only
        by_cases hgt : mb > satAdd s.server.last_acked_seq 1
        · simp only [hgt, ↓reduceIte]
          have hmbMax : mb ≤ s.client_next_seq := by
            cases hce : s.client_entries with
            | nil => simp [minBuf, hce] at hmin
            | cons hd tl =>
              simp only [minBuf, hce, List.head?_cons, Option.map_some, Option.some.injEq] at hmin
              rw [← hmin]
              exact (ih.entries_bounded hd (by simp [hce])).2
          have hsat1 : satAdd s.server.last_acked_seq 1 = s.server.last_acked_seq + 1 := by
            unfold satAdd clampInt53 maxInt53 minInt53
            unfold maxInt53 at hseqBound
            have := ih.nonneg_acked; have := ih.acked_le_next
            split
            · omega
            · split <;> omega
          have hsatSub : satSub mb 1 = mb - 1 := by
            unfold satSub clampInt53 maxInt53 minInt53
            unfold maxInt53 at hseqBound
            have := ih.nonneg_acked; have := ih.acked_le_next
            rw [hsat1] at hgt
            split
            · omega
            · split <;> omega
          rw [hsat1] at hgt
          by_cases hle : satSub mb 1 ≤ s.client_next_seq
          · simp [hle]; rw [hsatSub]; omega
          · simp [hle, ih.acked_le_next]
        · simp only [hgt, ↓reduceIte]; exact Int.le_refl _
    set plan := clientPlanWelcomeReplay {
      entries := s.client_entries
      acked_seq := reattached.last_acked_seq
      next_seq := s.client_next_seq
      finished := s.client_finished
      supports_replay_sync := true
    }
    have hremSub : plan.remaining_entries.Sublist s.client_entries := by
      simp only [plan, clientPlanWelcomeReplay, replayBufferAck]
      exact List.filter_sublist
    have hremSorted : plan.remaining_entries.Pairwise (fun a b => a.seq < b.seq) :=
      ih.entries_sorted.sublist hremSub
    have hremGt : ∀ e ∈ plan.remaining_entries, reattached.last_acked_seq < e.seq := by
      intro e he
      simp only [plan, clientPlanWelcomeReplay, replayBufferAck, List.mem_filter, decide_eq_true_eq] at he
      exact he.2
    have hremBound : ∀ e ∈ plan.remaining_entries, 1 ≤ e.seq ∧ e.seq ≤ s.client_next_seq :=
      fun e he => ih.entries_bounded e (hremSub.subset he)
    have hsyncSeq : plan.replay_sync_seq.getD s.client_next_seq = s.client_next_seq := by
      simp [plan, clientPlanWelcomeReplay]
    refine {
      cap_eq := ih.cap_eq
      no_false_4005 := ih.no_false_4005
      nonneg_next := ih.nonneg_next
      nonneg_acked := hreattachNonneg
      acked_le_next := hreattachLe
      live_eq := fun _ hlive => by rw [hreattachMode] at hlive; cases hlive
      disc_no_target := fun hc => by cases hc
      replay_mode_iff := fun _ => by simp [hreattachMode]
      replay_target_eq := fun t ht => by
        simp only [hsyncSeq, Option.some.injEq] at ht
        exact ht.symm
      pending_sorted := hremSorted
      pending_gt_acked := fun _ => hremGt
      pending_le_next := fun e he => (hremBound e he).2
      pending_nonempty_replaying := fun _ _ => hreattachMode
      entries_cap := by dsimp only; have := hremSub.length_le; have := ih.entries_cap; omega
      entries_sorted := hremSorted
      entries_bounded := hremBound
      terminal_unique := fun hf e he => ih.terminal_unique hf e (hremSub.subset he)
      terminal_preserved := fun ht => by
        dsimp only
        rcases ih.terminal_preserved ht with heq | ⟨e, hem, hseq, hterm⟩
        · exact Or.inl (by omega)
        · by_cases hle : e.seq ≤ reattached.last_acked_seq
          · exact Or.inl (by omega)
          · refine Or.inr ⟨e, ?_, hseq, hterm⟩
            simp only [plan, clientPlanWelcomeReplay, replayBufferAck, List.mem_filter, decide_eq_true_eq]
            exact ⟨hem, by omega⟩
    }
  | @deliverReplayFrame s e rest hreach hconn hq ih =>
    dsimp only [duplexStepDeliverReplayFrame]
    have hrepMode : s.server.sync_mode = .ReplaySyncReplaying :=
      ih.pending_nonempty_replaying hconn (by simp [hq])
    have heGt : s.server.last_acked_seq < e.seq :=
      ih.pending_gt_acked hconn e (by rw [hq]; exact List.Mem.head _)
    have heLe : e.seq ≤ s.client_next_seq :=
      ih.pending_le_next e (by rw [hq]; exact List.Mem.head _)
    have hnotle : ¬ (e.seq ≤ s.server.last_acked_seq) := by omega
    have hstep : serverRecvStreamFrame { stream := s.server, seq := e.seq, terminal := e.terminal } =
        { action := .DeliverAndAck, next_stream := { s.server with last_acked_seq := e.seq }, ack_seq := some e.seq } := by
      unfold serverRecvStreamFrame
      simp [hnotle, hrepMode]
    have hneq4005 : (ServerFrameAction.DeliverAndAck == ServerFrameAction.CloseSequenceViolation) = false := rfl
    have hpw := ih.pending_sorted
    rw [hq, List.pairwise_cons] at hpw
    refine {
      cap_eq := ih.cap_eq
      no_false_4005 := by simp [hstep, hneq4005, ih.no_false_4005]
      nonneg_next := ih.nonneg_next
      nonneg_acked := by simp [hstep]; have := ih.nonneg_acked; omega
      acked_le_next := by simp [hstep, heLe]
      live_eq := fun _ hlive => by simp [hstep, hrepMode] at hlive
      disc_no_target := fun hc => by simp [hconn] at hc
      replay_mode_iff := fun _ => by
        have h1 := ih.replay_mode_iff hconn
        simp [hstep, hrepMode] at h1 ⊢
        exact h1
      replay_target_eq := ih.replay_target_eq
      pending_sorted := hpw.2
      pending_gt_acked := fun _ e' he' => by simp [hstep]; exact hpw.1 e' he'
      pending_le_next := fun e' he' => ih.pending_le_next e' (by rw [hq]; exact List.Mem.tail _ he')
      pending_nonempty_replaying := fun _ _ => by simp [hstep, hrepMode]
      entries_cap := ih.entries_cap
      entries_sorted := ih.entries_sorted
      entries_bounded := ih.entries_bounded
      terminal_unique := ih.terminal_unique
      terminal_preserved := fun ht => by
        rcases ih.terminal_preserved ht with heq | hbuf
        · exact Or.inl (by simp [hstep]; omega)
        · exact Or.inr hbuf
    }
  | @deliverDuplicate s dupSeq hreach hconn hle hreattachOk ih =>
    dsimp only [duplexStepDeliverDuplicate]
    have hnotBad : ¬ ((s.server.sync_mode == .ReplaySyncReplaying) && decide (dupSeq > s.server.reattach_acked_seq)) = true := by
      cases hm : s.server.sync_mode with
      | Legacy =>
        have hne : (StreamSyncMode.Legacy == StreamSyncMode.ReplaySyncReplaying) = false := rfl
        simp [hne]
      | ReplaySyncLive =>
        have hne : (StreamSyncMode.ReplaySyncLive == StreamSyncMode.ReplaySyncReplaying) = false := rfl
        simp [hne]
      | ReplaySyncReplaying =>
        have hok := hreattachOk hm
        simp [show ¬ (dupSeq > s.server.reattach_acked_seq) by omega]
    have hstep : serverRecvStreamFrame { stream := s.server, seq := dupSeq, terminal := false } =
        { action := .DuplicateAck, next_stream := s.server, ack_seq := some s.server.last_acked_seq } := by
      unfold serverRecvStreamFrame
      simp only [hle, ↓reduceIte, Bool.false_eq_true]
      split
      · rename_i hbad
        exact absurd hbad hnotBad
      · rfl
    have hneq4005 : (ServerFrameAction.DuplicateAck == ServerFrameAction.CloseSequenceViolation) = false := rfl
    refine {
      cap_eq := ih.cap_eq
      no_false_4005 := by simp [hstep, hneq4005, ih.no_false_4005]
      nonneg_next := ih.nonneg_next
      nonneg_acked := by simp [hstep, ih.nonneg_acked]
      acked_le_next := by simp [hstep, ih.acked_le_next]
      live_eq := fun hc hlive => by simp [hstep] at hlive ⊢; exact ih.live_eq hc hlive
      disc_no_target := ih.disc_no_target
      replay_mode_iff := fun hc => by simp [hstep]; exact ih.replay_mode_iff hc
      replay_target_eq := ih.replay_target_eq
      pending_sorted := ih.pending_sorted
      pending_gt_acked := fun hc => by simp [hstep]; exact ih.pending_gt_acked hc
      pending_le_next := ih.pending_le_next
      pending_nonempty_replaying := fun hc hne => by simp [hstep]; exact ih.pending_nonempty_replaying hc hne
      entries_cap := ih.entries_cap
      entries_sorted := ih.entries_sorted
      entries_bounded := ih.entries_bounded
      terminal_unique := ih.terminal_unique
      terminal_preserved := fun ht => by simp [hstep]; exact ih.terminal_preserved ht
    }
  | @deliverReplaySync s targetSeq hreach hconn hempty htarget ih =>
    dsimp only [duplexStepDeliverReplaySync]
    have htEq : targetSeq = s.client_next_seq := ih.replay_target_eq targetSeq htarget
    have hrepMode : s.server.sync_mode = .ReplaySyncReplaying :=
      (ih.replay_mode_iff hconn).mp (by simp [htarget])
    have hsyncRes := serverRecvReplaySync_guards { stream := s.server, synced_seq := targetSeq }
    have hsyncOk : (serverRecvReplaySync { stream := s.server, synced_seq := targetSeq }).action = .EnterLive :=
      hsyncRes.1.mpr ⟨hrepMode, by rw [htEq]; exact ih.acked_le_next⟩
    rcases hsyncRes.2 hsyncOk with ⟨hsyncLive, hsyncLast, _, _⟩
    have hsyncNeq : (ReplaySyncAction.EnterLive == ReplaySyncAction.CloseSequenceViolation) = false := rfl
    refine {
      cap_eq := ih.cap_eq
      no_false_4005 := by simp [ih.no_false_4005, hsyncOk, hsyncNeq]
      nonneg_next := ih.nonneg_next
      nonneg_acked := by dsimp only; rw [hsyncLast, htEq]; exact ih.nonneg_next
      acked_le_next := by dsimp only; rw [hsyncLast, htEq]; exact Int.le_refl _
      live_eq := fun _ _ => by dsimp only; rw [hsyncLast, htEq]
      disc_no_target := fun _ => rfl
      replay_mode_iff := fun _ => by simp [hsyncLive]
      replay_target_eq := fun _ ht => by cases ht
      pending_sorted := by rw [hempty]; exact .nil
      pending_gt_acked := fun _ _ hm => by rw [hempty] at hm; cases hm
      pending_le_next := fun _ hm => by rw [hempty] at hm; cases hm
      pending_nonempty_replaying := fun _ hne => absurd hempty hne
      entries_cap := ih.entries_cap
      entries_sorted := ih.entries_sorted
      entries_bounded := ih.entries_bounded
      terminal_unique := ih.terminal_unique
      terminal_preserved := fun _ => Or.inl (by dsimp only; rw [hsyncLast, htEq])
    }
  | @recvAck s ackSeq hreach hackBound ih =>
    dsimp only [duplexStepRecvAck]
    have hsub : (clientRecvStreamAck {
        entries := s.client_entries, acked_seq := ackSeq, finished := s.client_finished
      }).remaining_entries.Sublist s.client_entries := by
      simp only [clientRecvStreamAck, replayBufferAck]
      exact List.filter_sublist
    refine {
      cap_eq := ih.cap_eq
      no_false_4005 := ih.no_false_4005
      nonneg_next := ih.nonneg_next
      nonneg_acked := ih.nonneg_acked
      acked_le_next := ih.acked_le_next
      live_eq := ih.live_eq
      disc_no_target := ih.disc_no_target
      replay_mode_iff := ih.replay_mode_iff
      replay_target_eq := ih.replay_target_eq
      pending_sorted := ih.pending_sorted
      pending_gt_acked := ih.pending_gt_acked
      pending_le_next := ih.pending_le_next
      pending_nonempty_replaying := ih.pending_nonempty_replaying
      entries_cap := by dsimp only; have := hsub.length_le; have := ih.entries_cap; omega
      entries_sorted := ih.entries_sorted.sublist hsub
      entries_bounded := fun e he => ih.entries_bounded e (hsub.subset he)
      terminal_unique := fun hf e he => ih.terminal_unique hf e (hsub.subset he)
      terminal_preserved := fun ht => by
        dsimp only
        rcases ih.terminal_preserved ht with heq | ⟨e, hem, hseq, hterm⟩
        · exact Or.inl heq
        · by_cases hle : e.seq ≤ ackSeq
          · exact Or.inl (by have := ih.acked_le_next; omega)
          · refine Or.inr ⟨e, ?_, hseq, hterm⟩
            simp only [clientRecvStreamAck, replayBufferAck, List.mem_filter, decide_eq_true_eq]
            exact ⟨hem, by omega⟩
    }

/-- Theorem D7b (Legacy Mode Tail-Eviction Soundness):
    When a v1 (`supports_replay_sync = false`) peer reconnects with tail eviction
    (`last_acked ≤ maxBuf < reported_last_seq`) and replays through `maxBuf`,
    the server's `tail_eviction_boundary` accepts the subsequent live frame
    `reported_last_seq + 1` with `DeliverAndAck` (zero false `4005`). -/
theorem legacyReattach_tailEviction_sound (st : ServerStreamState)
    (maxBuf lastSeq : Int)
    (hnonneg : 0 ≤ st.last_acked_seq)
    (hmaxGe : st.last_acked_seq ≤ maxBuf)
    (htail : maxBuf < lastSeq)
    (hbound : lastSeq + 1 < maxInt53) :
    let reattached := serverReconcileStreamReattach {
      stream := st
      reported_last_seq := lastSeq
      reported_min_buffered_seq := none
      reported_max_buffered_seq := some maxBuf
      reported_buffered_count := some 1
      supports_replay_sync := false
    }
    let afterReplay : ServerStreamState := { reattached with last_acked_seq := maxBuf }
    let nextOut := serverRecvStreamFrame {
      stream := afterReplay
      seq := lastSeq + 1
      terminal := false
    }
    reattached.sync_mode = .Legacy ∧
    reattached.tail_eviction_boundary = some maxBuf ∧
    nextOut.action = .DeliverAndAck ∧
    nextOut.next_stream.last_acked_seq = lastSeq + 1 := by
  have hsatNext : satAdd lastSeq 1 = lastSeq + 1 := by
    unfold satAdd clampInt53 maxInt53 minInt53
    unfold maxInt53 at hbound
    split
    · omega
    · split <;> omega
  have hzero : (1 == zeroInt) = false := rfl
  have hgeMax : ¬ (st.last_acked_seq ≥ lastSeq) := by omega
  have hgeBuf : ¬ (st.last_acked_seq ≥ maxBuf) ∨ st.last_acked_seq = maxBuf := by omega
  have hmaxEq : (if st.last_acked_seq ≥ maxBuf then st.last_acked_seq else maxBuf) = maxBuf := by
    split <;> omega
  have hnotle : ¬ (lastSeq + 1 ≤ maxBuf) := by omega
  have hnotleMax : ¬ (lastSeq + 1 ≤ lastSeq) := by omega
  unfold serverReconcileStreamReattach serverRecvStreamFrame
  dsimp only [oneInt]
  simp only [Bool.false_eq_true, ↓reduceIte, hzero, Bool.false_and, htail, hgeMax, hmaxEq, hnotle, hnotleMax, hsatNext,
    beq_self_eq_true, Bool.and_true]
  by_cases heq1 : (lastSeq + 1 == satAdd maxBuf 1)
  · simp [heq1]
  · simp [heq1]

/-- Theorem D8 (Watchdog Event-Loop Stall Immunity):
    Whenever local event-loop timer drift exceeds 3/4 of `ping_interval_ms`,
    `evaluateWatchdogTick` returns `StallDeferred` and NEVER increments `missed_ticks`
    or closes the socket with `4006`. -/
theorem evaluateWatchdogTick_stall_defers_eviction (inp : WatchdogTickInput)
    (hstall : satMul (satSub (satSub inp.now_ms inp.last_tick_ms) inp.ping_interval_ms) 4 >
      satMul inp.ping_interval_ms 3) :
    let out := evaluateWatchdogTick inp
    out.action = .StallDeferred ∧ out.next_missed_ticks = inp.missed_ticks := by
  unfold evaluateWatchdogTick
  dsimp only [threeInt, fourInt]
  simp [hstall]

/-- Theorem D8b (Watchdog Eviction Guard):
    When `max_missed_ticks ≤ 0` (eviction disabled), `evaluateWatchdogTick` NEVER
    returns `CloseHeartbeatTimeout` in either `ServerPing` or `ClientSilence` mode. -/
theorem evaluateWatchdogTick_disabled_never_evicts (inp : WatchdogTickInput)
    (hdis : inp.max_missed_ticks ≤ 0) :
    (evaluateWatchdogTick inp).action ≠ .CloseHeartbeatTimeout := by
  unfold evaluateWatchdogTick
  dsimp only [zeroInt, threeInt, fourInt]
  by_cases hstall : satMul (satSub (satSub inp.now_ms inp.last_tick_ms) inp.ping_interval_ms) 4 >
    satMul inp.ping_interval_ms 3
  · simp [hstall]
  · cases inp.mode <;> simp [hstall, show ¬ (inp.max_missed_ticks > 0) by omega]

/-! ## 5. Axiom Hygiene Audit (`Lean.collectAxioms`) -/

run_meta do
  let allowed : List Lean.Name := [``propext, ``Classical.choice, ``Quot.sound]
  let targets : Array Lean.Name := #[
    ``DuplexKernelIR.duplexModule_valid,
    ``eval_negotiate_version,
    ``eval_evaluate_inbound_version_gate,
    ``eval_evaluate_outbound_version_gate,
    ``eval_replay_evict_one,
    ``eval_replay_buffer_push,
    ``eval_replay_buffer_ack,
    ``eval_server_reconcile_stream_reattach,
    ``eval_server_recv_stream_frame,
    ``eval_server_recv_replay_sync,
    ``eval_client_plan_welcome_replay,
    ``eval_client_recv_stream_ack,
    ``eval_evaluate_watchdog_tick,
    ``negotiateVersion_sound,
    ``inbound_gate_sound_and_complete,
    ``outbound_gate_allow_complete,
    ``outbound_gate_strip_sound,
    ``replayBufferPush_capacity,
    ``replayBufferPush_preserves_strict_seq,
    ``replayEvictOne_preserves_terminals_while_nonterminal,
    ``replayBufferPush_preserves_newest_terminal,
    ``serverRecvStreamFrame_monotone_and_live_strict,
    ``serverRecvReplaySync_guards,
    ``duplexTrace_sound,
    ``legacyReattach_tailEviction_sound,
    ``evaluateWatchdogTick_stall_defers_eviction,
    ``evaluateWatchdogTick_disabled_never_evicts
  ]
  for name in targets do
    let axioms ← Lean.collectAxioms name
    for ax in axioms do
      unless allowed.contains ax do
        throwError "unexpected axiom in {name}: {ax}"
  Lean.logInfo m!"DuplexKernelProofs axiom audit passed ({targets.size} theorems verified with standard Lean axioms only)"

end TypedEndpoints.Kernels.DuplexKernelProofs
