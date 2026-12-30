//! Runtime parity tests for the Lean-generated `KernelIR` compiler regression
//! module (`compiler_regression_generated`), verified alongside `clippy::pedantic`
//! and `te-oracle gen-kernel compiler-regression --check`.

use typed_endpoints_rust_e2e::compiler_regression_generated::{
    BoxedItem, DOUBLE_THRESHOLD, EdgeInp, HEAVY_THRESHOLD, RegressionInput, RegressionOutput, Two,
    fold_edges, fold_guard_edges, run_regression,
};

#[test]
fn run_regression_matches_lean_oracle_vectors() {
    assert_eq!(HEAVY_THRESHOLD, 5);
    assert_eq!(DOUBLE_THRESHOLD, 10);
    assert_ne!(Two::A, Two::B);

    let out1 = run_regression(&RegressionInput {
        a: 3,
        b: 3,
        flag: true,
        opt_int: None,
        opt_bool: Some(true),
        opt_str: None,
        opt_items: Some(vec![
            BoxedItem {
                tag: String::from("low"),
                val: 1,
            },
            BoxedItem {
                tag: String::from("hi"),
                val: 9,
            },
        ]),
        items: vec![
            BoxedItem {
                tag: String::from("drop"),
                val: 2,
            },
            BoxedItem {
                tag: String::from("keep"),
                val: 8,
            },
            BoxedItem {
                tag: String::from("drop"),
                val: 9,
            },
        ],
        tags: vec![String::from("a"), String::from("b")],
        first: BoxedItem {
            tag: String::from("f"),
            val: 42,
        },
        second: BoxedItem {
            tag: String::from("s"),
            val: 7,
        },
    });
    assert_eq!(
        out1,
        RegressionOutput {
            arith: -11,
            minmax_sum: 2,
            prec_ok: true,
            opt_none: true,
            picked_val: 42,
            kept_count: 2,
            rem_count: 2,
            mapped_count: 3,
            opt_list_count: 3,
        }
    );

    // Int53 saturation: -(-MAX_INT53) * 2 saturates to MAX_INT53, then - 2.
    let out2 = run_regression(&RegressionInput {
        a: -9_007_199_254_740_991,
        b: 2,
        flag: false,
        opt_int: Some(17),
        opt_bool: None,
        opt_str: Some(String::from("b")),
        opt_items: None,
        items: Vec::new(),
        tags: vec![String::from("x"), String::from("b")],
        first: BoxedItem {
            tag: String::from("f"),
            val: 1,
        },
        second: BoxedItem {
            tag: String::from("s"),
            val: 99,
        },
    });
    assert_eq!(
        out2,
        RegressionOutput {
            arith: 9_007_199_254_740_989,
            minmax_sum: 12,
            prec_ok: false,
            opt_none: false,
            picked_val: 99,
            kept_count: 0,
            rem_count: 0,
            mapped_count: 0,
            opt_list_count: 0,
        }
    );
}

#[test]
fn fold_edges_and_guard_edges_match_lean_oracle_vectors() {
    assert_eq!(
        fold_edges(&EdgeInp {
            xs: vec![-2, 0, 3, 6, 12],
            opt: None,
            flag: false,
        }),
        26
    );
    assert_eq!(
        fold_edges(&EdgeInp {
            xs: vec![-2, 0, 3, 6, 12],
            opt: Some(5),
            flag: true,
        }),
        4
    );
    assert_eq!(
        fold_edges(&EdgeInp {
            xs: Vec::new(),
            opt: None,
            flag: true,
        }),
        1
    );

    assert_eq!(
        fold_guard_edges(&EdgeInp {
            xs: vec![-2, 0, 3, 6, 12],
            opt: None,
            flag: false,
        }),
        0
    );
    assert_eq!(
        fold_guard_edges(&EdgeInp {
            xs: vec![-2, 0, 3, 6, 12],
            opt: Some(5),
            flag: true,
        }),
        5
    );
    assert_eq!(
        fold_guard_edges(&EdgeInp {
            xs: Vec::new(),
            opt: None,
            flag: true,
        }),
        0
    );
}
