import TypedEndpoints.KernelIR.Syntax
import TypedEndpoints.KernelIR.Check

/-! # Kernels.DuplexKernelIR — Verified `KernelIR` Module for Duplex WebSocket Channels

Concrete first-order `KernelIR.KModule` encoding the 11 pure exported functions
(plus 1 internal eviction helper) of `DuplexKernelSpec`. Statically verified at
compile time by `duplexModule_valid` (`checkModule duplexModule = .ok () := by decide`)
and emitted directly to TypeScript, Rust, and Python.
-/

namespace TypedEndpoints.Kernels.DuplexKernelIR

open TypedEndpoints.KernelIR

@[simp] abbrev f (target : KExpr) (name : String) : KExpr := .field target name
@[simp] abbrev v (name : String) : KExpr := .var name
@[simp] abbrev c (name : String) : KExpr := .constRef name

def duplexConsts : List KConstDecl := [
  { name := "ZERO", doc := "Zero integer constant.", ty := .int, val := .litInt 0 },
  { name := "ONE", doc := "Unit integer step constant.", ty := .int, val := .litInt 1 },
  { name := "STALL_NUMERATOR", doc := "Numerator (3) of the 3/4 watchdog event-loop stall threshold.", ty := .int, val := .litInt 3 },
  { name := "STALL_DENOMINATOR", doc := "Denominator (4) of the 3/4 watchdog event-loop stall threshold.", ty := .int, val := .litInt 4 }
]

def duplexEnums : List KEnumDecl := [
  {
    name := "OlderPeerPolicy"
    doc := "Rolling-upgrade downgrade policy when a field is newer than the negotiated version."
    variants := ["Reject", "Omit", "OmitIfDefault"]
  },
  {
    name := "InboundGateKind"
    doc := "Outcome tag returned by inbound frame version gating."
    variants := ["Allow", "RejectFrameVersion", "RejectFieldVersion"]
  },
  {
    name := "OutboundFieldPresence"
    doc := "Whether an outbound field was supplied by the caller or materialized by validation."
    variants := ["Absent", "MaterializedDefault", "CallerProvided"]
  },
  {
    name := "WireFieldStatus"
    doc := "Whether a field is optional or required on the wire schema."
    variants := ["NotInSchema", "WireOptional", "WireRequired"]
  },
  {
    name := "DefaultMatchStatus"
    doc := "Whether an outbound field value equals its declared schema or rule default."
    variants := ["NoDefault", "MatchesDefault", "DiffersFromDefault"]
  },
  {
    name := "OutboundGateKind"
    doc := "Outcome tag returned by outbound rolling-upgrade version gating."
    variants := ["Allow", "RejectFrameVersion", "RejectFieldVersion"]
  },
  {
    name := "StreamSyncMode"
    doc := "Sequence enforcement phase for a server-tracked resumable stream."
    variants := ["Legacy", "ReplaySyncReplaying", "ReplaySyncLive"]
  },
  {
    name := "ServerFrameAction"
    doc := "Server action for an inbound sequenced stream event or completion frame."
    variants := ["DeliverAndAck", "DuplicateAck", "CloseSequenceViolation"]
  },
  {
    name := "ReplaySyncAction"
    doc := "Server action for an inbound replay synchronization barrier."
    variants := ["EnterLive", "CloseSequenceViolation"]
  },
  {
    name := "WatchdogMode"
    doc := "Whether the heartbeat watchdog runs in server ping or client silence mode."
    variants := ["ServerPing", "ClientSilence"]
  },
  {
    name := "WatchdogAction"
    doc := "Action chosen by one tick of the stall-aware heartbeat watchdog."
    variants := ["StallDeferred", "SendPing", "KeepWaiting", "CloseHeartbeatTimeout"]
  }
]

def duplexStructs : List KStructDecl := [
  {
    name := "NegotiateVersionInput"
    doc := "Input for negotiating the highest common duplex protocol version."
    fields := [
      { name := "local_min", doc := "Lowest protocol version supported locally.", ty := .int },
      { name := "local_max", doc := "Highest protocol version supported locally.", ty := .int },
      { name := "peer_min", doc := "Optional lowest protocol version supported by peer.", ty := .option .int },
      { name := "peer_max", doc := "Highest protocol version advertised by peer.", ty := .int }
    ]
  },
  {
    name := "InboundFieldCheck"
    doc := "Version rule and presence status for one inbound frame field."
    fields := [
      { name := "name", doc := "Field identifier.", ty := .string },
      { name := "since_version", doc := "Minimum protocol version required for this field.", ty := .int },
      { name := "present", doc := "Whether the field was present on the inbound payload.", ty := .bool }
    ]
  },
  {
    name := "InboundVersionGateInput"
    doc := "Input for checking inbound frame and field version constraints."
    fields := [
      { name := "negotiated_version", doc := "Negotiated session protocol version, if established.", ty := .option .int },
      { name := "frame_since_version", doc := "Optional minimum version required for the frame itself.", ty := .option .int },
      { name := "fields", doc := "Per-field version checks for this frame.", ty := .list (.struct "InboundFieldCheck") }
    ]
  },
  {
    name := "InboundVersionGateOutput"
    doc := "Outcome of inbound version gating."
    fields := [
      { name := "decision", doc := "Allow or reject decision tag.", ty := .enum "InboundGateKind" },
      { name := "rejected_field", doc := "First offending field name on field-version rejection.", ty := .option .string },
      { name := "required_version", doc := "Minimum version required by the rejected frame or field.", ty := .option .int }
    ]
  },
  {
    name := "OutboundFieldCheck"
    doc := "Rolling-upgrade metadata and value status for one outbound frame field."
    fields := [
      { name := "name", doc := "Field identifier.", ty := .string },
      { name := "since_version", doc := "Minimum protocol version required for this field.", ty := .int },
      { name := "on_older_peer", doc := "Policy applied when the peer negotiated an older version.", ty := .enum "OlderPeerPolicy" },
      { name := "presence", doc := "Whether the field is absent, materialized, or caller-provided.", ty := .enum "OutboundFieldPresence" },
      { name := "wire_status", doc := "Whether the field is optional or required on the wire.", ty := .enum "WireFieldStatus" },
      { name := "default_match", doc := "Whether the outbound value equals the declared default.", ty := .enum "DefaultMatchStatus" }
    ]
  },
  {
    name := "OutboundVersionGateInput"
    doc := "Input for evaluating outbound frame and field rolling-upgrade gates."
    fields := [
      { name := "negotiated_version", doc := "Negotiated session protocol version, if established.", ty := .option .int },
      { name := "frame_since_version", doc := "Optional minimum version required for the frame itself.", ty := .option .int },
      { name := "fields", doc := "Per-field rolling-upgrade metadata for this frame.", ty := .list (.struct "OutboundFieldCheck") }
    ]
  },
  {
    name := "OutboundVersionGateOutput"
    doc := "Outcome of outbound rolling-upgrade gating and field stripping."
    fields := [
      { name := "decision", doc := "Allow or reject decision tag.", ty := .enum "OutboundGateKind" },
      { name := "rejected_field", doc := "First offending field name on field-version rejection.", ty := .option .string },
      { name := "required_version", doc := "Minimum version required by the rejected frame or field.", ty := .option .int },
      { name := "strip_fields", doc := "Field names to strip from the outbound wire payload.", ty := .list .string }
    ]
  },
  {
    name := "OutboundFieldEvalInput"
    doc := "Internal input for evaluating one outbound field against a negotiated version."
    isPublic := false
    fields := [
      { name := "acc", doc := "Accumulated outbound version gate outcome.", ty := .struct "OutboundVersionGateOutput" },
      { name := "negotiated_version", doc := "Negotiated session protocol version.", ty := .int },
      { name := "field", doc := "Field rule and status to evaluate.", ty := .struct "OutboundFieldCheck" }
    ]
  },
  {
    name := "ReplayEntry"
    doc := "Metadata entry stored in a priority-evicting bounded replay buffer."
    fields := [
      { name := "seq", doc := "Strictly monotonic frame sequence number.", ty := .int },
      { name := "priority_rank", doc := "Lower integer rank evicts earlier; null denotes unranked non-terminal.", ty := .option .int },
      { name := "terminal", doc := "Whether this frame terminates the stream and is protected from eviction.", ty := .bool }
    ]
  },
  {
    name := "ReplayEvictInput"
    doc := "Internal input for evicting one victim entry from a replay buffer."
    isPublic := false
    fields := [
      { name := "entries", doc := "Current replay buffer metadata entries in ascending sequence order.", ty := .list (.struct "ReplayEntry") }
    ]
  },
  {
    name := "ReplayPushInput"
    doc := "Input for pushing one frame metadata entry into a bounded replay buffer."
    fields := [
      { name := "entries", doc := "Existing buffered metadata entries in ascending sequence order.", ty := .list (.struct "ReplayEntry") },
      { name := "max_frames", doc := "Maximum retained frame capacity (clamped to at least 1).", ty := .int },
      { name := "seq", doc := "Sequence number of the newly pushed frame.", ty := .int },
      { name := "priority_rank", doc := "Optional eviction priority rank of the newly pushed frame.", ty := .option .int },
      { name := "terminal", doc := "Whether the newly pushed frame is terminal.", ty := .bool }
    ]
  },
  {
    name := "ReplayAckInput"
    doc := "Input for pruning acknowledged entries from a replay buffer."
    fields := [
      { name := "entries", doc := "Buffered metadata entries.", ty := .list (.struct "ReplayEntry") },
      { name := "acked_seq", doc := "Highest sequence number acknowledged by the server.", ty := .int }
    ]
  },
  {
    name := "ServerStreamState"
    doc := "Pure sequence and replay-barrier state for one server-tracked resumable stream."
    fields := [
      { name := "last_acked_seq", doc := "Highest sequence number accepted and acknowledged by the server.", ty := .int },
      { name := "reattach_max_seq", doc := "Highest sequence number advertised by peer during reattachment.", ty := .int },
      { name := "reattach_acked_seq", doc := "Acknowledged watermark established when entering replay mode.", ty := .int },
      { name := "sync_mode", doc := "Active sequence enforcement mode (legacy, replaying, or live).", ty := .enum "StreamSyncMode" },
      { name := "tail_eviction_boundary", doc := "Optional legacy boundary guarding tail-eviction jumps.", ty := .option .int },
      { name := "reattached", doc := "Whether this stream has been reattached across a reconnect.", ty := .bool }
    ]
  },
  {
    name := "ServerReattachInput"
    doc := "Input for reconciling a tracked server stream upon peer hello."
    fields := [
      { name := "stream", doc := "Existing server stream state prior to reconnect.", ty := .struct "ServerStreamState" },
      { name := "reported_last_seq", doc := "Highest sequence number emitted by the reconnecting peer.", ty := .int },
      { name := "reported_min_buffered_seq", doc := "Lowest sequence retained in peer replay buffer, if any.", ty := .option .int },
      { name := "reported_max_buffered_seq", doc := "Highest sequence retained in peer replay buffer, if any.", ty := .option .int },
      { name := "reported_buffered_count", doc := "Number of frames currently buffered by peer, if reported.", ty := .option .int },
      { name := "supports_replay_sync", doc := "Whether the negotiated protocol version supports `replay_sync` barriers.", ty := .bool }
    ]
  },
  {
    name := "ServerRecvFrameInput"
    doc := "Input for validating and advancing server state on an inbound stream frame."
    fields := [
      { name := "stream", doc := "Current server stream state.", ty := .struct "ServerStreamState" },
      { name := "seq", doc := "Sequence number carried by the inbound frame.", ty := .int },
      { name := "terminal", doc := "Whether the inbound frame is a terminal stream completion frame.", ty := .bool }
    ]
  },
  {
    name := "ServerRecvFrameOutput"
    doc := "Server decision and updated stream state for an inbound stream frame."
    fields := [
      { name := "action", doc := "Deliver, duplicate-ack, or close with sequence violation 4005.", ty := .enum "ServerFrameAction" },
      { name := "next_stream", doc := "Updated server stream state.", ty := .struct "ServerStreamState" },
      { name := "ack_seq", doc := "Sequence number to acknowledge to the peer, if any.", ty := .option .int }
    ]
  },
  {
    name := "ServerRecvReplaySyncInput"
    doc := "Input for processing an inbound client `replay_sync` barrier."
    fields := [
      { name := "stream", doc := "Current server stream state.", ty := .struct "ServerStreamState" },
      { name := "synced_seq", doc := "Client sequence watermark asserted by the `replay_sync` barrier.", ty := .int }
    ]
  },
  {
    name := "ServerRecvReplaySyncOutput"
    doc := "Server decision and updated stream state after processing `replay_sync`."
    fields := [
      { name := "action", doc := "Transition to strict live mode or close with 4005.", ty := .enum "ReplaySyncAction" },
      { name := "next_stream", doc := "Updated server stream state.", ty := .struct "ServerStreamState" }
    ]
  },
  {
    name := "ClientWelcomeReplayInput"
    doc := "Input for planning client stream replay upon receiving server welcome."
    fields := [
      { name := "entries", doc := "Buffered client stream metadata entries.", ty := .list (.struct "ReplayEntry") },
      { name := "acked_seq", doc := "Server-reported acknowledged sequence watermark for this stream.", ty := .int },
      { name := "next_seq", doc := "Highest sequence number emitted locally by the client.", ty := .int },
      { name := "finished", doc := "Whether the client has already emitted the stream terminal frame.", ty := .bool },
      { name := "supports_replay_sync", doc := "Whether the negotiated version supports emitting `replay_sync`.", ty := .bool }
    ]
  },
  {
    name := "ClientWelcomeReplayOutput"
    doc := "Client replay plan produced synchronously before opening the live send barrier."
    fields := [
      { name := "remaining_entries", doc := "Unacknowledged entries to replay in sequence order and retain.", ty := .list (.struct "ReplayEntry") },
      { name := "emit_replay_sync", doc := "Whether the client must emit a `replay_sync` barrier after draining.", ty := .bool },
      { name := "replay_sync_seq", doc := "Sequence watermark to carry in `replay_sync` when emitted.", ty := .option .int },
      { name := "fully_acked", doc := "Whether a finished stream now has zero unacknowledged frames.", ty := .bool }
    ]
  },
  {
    name := "ClientRecvAckInput"
    doc := "Input for applying a server stream acknowledgment on the client."
    fields := [
      { name := "entries", doc := "Buffered client stream metadata entries.", ty := .list (.struct "ReplayEntry") },
      { name := "acked_seq", doc := "Acknowledged sequence watermark from server.", ty := .int },
      { name := "finished", doc := "Whether the client has already emitted the stream terminal frame.", ty := .bool }
    ]
  },
  {
    name := "ClientRecvAckOutput"
    doc := "Updated client replay buffer metadata and completion status after ack."
    fields := [
      { name := "remaining_entries", doc := "Unacknowledged entries remaining in the replay buffer.", ty := .list (.struct "ReplayEntry") },
      { name := "fully_acked", doc := "Whether a finished stream now has zero unacknowledged frames.", ty := .bool }
    ]
  },
  {
    name := "WatchdogTickInput"
    doc := "Input for one tick of the stall-aware duplex heartbeat watchdog."
    fields := [
      { name := "mode", doc := "Server ping mode or client silence mode.", ty := .enum "WatchdogMode" },
      { name := "now_ms", doc := "Current monotonic wall-clock timestamp in milliseconds.", ty := .int },
      { name := "last_tick_ms", doc := "Timestamp of the previous watchdog tick in milliseconds.", ty := .int },
      { name := "last_activity_ms", doc := "Timestamp of the last observed peer activity in milliseconds.", ty := .int },
      { name := "last_ping_sent_ms", doc := "Timestamp of the last ping sent by server, or 0 if none.", ty := .int },
      { name := "ping_interval_ms", doc := "Configured watchdog interval in milliseconds.", ty := .int },
      { name := "missed_ticks", doc := "Consecutive missed heartbeat ticks accumulated so far.", ty := .int },
      { name := "max_missed_ticks", doc := "Threshold of missed ticks before closing with 4006 (0 disables eviction).", ty := .int }
    ]
  },
  {
    name := "WatchdogTickOutput"
    doc := "Watchdog action and updated counters for one heartbeat tick."
    fields := [
      { name := "action", doc := "Action to take on the socket after this watchdog tick.", ty := .enum "WatchdogAction" },
      { name := "next_missed_ticks", doc := "Updated missed heartbeat counter.", ty := .int },
      { name := "next_last_tick_ms", doc := "Updated watchdog tick timestamp.", ty := .int },
      { name := "tick_drift_ms", doc := "Measured event-loop timer drift in milliseconds.", ty := .int }
    ]
  }
]

/-! ### Verified Function Bodies (Topological Order) -/

def fnNegotiateVersion : KFnDecl := {
  name := "negotiate_version"
  doc := "Negotiate the highest mutually supported protocol version or null on disjoint windows."
  paramStruct := "NegotiateVersionInput"
  retTy := .option .int
  body :=
    .letIn "p_min"
      (.matchOption (f (v "inp") "peer_min") (f (v "inp") "peer_max") "pm" (v "pm"))
      (.ifThenElse
        (.bin .or
          (.bin .or
            (.bin .lt (f (v "inp") "local_min") (c "ONE"))
            (.bin .gt (f (v "inp") "local_min") (f (v "inp") "local_max")))
          (.bin .or
            (.bin .lt (v "p_min") (c "ONE"))
            (.bin .gt (v "p_min") (f (v "inp") "peer_max"))))
        (.none .int)
        (.letIn "negotiated"
          (.bin .min (f (v "inp") "peer_max") (f (v "inp") "local_max"))
          (.ifThenElse
            (.bin .or
              (.bin .or
                (.bin .lt (v "negotiated") (f (v "inp") "local_min"))
                (.bin .gt (v "negotiated") (f (v "inp") "local_max")))
              (.bin .lt (v "negotiated") (v "p_min")))
            (.none .int)
            (.some (v "negotiated")))))
}

def fnEvaluateInboundVersionGate : KFnDecl := {
  name := "evaluate_inbound_version_gate"
  doc := "Check inbound frame and field sinceVersion requirements against negotiated version."
  paramStruct := "InboundVersionGateInput"
  retTy := .struct "InboundVersionGateOutput"
  body :=
    .matchOption (f (v "inp") "negotiated_version")
      (.structLit "InboundVersionGateOutput" [
        ("decision", .enumLit "InboundGateKind" "Allow"),
        ("rejected_field", .none .string),
        ("required_version", .none .int)
      ])
      "neg"
      (.letIn "frame_too_new"
        (.matchOption (f (v "inp") "frame_since_version") (.litBool false) "fv"
          (.bin .lt (v "neg") (v "fv")))
        (.ifThenElse (v "frame_too_new")
          (.structLit "InboundVersionGateOutput" [
            ("decision", .enumLit "InboundGateKind" "RejectFrameVersion"),
            ("rejected_field", .none .string),
            ("required_version", f (v "inp") "frame_since_version")
          ])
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
            ]))))
}

def fnEvaluateOutboundField : KFnDecl := {
  name := "evaluate_outbound_field"
  doc := "Evaluate one outbound field downgrade rule and update the accumulated gate output."
  isPublic := false
  paramStruct := "OutboundFieldEvalInput"
  retTy := .struct "OutboundVersionGateOutput"
  body :=
    .letIn "acc" (f (v "inp") "acc")
      (.letIn "fld" (f (v "inp") "field")
        (.ifThenElse
          (.bin .or
            (.bin .ne (f (v "acc") "decision") (.enumLit "OutboundGateKind" "Allow"))
            (.bin .or
              (.bin .ge (f (v "inp") "negotiated_version") (f (v "fld") "since_version"))
              (.bin .eq (f (v "fld") "presence") (.enumLit "OutboundFieldPresence" "Absent"))))
          (v "acc")
          (.letIn "should_strip"
            (.bin .or
              (.bin .eq (f (v "fld") "presence") (.enumLit "OutboundFieldPresence" "MaterializedDefault"))
              (.bin .or
                (.bin .and
                  (.bin .eq (f (v "fld") "on_older_peer") (.enumLit "OlderPeerPolicy" "Omit"))
                  (.bin .ne (f (v "fld") "wire_status") (.enumLit "WireFieldStatus" "WireRequired")))
                (.bin .and
                  (.bin .eq (f (v "fld") "on_older_peer") (.enumLit "OlderPeerPolicy" "OmitIfDefault"))
                  (.bin .eq (f (v "fld") "default_match") (.enumLit "DefaultMatchStatus" "MatchesDefault")))))
            (.ifThenElse (v "should_strip")
              (.structUpdate "OutboundVersionGateOutput" (v "acc") [
                ("strip_fields", .listPush (f (v "acc") "strip_fields") (f (v "fld") "name"))
              ])
              (.structLit "OutboundVersionGateOutput" [
                ("decision", .enumLit "OutboundGateKind" "RejectFieldVersion"),
                ("rejected_field", .some (f (v "fld") "name")),
                ("required_version", .some (f (v "fld") "since_version")),
                ("strip_fields", .listEmpty .string)
              ])))))
}

def fnEvaluateOutboundVersionGate : KFnDecl := {
  name := "evaluate_outbound_version_gate"
  doc := "Evaluate outbound rolling-upgrade rules and determine fields to strip for older peers."
  paramStruct := "OutboundVersionGateInput"
  retTy := .struct "OutboundVersionGateOutput"
  body :=
    .letIn "allow_empty"
      (.structLit "OutboundVersionGateOutput" [
        ("decision", .enumLit "OutboundGateKind" "Allow"),
        ("rejected_field", .none .string),
        ("required_version", .none .int),
        ("strip_fields", .listEmpty .string)
      ])
      (.matchOption (f (v "inp") "negotiated_version")
        (v "allow_empty")
        "neg"
        (.letIn "frame_too_new"
          (.matchOption (f (v "inp") "frame_since_version") (.litBool false) "fv"
            (.bin .lt (v "neg") (v "fv")))
          (.ifThenElse (v "frame_too_new")
            (.structLit "OutboundVersionGateOutput" [
              ("decision", .enumLit "OutboundGateKind" "RejectFrameVersion"),
              ("rejected_field", .none .string),
              ("required_version", f (v "inp") "frame_since_version"),
              ("strip_fields", .listEmpty .string)
            ])
            (.listFold (f (v "inp") "fields") (v "allow_empty") "acc" "fld"
              (.call "evaluate_outbound_field"
                (.structLit "OutboundFieldEvalInput" [
                  ("acc", v "acc"),
                  ("negotiated_version", v "neg"),
                  ("field", v "fld")
                ]))))))
}

def fnReplayBestPriorityRank : KFnDecl := {
  name := "replay_best_priority_rank"
  doc := "Find the lowest non-terminal priority rank among buffered replay entries."
  isPublic := false
  paramStruct := "ReplayEvictInput"
  retTy := .option .int
  body :=
    .listFold (f (v "inp") "entries") (.none .int) "acc" "entry"
      (.ifThenElse (f (v "entry") "terminal")
        (v "acc")
        (.matchOption (f (v "entry") "priority_rank")
          (v "acc")
          "rank_val"
          (.matchOption (v "acc")
            (.some (v "rank_val"))
            "cur_best"
            (.some (.bin .min (v "cur_best") (v "rank_val"))))))
}

def fnReplayEvictUnranked : KFnDecl := {
  name := "replay_evict_unranked"
  doc := "Evict the oldest non-terminal entry, or oldest terminal when more than one remains."
  isPublic := false
  paramStruct := "ReplayEvictInput"
  retTy := .list (.struct "ReplayEntry")
  body :=
    .ifThenElse
      (.listAny (f (v "inp") "entries") "any_entry" (.unary .not (f (v "any_entry") "terminal")))
      (.listRemoveFirstWhere (f (v "inp") "entries") "nt_cand" (.unary .not (f (v "nt_cand") "terminal")))
      (.ifThenElse
        (.bin .gt (.listLen (f (v "inp") "entries")) (c "ONE"))
        (.listRemoveFirstWhere (f (v "inp") "entries") "term_cand" (f (v "term_cand") "terminal"))
        (f (v "inp") "entries"))
}

def fnReplayEvictOne : KFnDecl := {
  name := "replay_evict_one"
  doc := "Evict one lowest-priority non-terminal entry, preserving the newest terminal frame."
  isPublic := false
  paramStruct := "ReplayEvictInput"
  retTy := .list (.struct "ReplayEntry")
  body :=
    .letIn "best_rank"
      (.call "replay_best_priority_rank"
        (.structLit "ReplayEvictInput" [
          ("entries", f (v "inp") "entries")
        ]))
      (.matchOption (v "best_rank")
        (.call "replay_evict_unranked"
          (.structLit "ReplayEvictInput" [
            ("entries", f (v "inp") "entries")
          ]))
        "target_rank"
        (.listRemoveFirstWhere (f (v "inp") "entries") "prio_cand"
          (.bin .and
            (.unary .not (f (v "prio_cand") "terminal"))
            (.matchOption (f (v "prio_cand") "priority_rank")
              (.litBool false)
              "cand_rank"
              (.bin .eq (v "cand_rank") (v "target_rank"))))))
}

def fnReplayBufferPush : KFnDecl := {
  name := "replay_buffer_push"
  doc := "Append a frame entry to the replay buffer and evict one victim if capacity is exceeded."
  paramStruct := "ReplayPushInput"
  retTy := .list (.struct "ReplayEntry")
  body :=
    .letIn "cap"
      (.bin .max (f (v "inp") "max_frames") (c "ONE"))
      (.letIn "pushed"
        (.listPush (f (v "inp") "entries")
          (.structLit "ReplayEntry" [
            ("seq", f (v "inp") "seq"),
            ("priority_rank", f (v "inp") "priority_rank"),
            ("terminal", f (v "inp") "terminal")
          ]))
        (.ifThenElse
          (.bin .gt (.listLen (v "pushed")) (v "cap"))
          (.call "replay_evict_one"
            (.structLit "ReplayEvictInput" [
              ("entries", v "pushed")
            ]))
          (v "pushed")))
}

def fnReplayBufferAck : KFnDecl := {
  name := "replay_buffer_ack"
  doc := "Prune all replay buffer entries with sequence less than or equal to `acked_seq`."
  paramStruct := "ReplayAckInput"
  retTy := .list (.struct "ReplayEntry")
  body :=
    .listFilter (f (v "inp") "entries") "entry"
      (.bin .gt (f (v "entry") "seq") (f (v "inp") "acked_seq"))
}

def fnServerReconcileStreamReattach : KFnDecl := {
  name := "server_reconcile_stream_reattach"
  doc := "Reconcile a server-tracked resumable stream upon peer reconnect hello."
  paramStruct := "ServerReattachInput"
  retTy := .struct "ServerStreamState"
  body :=
    .letIn "next_expected"
      (.bin .add (f (f (v "inp") "stream") "last_acked_seq") (c "ONE"))
      (.letIn "last_after_min"
        (.matchOption (f (v "inp") "reported_min_buffered_seq")
          (f (f (v "inp") "stream") "last_acked_seq")
          "min_buf"
          (.ifThenElse
            (.bin .gt (v "min_buf") (v "next_expected"))
            (.bin .min (.bin .sub (v "min_buf") (c "ONE")) (f (v "inp") "reported_last_seq"))
            (f (f (v "inp") "stream") "last_acked_seq")))
        (.letIn "reattach_max_base"
          (.bin .max (v "last_after_min") (f (v "inp") "reported_last_seq"))
          (.ifThenElse (f (v "inp") "supports_replay_sync")
            (.structLit "ServerStreamState" [
              ("last_acked_seq", v "last_after_min"),
              ("reattach_max_seq", v "reattach_max_base"),
              ("reattach_acked_seq", v "last_after_min"),
              ("sync_mode", .enumLit "StreamSyncMode" "ReplaySyncReplaying"),
              ("tail_eviction_boundary", .none .int),
              ("reattached", .litBool true)
            ])
            (.letIn "empty_legacy"
              (.matchOption (f (v "inp") "reported_buffered_count")
                (.litBool false)
                "cnt"
                (.bin .and
                  (.bin .eq (v "cnt") (c "ZERO"))
                  (.bin .gt (f (v "inp") "reported_last_seq") (v "last_after_min"))))
              (.ifThenElse (v "empty_legacy")
                (.structLit "ServerStreamState" [
                  ("last_acked_seq", f (v "inp") "reported_last_seq"),
                  ("reattach_max_seq", f (v "inp") "reported_last_seq"),
                  ("reattach_acked_seq", f (v "inp") "reported_last_seq"),
                  ("sync_mode", .enumLit "StreamSyncMode" "Legacy"),
                  ("tail_eviction_boundary", .none .int),
                  ("reattached", .litBool true)
                ])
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
                  ])))))))
}

def fnServerRecvStreamFrame : KFnDecl := {
  name := "server_recv_stream_frame"
  doc := "Validate inbound stream event or terminal frame ordering and compute next state."
  paramStruct := "ServerRecvFrameInput"
  retTy := .struct "ServerRecvFrameOutput"
  body :=
    .letIn "st" (f (v "inp") "stream")
      (.ifThenElse
        (.bin .le (f (v "inp") "seq") (f (v "st") "last_acked_seq"))
        (.ifThenElse
          (.bin .or
            (f (v "inp") "terminal")
            (.bin .and
              (.bin .eq (f (v "st") "sync_mode") (.enumLit "StreamSyncMode" "ReplaySyncReplaying"))
              (.bin .gt (f (v "inp") "seq") (f (v "st") "reattach_acked_seq"))))
          (.structLit "ServerRecvFrameOutput" [
            ("action", .enumLit "ServerFrameAction" "CloseSequenceViolation"),
            ("next_stream", v "st"),
            ("ack_seq", .none .int)
          ])
          (.structLit "ServerRecvFrameOutput" [
            ("action", .enumLit "ServerFrameAction" "DuplicateAck"),
            ("next_stream", v "st"),
            ("ack_seq", .some (f (v "st") "last_acked_seq"))
          ]))
        (.letIn "expected_next"
          (.bin .add (f (v "st") "last_acked_seq") (c "ONE"))
          (.letIn "is_violation"
            (.matchEnum "StreamSyncMode" (f (v "st") "sync_mode") [
              ("ReplaySyncReplaying", .litBool false),
              ("ReplaySyncLive", .bin .ne (f (v "inp") "seq") (v "expected_next")),
              ("Legacy",
                .ifThenElse
                  (.bin .or
                    (.bin .eq (f (v "inp") "seq") (v "expected_next"))
                    (.bin .le (f (v "inp") "seq") (f (v "st") "reattach_max_seq")))
                  (.litBool false)
                  (.unary .not
                    (.matchOption (f (v "st") "tail_eviction_boundary")
                      (.litBool false)
                      "bnd"
                      (.bin .and
                        (.bin .ge (f (v "st") "last_acked_seq") (v "bnd"))
                        (.bin .and
                          (.bin .gt (f (v "st") "reattach_max_seq") (f (v "st") "last_acked_seq"))
                          (.bin .eq (f (v "inp") "seq")
                            (.bin .add (f (v "st") "reattach_max_seq") (c "ONE"))))))))
            ])
            (.ifThenElse (v "is_violation")
              (.structLit "ServerRecvFrameOutput" [
                ("action", .enumLit "ServerFrameAction" "CloseSequenceViolation"),
                ("next_stream", v "st"),
                ("ack_seq", .none .int)
              ])
              (.structLit "ServerRecvFrameOutput" [
                ("action", .enumLit "ServerFrameAction" "DeliverAndAck"),
                ("next_stream",
                  .structUpdate "ServerStreamState" (v "st") [
                    ("last_acked_seq", f (v "inp") "seq")
                  ]),
                ("ack_seq", .some (f (v "inp") "seq"))
              ])))))
}

def fnServerRecvReplaySync : KFnDecl := {
  name := "server_recv_replay_sync"
  doc := "Validate client `replay_sync` barrier and transition stream into strict live mode."
  paramStruct := "ServerRecvReplaySyncInput"
  retTy := .struct "ServerRecvReplaySyncOutput"
  body :=
    .letIn "st" (f (v "inp") "stream")
      (.ifThenElse
        (.bin .or
          (.bin .ne (f (v "st") "sync_mode") (.enumLit "StreamSyncMode" "ReplaySyncReplaying"))
          (.bin .lt (f (v "inp") "synced_seq") (f (v "st") "last_acked_seq")))
        (.structLit "ServerRecvReplaySyncOutput" [
          ("action", .enumLit "ReplaySyncAction" "CloseSequenceViolation"),
          ("next_stream", v "st")
        ])
        (.letIn "final_seq"
          (.bin .max (f (v "st") "last_acked_seq") (f (v "inp") "synced_seq"))
          (.structLit "ServerRecvReplaySyncOutput" [
            ("action", .enumLit "ReplaySyncAction" "EnterLive"),
            ("next_stream",
              .structLit "ServerStreamState" [
                ("last_acked_seq", v "final_seq"),
                ("reattach_max_seq", v "final_seq"),
                ("reattach_acked_seq", f (v "st") "reattach_acked_seq"),
                ("sync_mode", .enumLit "StreamSyncMode" "ReplaySyncLive"),
                ("tail_eviction_boundary", .none .int),
                ("reattached", f (v "st") "reattached")
              ])
          ])))
}

def fnClientPlanWelcomeReplay : KFnDecl := {
  name := "client_plan_welcome_replay"
  doc := "Drain unacknowledged stream entries and plan `replay_sync` emission on welcome."
  paramStruct := "ClientWelcomeReplayInput"
  retTy := .struct "ClientWelcomeReplayOutput"
  body :=
    .letIn "remaining"
      (.call "replay_buffer_ack"
        (.structLit "ReplayAckInput" [
          ("entries", f (v "inp") "entries"),
          ("acked_seq", f (v "inp") "acked_seq")
        ]))
      (.letIn "sync_seq"
        (.ifThenElse (f (v "inp") "supports_replay_sync")
          (.some (f (v "inp") "next_seq"))
          (.none .int))
        (.letIn "fully_acked"
          (.bin .and (f (v "inp") "finished") (.bin .eq (.listLen (v "remaining")) (c "ZERO")))
          (.structLit "ClientWelcomeReplayOutput" [
            ("remaining_entries", v "remaining"),
            ("emit_replay_sync", f (v "inp") "supports_replay_sync"),
            ("replay_sync_seq", v "sync_seq"),
            ("fully_acked", v "fully_acked")
          ])))
}

def fnClientRecvStreamAck : KFnDecl := {
  name := "client_recv_stream_ack"
  doc := "Apply a server stream acknowledgment and determine whether the stream is fully acked."
  paramStruct := "ClientRecvAckInput"
  retTy := .struct "ClientRecvAckOutput"
  body :=
    .letIn "remaining"
      (.call "replay_buffer_ack"
        (.structLit "ReplayAckInput" [
          ("entries", f (v "inp") "entries"),
          ("acked_seq", f (v "inp") "acked_seq")
        ]))
      (.letIn "fully_acked"
        (.bin .and (f (v "inp") "finished") (.bin .eq (.listLen (v "remaining")) (c "ZERO")))
        (.structLit "ClientRecvAckOutput" [
          ("remaining_entries", v "remaining"),
          ("fully_acked", v "fully_acked")
        ]))
}

def fnEvaluateWatchdogTick : KFnDecl := {
  name := "evaluate_watchdog_tick"
  doc := "Evaluate one tick of the stall-aware server or client heartbeat watchdog."
  paramStruct := "WatchdogTickInput"
  retTy := .struct "WatchdogTickOutput"
  body :=
    .letIn "tick_drift"
      (.bin .sub (.bin .sub (f (v "inp") "now_ms") (f (v "inp") "last_tick_ms")) (f (v "inp") "ping_interval_ms"))
      (.ifThenElse
        (.bin .gt
          (.bin .mul (v "tick_drift") (c "STALL_DENOMINATOR"))
          (.bin .mul (f (v "inp") "ping_interval_ms") (c "STALL_NUMERATOR")))
        (.structLit "WatchdogTickOutput" [
          ("action", .enumLit "WatchdogAction" "StallDeferred"),
          ("next_missed_ticks", f (v "inp") "missed_ticks"),
          ("next_last_tick_ms", f (v "inp") "now_ms"),
          ("tick_drift_ms", v "tick_drift")
        ])
        (.letIn "is_missed"
          (.matchEnum "WatchdogMode" (f (v "inp") "mode") [
            ("ServerPing",
              .bin .and
                (.bin .gt (f (v "inp") "max_missed_ticks") (c "ZERO"))
                (.bin .and
                  (.bin .gt (f (v "inp") "last_ping_sent_ms") (c "ZERO"))
                  (.bin .gt (f (v "inp") "last_ping_sent_ms") (f (v "inp") "last_activity_ms")))),
            ("ClientSilence",
              .bin .and
                (.bin .gt (f (v "inp") "max_missed_ticks") (c "ZERO"))
                (.bin .ge (.bin .sub (f (v "inp") "now_ms") (f (v "inp") "last_activity_ms")) (f (v "inp") "ping_interval_ms")))
          ])
          (.letIn "normal_action"
            (.matchEnum "WatchdogMode" (f (v "inp") "mode") [
              ("ServerPing", .enumLit "WatchdogAction" "SendPing"),
              ("ClientSilence", .enumLit "WatchdogAction" "KeepWaiting")
            ])
            (.letIn "next_missed"
              (.ifThenElse (v "is_missed")
                (.bin .add (f (v "inp") "missed_ticks") (c "ONE"))
                (f (v "inp") "missed_ticks"))
              (.letIn "action"
                (.ifThenElse
                  (.bin .and (v "is_missed") (.bin .ge (v "next_missed") (f (v "inp") "max_missed_ticks")))
                  (.enumLit "WatchdogAction" "CloseHeartbeatTimeout")
                  (v "normal_action"))
                (.structLit "WatchdogTickOutput" [
                  ("action", v "action"),
                  ("next_missed_ticks", v "next_missed"),
                  ("next_last_tick_ms", f (v "inp") "now_ms"),
                  ("tick_drift_ms", v "tick_drift")
                ]))))))
}

def duplexModule : KModule := {
  name := "duplex_kernel"
  doc := "Formally verified duplex WebSocket state-machine, replay-buffer, version-gating, and watchdog kernel."
  consts := duplexConsts
  enums := duplexEnums
  structs := duplexStructs
  fns := [
    fnNegotiateVersion,
    fnEvaluateInboundVersionGate,
    fnEvaluateOutboundField,
    fnEvaluateOutboundVersionGate,
    fnReplayBestPriorityRank,
    fnReplayEvictUnranked,
    fnReplayEvictOne,
    fnReplayBufferPush,
    fnReplayBufferAck,
    fnServerReconcileStreamReattach,
    fnServerRecvStreamFrame,
    fnServerRecvReplaySync,
    fnClientPlanWelcomeReplay,
    fnClientRecvStreamAck,
    fnEvaluateWatchdogTick
  ]
}

private def duplexEnumNames : List String := duplexEnums.reverse.map (·.name)
private def duplexStructNames : List String := duplexStructs.reverse.map (·.name)

private def fnsPrefix (n : Nat) : List KFnDecl :=
  (duplexModule.fns.take n).reverse

section StaticCheck
set_option maxRecDepth 4096

private theorem duplexModule_header_ok :
    checkModuleHeader duplexModule = .ok (duplexEnumNames, duplexStructNames) := rfl

private theorem check_fn0 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 0) fnNegotiateVersion = .ok () := rfl
private theorem check_fn1 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 1) fnEvaluateInboundVersionGate = .ok () := rfl
private theorem check_fn2 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 2) fnEvaluateOutboundField = .ok () := rfl
private theorem check_fn3 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 3) fnEvaluateOutboundVersionGate = .ok () := rfl
private theorem check_fn4 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 4) fnReplayBestPriorityRank = .ok () := rfl
private theorem check_fn5 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 5) fnReplayEvictUnranked = .ok () := rfl
private theorem check_fn6 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 6) fnReplayEvictOne = .ok () := rfl
private theorem check_fn7 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 7) fnReplayBufferPush = .ok () := rfl
private theorem check_fn8 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 8) fnReplayBufferAck = .ok () := rfl
private theorem check_fn9 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 9) fnServerReconcileStreamReattach = .ok () := rfl
private theorem check_fn10 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 10) fnServerRecvStreamFrame = .ok () := rfl
private theorem check_fn11 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 11) fnServerRecvReplaySync = .ok () := rfl
private theorem check_fn12 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 12) fnClientPlanWelcomeReplay = .ok () := rfl
private theorem check_fn13 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 13) fnClientRecvStreamAck = .ok () := rfl
private theorem check_fn14 : checkOneFn duplexModule duplexEnumNames duplexStructNames (fnsPrefix 14) fnEvaluateWatchdogTick = .ok () := rfl

end StaticCheck

private theorem checkFnList_step (m : KModule) (es ss : List String) (acc : List KFnDecl)
    (fn : KFnDecl) (rest : List KFnDecl)
    (h1 : checkOneFn m es ss acc fn = .ok ())
    (h2 : checkFnList m es ss (fn :: acc) rest = .ok ()) :
    checkFnList m es ss acc (fn :: rest) = .ok () := by
  simp [checkFnList, h1, h2]

/-- Compile-time static verification of `duplexModule` (types, Option hygiene,
    keyword/case rules, topological ordering, and cross-target linter invariants). -/
theorem duplexModule_valid : checkModule duplexModule = .ok () := by
  unfold checkModule
  rw [duplexModule_header_ok]
  change checkFnList duplexModule duplexEnumNames duplexStructNames (fnsPrefix 0) [
    fnNegotiateVersion, fnEvaluateInboundVersionGate, fnEvaluateOutboundField,
    fnEvaluateOutboundVersionGate, fnReplayBestPriorityRank, fnReplayEvictUnranked,
    fnReplayEvictOne, fnReplayBufferPush, fnReplayBufferAck,
    fnServerReconcileStreamReattach, fnServerRecvStreamFrame, fnServerRecvReplaySync,
    fnClientPlanWelcomeReplay, fnClientRecvStreamAck, fnEvaluateWatchdogTick
  ] = .ok ()
  refine checkFnList_step _ _ _ _ _ _ check_fn0 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn1 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn2 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn3 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn4 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn5 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn6 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn7 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn8 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn9 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn10 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn11 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn12 ?_
  refine checkFnList_step _ _ _ _ _ _ check_fn13 ?_
  exact checkFnList_step _ _ _ _ _ _ check_fn14 rfl

end TypedEndpoints.Kernels.DuplexKernelIR
