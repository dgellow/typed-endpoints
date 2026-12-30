"""Runtime parity tests for the Lean-generated KernelIR compiler regression module."""

import unittest

from compiler_regression_generated import (
    DOUBLE_THRESHOLD,
    HEAVY_THRESHOLD,
    BoxedItem,
    EdgeInp,
    RegressionInput,
    RegressionOutput,
    fold_edges,
    fold_guard_edges,
    run_regression,
)


class TestCompilerRegression(unittest.TestCase):
    def test_run_regression_matches_lean_oracle_vectors(self) -> None:
        self.assertEqual(HEAVY_THRESHOLD, 5)
        self.assertEqual(DOUBLE_THRESHOLD, 10)

        out1 = run_regression(
            RegressionInput(
                a=3,
                b=3,
                flag=True,
                opt_int=None,
                opt_bool=True,
                opt_str=None,
                opt_items=(BoxedItem(tag="low", val=1), BoxedItem(tag="hi", val=9)),
                items=(
                    BoxedItem(tag="drop", val=2),
                    BoxedItem(tag="keep", val=8),
                    BoxedItem(tag="drop", val=9),
                ),
                tags=("a", "b"),
                first=BoxedItem(tag="f", val=42),
                second=BoxedItem(tag="s", val=7),
            )
        )
        self.assertEqual(
            out1,
            RegressionOutput(
                arith=-11,
                minmax_sum=2,
                prec_ok=True,
                opt_none=True,
                picked_val=42,
                kept_count=2,
                rem_count=2,
                mapped_count=3,
                opt_list_count=3,
            ),
        )

        # Int53 saturation: -(-MAX_INT53) * 2 saturates to MAX_INT53, then - 2.
        out2 = run_regression(
            RegressionInput(
                a=-9_007_199_254_740_991,
                b=2,
                flag=False,
                opt_int=17,
                opt_bool=None,
                opt_str="b",
                opt_items=None,
                items=(),
                tags=("x", "b"),
                first=BoxedItem(tag="f", val=1),
                second=BoxedItem(tag="s", val=99),
            )
        )
        self.assertEqual(
            out2,
            RegressionOutput(
                arith=9_007_199_254_740_989,
                minmax_sum=12,
                prec_ok=False,
                opt_none=False,
                picked_val=99,
                kept_count=0,
                rem_count=0,
                mapped_count=0,
                opt_list_count=0,
            ),
        )

    def test_fold_edges_and_guard_edges_match_lean_oracle_vectors(self) -> None:
        self.assertEqual(
            fold_edges(EdgeInp(xs=(-2, 0, 3, 6, 12), opt=None, flag=False)),
            26,
        )
        self.assertEqual(
            fold_edges(EdgeInp(xs=(-2, 0, 3, 6, 12), opt=5, flag=True)),
            4,
        )
        self.assertEqual(
            fold_edges(EdgeInp(xs=(), opt=None, flag=True)),
            1,
        )

        self.assertEqual(
            fold_guard_edges(EdgeInp(xs=(-2, 0, 3, 6, 12), opt=None, flag=False)),
            0,
        )
        self.assertEqual(
            fold_guard_edges(EdgeInp(xs=(-2, 0, 3, 6, 12), opt=5, flag=True)),
            5,
        )
        self.assertEqual(
            fold_guard_edges(EdgeInp(xs=(), opt=None, flag=True)),
            0,
        )


if __name__ == "__main__":
    unittest.main()
