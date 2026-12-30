//! 1,000-seed Differential Randomized Testing (TS ↔ Rust) and unit invariants
//! for the Lean-generated `basis_kernel_generated` module.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::env;
use std::fs::File;
use std::io::{BufRead, BufReader};
use typed_endpoints_rust_e2e::basis_kernel_generated as bk;

fn run_fn<I, O>(input: Value, f: impl FnOnce(&I) -> O) -> Value
where
    I: DeserializeOwned,
    O: Serialize,
{
    let parsed: I = serde_json::from_value(input).expect("valid kernel input JSON");
    let out = f(&parsed);
    serde_json::to_value(out).expect("serializable kernel output")
}

fn dispatch(fn_name: &str, input: Value) -> Value {
    match fn_name {
        "active_fact_names" => run_fn::<bk::ActiveFactsInput, _>(input, bk::active_fact_names),
        "lookup_ledger" => run_fn::<bk::LookupLedgerInput, _>(input, bk::lookup_ledger),
        "append_ledger" => run_fn::<bk::AppendLedgerInput, _>(input, bk::append_ledger),
        "advance_basis" => run_fn::<bk::AdvanceBasisInput, _>(input, bk::advance_basis),
        "revoke_facts" => run_fn::<bk::RevokeFactsInput, _>(input, bk::revoke_facts),
        "stamp_fact_slots" => run_fn::<bk::StampFactsInput, _>(input, bk::stamp_fact_slots),
        "plan_renewal_candidates" => {
            run_fn::<bk::PlanRenewalInput, _>(input, bk::plan_renewal_candidates)
        }
        "evaluate_create" => run_fn::<bk::CreateEvalInput, _>(input, bk::evaluate_create),
        "evaluate_capture" => run_fn::<bk::CaptureEvalInput, _>(input, bk::evaluate_capture),
        "evaluate_restore_in_flight" => {
            run_fn::<bk::RestoreInFlightInput, _>(input, bk::evaluate_restore_in_flight)
        }
        "evaluate_fence_apply" => run_fn::<bk::FenceApplyInput, _>(input, bk::evaluate_fence_apply),
        "evaluate_commit_apply" => {
            run_fn::<bk::CommitApplyInput, _>(input, bk::evaluate_commit_apply)
        }
        "evaluate_abandon" => run_fn::<bk::AbandonEvalInput, _>(input, bk::evaluate_abandon),
        other => panic!("unknown BasisKernel function: {other}"),
    }
}

#[test]
fn basis_kernel_smoke_invariants() {
    // Int53 saturation on revision/epoch bump without panic or wraparound
    let max_int53: i64 = 9_007_199_254_740_991;
    let adv = bk::advance_basis(&bk::AdvanceBasisInput {
        basis_id: String::from("sha-A"),
        basis_epoch: max_int53,
        facts: vec![bk::FactSlot {
            name: String::from("checks"),
            bound_to_basis: true,
            basis_id: String::from("sha-A"),
            basis_epoch: Some(max_int53),
            origin: bk::FactOrigin::SetNext,
        }],
        next_basis_id: String::from("sha-B"),
        renewed_facts: Vec::new(),
    });
    assert!(adv.changed);
    assert_eq!(adv.basis_epoch, max_int53);
    assert_eq!(adv.facts.len(), 1);
    assert_eq!(adv.facts[0].basis_id, "sha-A");
    assert_eq!(adv.facts[0].origin, bk::FactOrigin::KeepExisting);
    assert_eq!(
        bk::active_fact_names(&bk::ActiveFactsInput {
            basis_id: adv.basis_id.clone(),
            basis_epoch: adv.basis_epoch,
            facts: adv.facts,
        }),
        Vec::<String>::new()
    );

    // Legacy epochless slot across ABA A -> B -> A is retained as stale and fenced to epoch 0
    let aba1 = bk::advance_basis(&bk::AdvanceBasisInput {
        basis_id: String::from("sha-A"),
        basis_epoch: 0,
        facts: vec![bk::FactSlot {
            name: String::from("checks"),
            bound_to_basis: true,
            basis_id: String::from("sha-A"),
            basis_epoch: None,
            origin: bk::FactOrigin::SetNext,
        }],
        next_basis_id: String::from("sha-B"),
        renewed_facts: Vec::new(),
    });
    assert_eq!(aba1.basis_epoch, 1);
    assert_eq!(aba1.facts[0].basis_epoch, Some(0));
    let aba2 = bk::advance_basis(&bk::AdvanceBasisInput {
        basis_id: aba1.basis_id,
        basis_epoch: aba1.basis_epoch,
        facts: aba1.facts,
        next_basis_id: String::from("sha-A"),
        renewed_facts: vec![String::from("checks")],
    });
    assert_eq!(aba2.basis_epoch, 2);
    assert_eq!(aba2.facts[0].basis_id, "sha-A");
    assert_eq!(aba2.facts[0].basis_epoch, Some(0));
    assert_eq!(
        bk::active_fact_names(&bk::ActiveFactsInput {
            basis_id: aba2.basis_id,
            basis_epoch: aba2.basis_epoch,
            facts: aba2.facts,
        }),
        Vec::<String>::new()
    );

    // Bound revocation on unchanged basis bumps epoch and drains revoked fact
    let rev = bk::revoke_facts(&bk::RevokeFactsInput {
        basis_id: String::from("sha-A"),
        basis_epoch: 1,
        facts: vec![bk::FactSlot {
            name: String::from("approved"),
            bound_to_basis: true,
            basis_id: String::from("sha-A"),
            basis_epoch: Some(1),
            origin: bk::FactOrigin::SetNext,
        }],
        basis_already_advanced: false,
        revoke_specs: vec![bk::FactSpecInput {
            name: String::from("checks"),
            bound_to_basis: true,
        }],
    });
    assert!(rev.bumped_epoch);
    assert_eq!(rev.basis_epoch, 2);
    assert_eq!(rev.facts[0].basis_epoch, Some(2));
}

#[test]
#[ignore = "requires BASIS_DRT_VECTORS NDJSON generated by scripts/test-rust"]
fn basis_kernel_1000_seed_ts_parity() {
    let path = env::var("BASIS_DRT_VECTORS")
        .expect("BASIS_DRT_VECTORS must point to NDJSON generated by basis_drt_vectors.ts");
    let file = File::open(&path).expect("open BASIS_DRT_VECTORS file");
    let reader = BufReader::new(file);

    let mut count: usize = 0;
    for line_res in reader.lines() {
        let line = line_res.expect("read NDJSON line");
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec: Value = serde_json::from_str(trimmed).expect("parse NDJSON record");
        let seed = rec["seed"].as_u64().expect("numeric seed");
        let fn_name = rec["fn"].as_str().expect("string fn");
        let input = rec["input"].clone();
        let expected = &rec["expected"];
        let actual = dispatch(fn_name, input);
        assert_eq!(
            &actual, expected,
            "TS <-> Rust DRT mismatch on seed={seed} fn={fn_name}"
        );
        count += 1;
    }
    assert_eq!(count, 1000, "expected exactly 1,000 DRT vectors");
}
