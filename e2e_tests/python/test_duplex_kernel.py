"""1,000-seed Differential Randomized Testing (TS <-> Python) for DuplexKernel."""

from __future__ import annotations

import dataclasses
import json
import os
import unittest
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from pydantic import TypeAdapter

import duplex_kernel_generated as dk

if TYPE_CHECKING:
    from collections.abc import Callable

type _DispatchEntry = tuple[TypeAdapter[Any], Callable[[Any], Any]]

_DISPATCH: dict[str, _DispatchEntry] = {
    "negotiate_version": (TypeAdapter(dk.NegotiateVersionInput), dk.negotiate_version),
    "evaluate_inbound_version_gate": (
        TypeAdapter(dk.InboundVersionGateInput),
        dk.evaluate_inbound_version_gate,
    ),
    "evaluate_outbound_version_gate": (
        TypeAdapter(dk.OutboundVersionGateInput),
        dk.evaluate_outbound_version_gate,
    ),
    "replay_buffer_push": (TypeAdapter(dk.ReplayPushInput), dk.replay_buffer_push),
    "replay_buffer_ack": (TypeAdapter(dk.ReplayAckInput), dk.replay_buffer_ack),
    "server_reconcile_stream_reattach": (
        TypeAdapter(dk.ServerReattachInput),
        dk.server_reconcile_stream_reattach,
    ),
    "server_recv_stream_frame": (
        TypeAdapter(dk.ServerRecvFrameInput),
        dk.server_recv_stream_frame,
    ),
    "server_recv_replay_sync": (
        TypeAdapter(dk.ServerRecvReplaySyncInput),
        dk.server_recv_replay_sync,
    ),
    "client_plan_welcome_replay": (
        TypeAdapter(dk.ClientWelcomeReplayInput),
        dk.client_plan_welcome_replay,
    ),
    "client_recv_stream_ack": (
        TypeAdapter(dk.ClientRecvAckInput),
        dk.client_recv_stream_ack,
    ),
    "evaluate_watchdog_tick": (
        TypeAdapter(dk.WatchdogTickInput),
        dk.evaluate_watchdog_tick,
    ),
}

_EXPECTED_VECTOR_COUNT = 1000


def _to_json_value(val: object) -> object:
    """Recursively convert frozen dataclasses and tuples to plain JSON values."""
    if dataclasses.is_dataclass(val) and not isinstance(val, type):
        return {
            field.name: _to_json_value(getattr(val, field.name))
            for field in dataclasses.fields(val)
        }
    if isinstance(val, tuple):
        items = cast("tuple[object, ...]", val)
        return [_to_json_value(item) for item in items]
    return val


class DuplexKernelTests(unittest.TestCase):
    def test_smoke_version_replay_and_watchdog(self) -> None:
        self.assertEqual(
            dk.negotiate_version(
                dk.NegotiateVersionInput(
                    local_min=1,
                    local_max=3,
                    peer_min=2,
                    peer_max=4,
                )
            ),
            3,
        )
        pushed = dk.replay_buffer_push(
            dk.ReplayPushInput(
                entries=(dk.ReplayEntry(seq=1, priority_rank=0, terminal=False),),
                max_frames=1,
                seq=2,
                priority_rank=None,
                terminal=True,
            )
        )
        self.assertEqual(len(pushed), 1)
        self.assertTrue(pushed[0].terminal)
        self.assertEqual(pushed[0].seq, 2)

        tick = dk.evaluate_watchdog_tick(
            dk.WatchdogTickInput(
                mode="ServerPing",
                now_ms=19_000,
                last_tick_ms=10_000,
                last_activity_ms=9_000,
                last_ping_sent_ms=9_500,
                ping_interval_ms=5_000,
                missed_ticks=2,
                max_missed_ticks=3,
            )
        )
        self.assertEqual(tick.action, "StallDeferred")
        self.assertEqual(tick.next_missed_ticks, 2)

    def test_1000_seed_ts_parity(self) -> None:
        vec_path = os.environ.get("DUPLEX_DRT_VECTORS")
        if not vec_path:
            self.fail(
                "DUPLEX_DRT_VECTORS must point to NDJSON from duplex_drt_vectors.ts"
            )
        count = 0
        with Path(vec_path).open(encoding="utf-8") as handle:
            for raw_line in handle:
                line = raw_line.strip()
                if not line:
                    continue
                rec: dict[str, Any] = json.loads(line)
                seed: int = rec["seed"]
                fn_name: str = rec["fn"]
                adapter, fn = _DISPATCH[fn_name]
                typed_input = adapter.validate_python(rec["input"])
                actual = _to_json_value(fn(typed_input))
                self.assertEqual(
                    actual,
                    rec["expected"],
                    f"TS <-> Python DuplexKernel mismatch on seed={seed} fn={fn_name}",
                )
                # Canonical JSON prevents Python bool/int coercion (True == 1)
                self.assertEqual(
                    json.dumps(actual, sort_keys=True),
                    json.dumps(rec["expected"], sort_keys=True),
                    f"TS <-> Python JSON type mismatch on seed={seed} fn={fn_name}",
                )
                count += 1
        self.assertEqual(count, _EXPECTED_VECTOR_COUNT)


if __name__ == "__main__":
    unittest.main()
