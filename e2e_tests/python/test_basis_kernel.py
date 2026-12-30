"""1,000-seed Differential Randomized Testing (TS <-> Python) for BasisKernel."""

from __future__ import annotations

import dataclasses
import json
import os
import unittest
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from pydantic import TypeAdapter

import basis_kernel_generated as bk

if TYPE_CHECKING:
    from collections.abc import Callable

type _DispatchEntry = tuple[TypeAdapter[Any], Callable[[Any], Any]]

_DISPATCH: dict[str, _DispatchEntry] = {
    "active_fact_names": (TypeAdapter(bk.ActiveFactsInput), bk.active_fact_names),
    "lookup_ledger": (TypeAdapter(bk.LookupLedgerInput), bk.lookup_ledger),
    "append_ledger": (TypeAdapter(bk.AppendLedgerInput), bk.append_ledger),
    "advance_basis": (TypeAdapter(bk.AdvanceBasisInput), bk.advance_basis),
    "revoke_facts": (TypeAdapter(bk.RevokeFactsInput), bk.revoke_facts),
    "stamp_fact_slots": (TypeAdapter(bk.StampFactsInput), bk.stamp_fact_slots),
    "plan_renewal_candidates": (
        TypeAdapter(bk.PlanRenewalInput),
        bk.plan_renewal_candidates,
    ),
    "evaluate_create": (TypeAdapter(bk.CreateEvalInput), bk.evaluate_create),
    "evaluate_capture": (TypeAdapter(bk.CaptureEvalInput), bk.evaluate_capture),
    "evaluate_restore_in_flight": (
        TypeAdapter(bk.RestoreInFlightInput),
        bk.evaluate_restore_in_flight,
    ),
    "evaluate_fence_apply": (
        TypeAdapter(bk.FenceApplyInput),
        bk.evaluate_fence_apply,
    ),
    "evaluate_commit_apply": (
        TypeAdapter(bk.CommitApplyInput),
        bk.evaluate_commit_apply,
    ),
    "evaluate_abandon": (TypeAdapter(bk.AbandonEvalInput), bk.evaluate_abandon),
}

_EXPECTED_VECTOR_COUNT = 1000
_MAX_INT53 = 9_007_199_254_740_991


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


class BasisKernelTests(unittest.TestCase):
    def test_smoke_int53_saturation_and_aba_fencing(self) -> None:
        adv = bk.advance_basis(
            bk.AdvanceBasisInput(
                basis_id="sha-A",
                basis_epoch=_MAX_INT53,
                facts=(
                    bk.FactSlot(
                        name="checks",
                        bound_to_basis=True,
                        basis_id="sha-A",
                        basis_epoch=_MAX_INT53,
                        origin="SetNext",
                    ),
                ),
                next_basis_id="sha-B",
                renewed_facts=(),
            )
        )
        self.assertTrue(adv.changed)
        self.assertEqual(adv.basis_epoch, _MAX_INT53)
        self.assertEqual(
            adv.facts,
            (
                bk.FactSlot(
                    name="checks",
                    bound_to_basis=True,
                    basis_id="sha-A",
                    basis_epoch=_MAX_INT53,
                    origin="KeepExisting",
                ),
            ),
        )
        self.assertEqual(
            bk.active_fact_names(
                bk.ActiveFactsInput(
                    basis_id=adv.basis_id,
                    basis_epoch=adv.basis_epoch,
                    facts=adv.facts,
                )
            ),
            (),
        )

        # Legacy epochless slot across ABA A -> B -> A stays stale and fenced to epoch 0
        aba1 = bk.advance_basis(
            bk.AdvanceBasisInput(
                basis_id="sha-A",
                basis_epoch=0,
                facts=(
                    bk.FactSlot(
                        name="checks",
                        bound_to_basis=True,
                        basis_id="sha-A",
                        basis_epoch=None,
                        origin="SetNext",
                    ),
                ),
                next_basis_id="sha-B",
                renewed_facts=(),
            )
        )
        self.assertEqual(aba1.basis_epoch, 1)
        self.assertEqual(aba1.facts[0].basis_epoch, 0)
        aba2 = bk.advance_basis(
            bk.AdvanceBasisInput(
                basis_id=aba1.basis_id,
                basis_epoch=aba1.basis_epoch,
                facts=aba1.facts,
                next_basis_id="sha-A",
                renewed_facts=("checks",),
            )
        )
        self.assertEqual(aba2.basis_epoch, 2)
        self.assertEqual(aba2.facts[0].basis_id, "sha-A")
        self.assertEqual(aba2.facts[0].basis_epoch, 0)
        self.assertEqual(
            bk.active_fact_names(
                bk.ActiveFactsInput(
                    basis_id=aba2.basis_id,
                    basis_epoch=aba2.basis_epoch,
                    facts=aba2.facts,
                )
            ),
            (),
        )

    def test_1000_seed_ts_parity(self) -> None:
        vec_path = os.environ.get("BASIS_DRT_VECTORS")
        if not vec_path:
            self.fail(
                "BASIS_DRT_VECTORS must point to NDJSON from basis_drt_vectors.ts"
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
                    f"TS <-> Python DRT mismatch on seed={seed} fn={fn_name}",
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
