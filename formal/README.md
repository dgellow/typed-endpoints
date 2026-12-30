# Formal Essence of `@dgellow/typed-endpoints` (Lean 4 + Veil 2.0)

This directory formalizes the mathematical essence of `@dgellow/typed-endpoints`
as three orthogonal, kernel-verified cores plus an executable native oracle
(`te-oracle`), pinned to `leanprover/lean4:v4.36.0` and `verse-lab/veil`.

## Architecture

1. **`TypedEndpoints/WireCore/`** (Pure computable Lean 4)
   - `Ty.lean`: Static-`$ref` P-time type universe (including inline `.tuple`
     value types), 3-state `Presence` (`absent` / `null` / `present`), IEEE-754
     `Int53` cross-host fidelity + `unsafeU64` corruption counterexample, and
     certificate-checked `WellFoundedLayout` (Tarjan/Kahn layout ranking &
     `Box<T>` cycle-breaking for both records and tuples).
   - `Canonizer.lean`: 3-valued AOT fast-path evaluation (`accept` / `reject` /
     `fallback`) proved sound against the reference canonizer, plus a
     machine-checked counterexample proving 2-valued union fast-paths silently
     pick wrong branches.
   - `QueryEvolution.lean`: Structural query selection preservation,
     duplicate-field selection soundness (`mergeSelectItems`), union tag-drop
     counterexample, and rolling-upgrade `omit_if_default` safety (+
     `dryRun: true` silent-strip counterexample).

2. **`TypedEndpoints/ContractCore/`** (Pure computable Lean 4)
   - `Trust.lean`: Unified private-constructor `Witness` (`Capability` +
     `TransitionProof`), Zero Body-Read Stage-1 Non-Interference, endorsement
     ordering, and Stage-3 existence-oracle (`403`/`404`) non-interference +
     leaky counterexample.
   - `ResourceLens.lean`: Monadic Quotient Lenses over non-commutative
     `StateT Log (Except Refusal)` with verified composition (`composeMQL`),
     `PATCH` delta lenses, and 3 explicit counterexamples (effectful `GET`,
     missing congruence, mismatched middle equivalence).
   - `Protocol.lean`: 2-party label-dependent protocol automaton with linear
     `singleUse` obligations, `(CommitKey × Op)`-keyed Idempotent Commit Ledger
     replay (rejecting cross-op key reuse), and deterministic abandonment
     cleanup.

3. **`TypedEndpoints/EngineCore/`** (Veil 2.0 + Lean Kernel Refinement)
   - `BasisEngineBuggy.lean` & `BasisEngineFixed.lean`: Mechanical reproduction
     of all 4 `src/protocol/server.ts` flaws (ABA stale-fact resurrection,
     concurrent `A → B → A` drift bypass, delayed epoch-1 clobber, unfenced
     `TransitionProof`) and the certified epoch-stamped + compensating fix
     (`#updr certify`, Lace `#model_check`, Lasso `#temporal_check`).
   - `DuplexBuggy.lean` & `DuplexFixed.lean`: Mechanical reproduction of tail
     priority-eviction `4005` livelock and the certified `replay_sync` barrier
     fix (312 kernel-verified VCs with `veil.smt.trust false`, Lace
     `#model_check`, Lasso `#temporal_check`, and infinite-state Lentil `WF1`
     liveness proof).
   - `Refinement.lean`: Connects BOTH `EngineCore` machines directly to
     `ContractCore` via unbounded reachability theorems
     (`basisEngine_refines_witness_and_obligations`,
     `duplex_reachable_invariants`, `duplex_reachable_refines_channel`) and runs
     a repository-wide `Lean.collectAxioms` audit across all 37 headline
     theorems (transitively covering all 312 `DuplexFixed` VCs +
     `BasisEngineFixed.ic3_safe`; `propext`, `Classical.choice`, `Quot.sound`
     only; zero `sorryAx`, zero trusted SMT axioms).

4. **`TypedEndpoints/KernelIR/`** (Verified First-Order Kernel IR & Multi-Target
   Emitters)
   - `Syntax.lean`, `Check.lean`, `Eval.lean`, `EvalLemmas.lean`, `Json.lean`:
     Total, non-recursive first-order IR with saturating IEEE-754 `Int53`
     arithmetic, compile-time static checking (`checkModule` enforcing strict
     typing, topological calls, canonical struct field order, and exhaustive
     matches), compositional evaluator lemmas, and canonical JSON codecs.
   - `Normalize.lean`, `EmitTS.lean`, `EmitRust.lean`, `EmitPython.lean`:
     Scope-preserving lowering + zero-dependency emitters producing
     `deno check`/ `deno lint`, `clippy::pedantic`, and `ruff check`
     (`ALL`)/`pyright --strict` clean kernels with zero lint suppressions and
     zero Lean/WASM runtime on user machines (code formatting is left to target
     formatters, with generated kernels excluded from formatter checks).

5. **`TypedEndpoints/Kernels/`** (Verified Executable Kernels)
   - `BasisKernelSpec.lean`, `BasisKernelIR.lean`, `BasisKernelProofs.lean`:
     Pure Lean specification, statically checked `KernelIR` module
     (`basisModule_valid`), universal bit-exact IR-to-spec equivalence proofs
     across all 13 exported functions, single-step `BasisEngineFixed`
     (`epoch := Nat`, `init_epoch := 0`) and `ContractCore.Protocol` refinement
     proofs (Theorems 13a–13j, including fail-closed linear obligation
     consumption and end-to-end fence→commit bound-revocation epoch bumping),
     multi-step inductive reachability proofs directly over all 6 concrete
     `BasisKernelSpec` lifecycle reducers (Theorems 14a–14d: global safety
     invariant preservation, epoch/revision monotonicity, reachable fence
     soundness, and permanent post-abandonment worker fencing), plus a
     28-theorem `Lean.collectAxioms` gate (`propext`, `Classical.choice`,
     `Quot.sound` only). Emitted to `src/protocol/server/kernel_generated.ts`,
     `e2e_tests/rust/src/basis_kernel_generated.rs`, and
     `e2e_tests/python/basis_kernel_generated.py`.

   - `DuplexKernelSpec.lean`, `DuplexKernelIR.lean`, `DuplexKernelProofs.lean`:
     Pure Lean specification, statically checked `KernelIR` module
     (`duplexModule_valid`), universal bit-exact IR-to-spec equivalence proofs
     across all 11 public functions (plus internal helpers), protocol safety
     proofs (`negotiateVersion_sound`, `inbound_gate_sound_and_complete`,
     `outbound_gate_allow_complete`, `outbound_gate_strip_sound` refining
     `WireCore.QueryEvolution`, bounded-capacity & terminal-preserving priority
     replay eviction, monotonic server stream frame ordering, `replay_sync` &
     legacy tail-eviction guards, event-loop stall deferral & eviction guard),
     and granular non-atomic multi-step inductive reachability
     (`duplexTrace_sound` refining `DuplexFixed`), audited via a 27-theorem
     `Lean.collectAxioms` gate (`propext`, `Classical.choice`, `Quot.sound`
     only). Emitted to `src/protocol/duplex/kernel_generated.ts`,
     `e2e_tests/rust/src/duplex_kernel_generated.rs`, and
     `e2e_tests/python/duplex_kernel_generated.py`.

6. **`TypedEndpoints/OracleCLI.lean`** (`te-oracle`)
   - Compiled native binary providing `--self-test` (including a `KernelIR`
     compiler regression suite), `audit-duplex` (auditing live
     `generateDuplexContract()` JSON against `WireCore`), `audit-contract`
     (auditing live HTTP `generateContract()` JSON Schema 2020-12 artifacts for
     envelope/route validity, finite-value inhabitance vs certified
     `Box<T>`-boxed `WellFoundedLayout` across `$defs` and `prefixItems` tuples,
     unresolved/invalid `$ref`s, and recursive `Int53` `u64`/`i64` width
     hazards), `gen-kernel [--check]` (multi-target `basis`/`duplex` kernel
     codegen & drift check, plus live `deno check`/ `deno lint` & execution of
     the `compiler-regression` module in `./scripts/test-formal`), and
     `eval-kernel` (NDJSON reference evaluator for 4-way Lean ↔ TS ↔ Rust ↔
     Python DRT).

## Running Verification

```bash
./scripts/test-formal
```

## References

Machine-readable BibTeX entries for all cited works are maintained in
[REFERENCES.bib](./REFERENCES.bib).

### `WireCore` — Schemas, Complexity & Portable Wire Semantics

- Lyes Attouche, Mohamed-Amine Baazizi, Dario Colazzo, Giorgio Ghelli, Carlo
  Sartiani, and Stefanie Scherzinger (2024). _Validation of Modern JSON Schema:
  Formalization and Complexity_. POPL 2024 (PACMPL 8, Art. 49).
  [doi:10.1145/3632891](https://doi.org/10.1145/3632891) ·
  [arXiv:2307.10034](https://arxiv.org/abs/2307.10034). _(Grounds closing
  `WireCore.Ty` under static equirecursive `$ref` + ordered check programs to
  stay inside **P**, avoiding PSPACE-complete `$dynamicRef`.)_

### `ContractCore` — Trust, Resource Lenses & Protocols

- J. Nathan Foster, Alexandre Pilkiewicz, and Benjamin C. Pierce (2008).
  _Quotient Lenses_. ICFP 2008, pp. 383–396.
  [doi:10.1145/1411203.1411257](https://doi.org/10.1145/1411203.1411257).
  _(Grounds `ContractCore.ResourceLens` and `put-equiv` in `src/core/laws.ts`:
  quotient equivalences for ignored/derived fields, schema canonizers, the 3
  congruence laws, and the middle-equivalence composition requirement.)_
- Faris Abou-Saleh, James Cheney, Jeremy Gibbons, James McKinna, and Perdita
  Stevens (2016). _Reflections on Monadic Lenses_. LNCS 9600, Springer.
  [arXiv:1601.02484](https://arxiv.org/abs/1601.02484). _(Grounds keeping `GET`
  pure up to quotient while `PUT`/`CREATE` live in a non-commutative
  refusal+state monad, enabling composition across arbitrary monads without
  effectful-`GET` breakage.)_
- Peter Thiemann and Vasco T. Vasconcelos (2020). _Label-Dependent Session
  Types_. POPL 2020 (PACMPL 4, Art. 67).
  [doi:10.1145/3371135](https://doi.org/10.1145/3371135) ·
  [arXiv:1911.00705](https://arxiv.org/abs/1911.00705). _(Grounds
  `ContractCore.Protocol`: separating unrestricted `un` wire indices from linear
  `lin` session/obligation handles.)_
- Andrew K. Hirsch, Pedro H. Azevedo de Amorim, Ethan Cecchetti, Ross Tate, and
  Owen Arden (2020). _First-Order Logic for Flow-Limited Authorization_.
  [arXiv:2001.10630](https://arxiv.org/abs/2001.10630). _(Grounds
  `ContractCore.Trust`: parsing as integrity endorsement and relational
  non-interference across Stage-1 `401`/`400` and Stage-3 `403`/`404` refusal
  boundaries.)_

### `EngineCore` & Verification Tooling

- George Pîrlea, Vladimir Gladshtein, Elad Kinsbruner, Qiyuan Zhao, and Ilya
  Sergey (2025). _Veil: A Framework for Automated and Interactive Verification
  of Transition Systems_. CAV 2025.
  [github.com/verse-lab/veil](https://github.com/verse-lab/veil). _(Verification
  framework powering `BasisEngine{Buggy,Fixed}` and `Duplex{Buggy,Fixed}`: Lace
  `#model_check`, Lasso `#temporal_check`, `#updr certify`, kernel-reconstructed
  `#check_invariants` / `#gen_theorems`, and Lentil `WF1` proofs; Veil's
  `Examples/AWS` split-phase DNS race directly inspired our `BasisEngine` TOCTOU
  formalization.)_
- Oded Padon, Jochen Hoenicke, Kenneth L. McMillan, Andreas Podelski, Mooly
  Sagiv, and Sharon Shoham (2021). _Temporal Prophecy for Proving Temporal
  Properties of Infinite-State Systems_. Formal Methods in System Design
  (expanded version of FMCAD 2018).
  [arXiv:2106.00966](https://arxiv.org/abs/2106.00966). _(Background on
  infinite-state liveness verification over stratified first-order transition
  systems with `TotalOrder` abstractions.)_

### Categorical & Interactive Systems Foundations

- André Videla (2024). _Container Morphisms for Composable Interactive Systems_.
  [arXiv:2407.16713](https://arxiv.org/abs/2407.16713). _(Directly informs
  request-response container polarity `Req ⊲ Res` and sequential client plans in
  `src/protocol/types.ts` and `src/protocol/plan.ts`.)_
- Nelson Niu and David I. Spivak (2024). _Polynomial Functors: A Mathematical
  Theory of Interaction_. [arXiv:2312.00990](https://arxiv.org/abs/2312.00990).
  _(Stateful server polarity `State/Obs ⊲ Input`, polynomial comonoids as
  protocol categories, and Remark 4.20 on interface-visible state transitions.)_
- David I. Spivak (2022). _Generalized Lens Categories via Functors
  $\mathcal{C}^{\mathrm{op}} \to \mathbf{Cat}$_.
  [arXiv:1908.02202](https://arxiv.org/abs/1908.02202). _(Non-Cartesian monoidal
  lenses explaining why linear handles cannot be freely duplicated across
  lenses.)_
- Michele De Pascalis, Tarmo Uustalu, and Niccolò Veltri (2025). _Monoid
  Structures on Indexed Containers_. LSFA 2025 / EPTCS 430.
  [arXiv:2509.25879](https://arxiv.org/abs/2509.25879). _(Unifies stateless
  containers and mode-indexed stateful protocol automata.)_
- Andrew K. Hirsch and Deepak Garg (2022). _Pirouette: Higher-Order Typed
  Functional Choreographies_. POPL 2022 (PACMPL 6, Art. 23).
  [doi:10.1145/3498684](https://doi.org/10.1145/3498684) ·
  [arXiv:2111.03484](https://arxiv.org/abs/2111.03484). _(Motivates separating a
  portable local predicate/message language from protocol choreography so
  endpoint projection works across target languages.)_
- Li-yao Xia, Yannick Zakowski, Paul He, Chung-Kil Hur, Gregory Malecha,
  Benjamin C. Pierce, and Steve Zdancewic (2020). _Interaction Trees:
  Representing Recursive and Impure Programs in Coq_. POPL 2020 (PACMPL 4, Art.
  51). [doi:10.1145/3371119](https://doi.org/10.1145/3371119) ·
  [arXiv:1906.00046](https://arxiv.org/abs/1906.00046). _(Motivates
  weak-bisimulation trace correspondence between formal models and executable
  conformance tests.)_
