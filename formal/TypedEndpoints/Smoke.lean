module

public import Veil

/-! # Phase 0 Smoke Test: Veil 2.0 Multi-Modal Verification on Lean 4.36

Verifies in one minimal model that all four Veil 2.0 modes work cleanly on this
machine with standard Lean axioms only:
1. Flat `TotalOrder` (required by `#updr`'s non-subclassed typeclass fragment)
2. `#model_check` (Lace)
3. `#updr certify` + `#gen_theorems` (PDR∀ + kernel-checked `ic3_safe`)
4. `#temporal_check` (Lasso) + `prove_temporal_by` (Lentil `WF1`)
-/

veil module SmokeEpoch

open Lentil

type epoch
instantiate ord : TotalOrder epoch
open TotalOrder

immutable individual init_epoch : epoch

individual cur_epoch : epoch
individual settled : Bool

#gen_state

ghost relation not_settled := ¬settled
ghost relation is_settled := settled

assumption [init_min] ∀ E, le init_epoch E

after_init {
  cur_epoch := init_epoch
  settled := false
}

action advance (next : epoch) {
  require !settled
  require le cur_epoch next ∧ cur_epoch ≠ next
  cur_epoch := next
}

action settle {
  require !settled
  settled := true
}

action stutter {
  pure ()
}

safety [epoch_ge_init] le init_epoch cur_epoch

set_option veil.smt.trust false

#gen_spec

sat trace [non_vacuous] { }

#model_check { epoch := Fin 3 } { init_epoch := 0 }

#updr certify
#gen_theorems

#check ic3_safe

temporal [eventually_settled] 𝒲ℱ settle → ◇ ⌜ is_settled ⌝

#temporal_check { epoch := Fin 3 } { init_epoch := 0 }

prove_temporal_by [eventually_settled]
  tclear hInv
  tintro hwf
  tsuffices hleadsto :
    ⌜fun st => (veil_term% not_settled) st⌝ ↝ ⌜fun st => (veil_term% is_settled) st⌝ by
    tunfold leads_to at hleadsto
    thave himp := always_weaken hleadsto
    tapply himp
    tclear *- hInit
    unveil_temporal
    grind
  tclear hInit
  trevert hNext hwf ; trewrite [← Lentil.and_imp]
  tapply wf1_original
  tsplit_ands
  all_goals tmonotone ; unveil_temporal ; grind

run_meta do
  for name in #[``ic3_safe, ``eventually_settled._proof] do
    let axioms ← Lean.collectAxioms name
    for ax in axioms do
      unless [``propext, ``Classical.choice, ``Quot.sound].contains ax do
        throwError "unexpected axiom in {name}: {ax}"

end SmokeEpoch
