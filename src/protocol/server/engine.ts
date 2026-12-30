/**
 * Async and synchronous store orchestration shells for the server-side
 * concurrent, basis-fenced protocol engine.
 *
 * Handles store transactions, live-basis observation, user
 * `effect`/`compensate`/`apply` callbacks, and delegates state-transition
 * decisions to the verified `BasisKernel` via `./marshal.ts`.
 *
 * @module
 */

import {
  InvalidRequestError,
  InvalidResponseError,
  StepRefusedError,
  UnknownStepError,
} from "../errors.ts";
import {
  active_fact_names,
  evaluate_capture,
  evaluate_create,
  evaluate_fence_apply,
  evaluate_restore_in_flight,
  type FactSpecInput,
  INITIAL_EPOCH,
  lookup_ledger,
} from "./kernel_generated.ts";
import { createServerProtocolCodec, isPromiseLike } from "./marshal.ts";
import {
  type AbandonResult,
  type CapturedSnapshot,
  ProtocolConflictError,
  type ProtocolRecord,
  type RuntimeTransition,
  type ServerProtocolDef,
  type ServerProtocolEngine,
  type ServerProtocolEngineOptions,
  type ServerProtocolStore,
  type SyncServerProtocolStore,
  type TransitionMutation,
  type TransitionOutput,
} from "./types.ts";

/**
 * Create a concurrent, basis-fenced server protocol engine backed by `store`.
 */
export function createServerProtocolEngine<
  TProtocolName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TTransitions extends Record<
    string,
    { readonly kind: "create" | "transition" }
  >,
>(
  protocol: ServerProtocolDef<
    TProtocolName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TTransitions
  >,
  store: ServerProtocolStore<TKey, TPhase, TBasis, TFacts>,
  options: ServerProtocolEngineOptions = {},
): ServerProtocolEngine<
  TProtocolName,
  TKey,
  TPhase,
  TBasis,
  TFacts,
  TTransitions
> {
  const now = options.now ?? (() => new Date().toISOString());
  const maxLedgerEntries = options.maxLedgerEntries ?? null;
  if (
    maxLedgerEntries !== null &&
    (!Number.isSafeInteger(maxLedgerEntries) || maxLedgerEntries < 1)
  ) {
    throw new RangeError(
      `maxLedgerEntries must be a positive safe integer, got ${
        String(maxLedgerEntries)
      }`,
    );
  }

  const codec = createServerProtocolCodec(protocol, now, maxLedgerEntries);

  const runCompensation = async (
    transition: RuntimeTransition<TPhase, TBasis, TFacts>,
    stepName: string,
    args: Record<string, unknown>,
    originalError: unknown,
  ): Promise<never> => {
    if (transition.effect && transition.compensate) {
      try {
        await transition.compensate({ ...args, error: originalError });
      } catch (compensationError) {
        throw new Error(
          `Compensation for "${protocol.name}.${stepName}" failed after transition abort`,
          { cause: { originalError, compensationError } },
        );
      }
    }
    throw originalError;
  };

  const runReplayCompensation = async (
    transition: RuntimeTransition<TPhase, TBasis, TFacts>,
    stepName: string,
    key: TKey,
    args: Record<string, unknown>,
  ): Promise<void> => {
    if (transition.effect && transition.compensate) {
      const replayErr = new ProtocolConflictError(
        `Concurrent idempotent replay for "${stepName}" on "${key}"`,
        protocol.name,
        stepName,
        "idempotency_conflict",
      );
      try {
        await transition.compensate({ ...args, error: replayErr });
      } catch (compensationError) {
        throw new Error(
          `Compensation for "${protocol.name}.${stepName}" failed after concurrent idempotent replay`,
          { cause: { originalError: replayErr, compensationError } },
        );
      }
    }
  };

  return {
    protocol,
    activeFactsOf: codec.activeFactsOf,

    verifyProof(step, proof) {
      const mint = codec.proofMints.get(step);
      if (!mint) {
        throw new UnknownStepError(protocol.name, step);
      }
      return mint.verify(proof) as typeof proof;
    },

    async abandon(key, terminalPhase) {
      return await store.transact<AbandonResult>(
        key,
        (current) => codec.applyAbandon(current, terminalPhase),
      );
    },

    abandonSync(key, terminalPhase) {
      if (!store.transactSync) {
        throw new TypeError(
          `Protocol "${protocol.name}" store does not support synchronous abandonSync (missing transactSync)`,
        );
      }
      return store.transactSync<AbandonResult>(
        key,
        (current) => codec.applyAbandon(current, terminalPhase),
      );
    },

    async execute(stepName, key, rawInput, ...tailArgs) {
      const rawTransition = protocol.transitions[stepName];
      if (!rawTransition) {
        throw new UnknownStepError(protocol.name, stepName);
      }
      const transition = rawTransition as unknown as RuntimeTransition<
        TPhase,
        TBasis,
        TFacts
      >;
      const parsedInputRes = transition.request.safeParse(rawInput);
      if (!parsedInputRes.success) {
        throw new InvalidRequestError(
          `Invalid input for "${stepName}": ${parsedInputRes.error.message}`,
          protocol.name,
          stepName,
          parsedInputRes.error.issues,
        );
      }
      const parsedInput = parsedInputRes.data;
      const { capability, commitKey } = codec.parseExecArgs(
        transition,
        tailArgs,
      );
      const mint = codec.proofMints.get(stepName)!;
      const driftPolicy = transition.abortOnExternalBasisDrift
        ? "AbortOnDrift"
        : "AllowDrift";

      // -----------------------------------------------------------------------
      // Case 1: Initial creation transition
      // -----------------------------------------------------------------------
      if (transition.kind === "create") {
        type CreatePrecheck =
          | { readonly kind: "proceed" }
          | { readonly kind: "replay"; readonly response: unknown };

        const precheck = await store.transact<CreatePrecheck>(
          key,
          (existing) => {
            if (existing !== null) {
              const lk = lookup_ledger({
                ledger: codec.projectLedger(existing),
                commit_key: commitKey,
                step_name: stepName,
              });
              if (lk.status === "Replay" && commitKey !== null) {
                return {
                  record: existing,
                  result: {
                    kind: "replay",
                    response: codec.findSavedLedgerResponse(
                      existing,
                      commitKey,
                    ),
                  },
                };
              }
              if (lk.status === "OpMismatch" && commitKey !== null) {
                throw codec.idempotencyMismatchError(
                  stepName,
                  key,
                  commitKey,
                  lk.matched_step,
                );
              }
              throw new ProtocolConflictError(
                `Entity "${key}" already exists in protocol "${protocol.name}"`,
                protocol.name,
                stepName,
                "entity_exists",
              );
            }
            if (transition.when) {
              const refusal = transition.when({
                key,
                input: parsedInput,
                capability,
              });
              if (refusal !== null) {
                throw new StepRefusedError(
                  `Transition "${stepName}" refused: ${refusal}`,
                  protocol.name,
                  stepName,
                  stepName,
                );
              }
            }
            return { record: existing, result: { kind: "proceed" } };
          },
        );

        if (precheck.kind === "replay") {
          return precheck.response as TransitionOutput<
            TTransitions[typeof stepName]
          >;
        }

        const effectResult = transition.effect
          ? await transition.effect({ key, input: parsedInput, capability })
          : undefined;

        type CreateCommitResult =
          | { readonly kind: "committed"; readonly response: unknown }
          | {
            readonly kind: "replay_and_compensate";
            readonly response: unknown;
          };

        let commitRes: CreateCommitResult;
        try {
          commitRes = await store.transact<CreateCommitResult>(
            key,
            async (existing) => {
              if (existing !== null) {
                const evalExisting = evaluate_create({
                  existing: codec.projectRecord(existing),
                  step_name: stepName,
                  commit_key: commitKey,
                  max_ledger_entries: maxLedgerEntries,
                  when_refusal: null,
                  created_phase: "",
                  created_basis_id: "",
                  minted_basis_id: null,
                  initial_facts: [],
                  initial_open_obls: [],
                });
                if (
                  evalExisting.kind === "ReplayLedger" && commitKey !== null
                ) {
                  return {
                    record: existing,
                    result: {
                      kind: "replay_and_compensate",
                      response: codec.findSavedLedgerResponse(
                        existing,
                        commitKey,
                      ),
                    },
                  };
                }
                if (
                  evalExisting.kind === "ConflictIdempotencyMismatch" &&
                  commitKey !== null
                ) {
                  throw codec.idempotencyMismatchError(
                    stepName,
                    key,
                    commitKey,
                    evalExisting.matched_step,
                  );
                }
                throw new ProtocolConflictError(
                  `Entity "${key}" was concurrently created`,
                  protocol.name,
                  stepName,
                  "entity_exists",
                );
              }

              let mintedBasisId: string | null = null;
              const created = await transition.create!({
                key,
                input: parsedInput,
                capability,
                effectResult,
                mintProof: (basis: TBasis) => {
                  const bId = protocol.basisId(basis);
                  mintedBasisId = bId;
                  return mint.mint({
                    protocol: protocol.name,
                    step: stepName,
                    key,
                    basis,
                    basisId: bId,
                    basisEpoch: INITIAL_EPOCH,
                    verifiedFacts: [],
                    verifiedFactSet: {},
                  });
                },
              });
              const { record, response } = codec.finalizeCreateCommit({
                stepName,
                commitKey,
                transition,
                created,
                mintedBasisId,
              });
              return {
                record,
                result: { kind: "committed", response },
              };
            },
          );
        } catch (createErr) {
          return await runCompensation(
            transition,
            stepName,
            { key, input: parsedInput, capability, effectResult },
            createErr,
          );
        }

        if (commitRes.kind === "replay_and_compensate") {
          await runReplayCompensation(
            transition,
            stepName,
            key,
            { key, input: parsedInput, capability, effectResult },
          );
        }
        return commitRes.response as TransitionOutput<
          TTransitions[typeof stepName]
        >;
      }

      // -----------------------------------------------------------------------
      // Case 2: Existing-record 3-stage transition (`capture -> effect -> apply`)
      // -----------------------------------------------------------------------
      const allowedPhases = transition.allowedPhases ?? [];
      const requiredFacts = transition.requires ?? [];
      const observer = store.observeLiveBasis ?? store.observeLiveBasisSync;

      let preInFlightPhase: TPhase | null = null;
      let inFlightRevision: number | null = null;
      type CaptureOutcome =
        | {
          readonly kind: "captured";
          readonly captured: CapturedSnapshot<
            TKey,
            TPhase,
            TBasis,
            TFacts,
            never
          >;
        }
        | { readonly kind: "replay"; readonly response: unknown }
        | { readonly kind: "error"; readonly error: unknown };

      const captureOutcome = await store.transact<CaptureOutcome>(
        key,
        async (existing) => {
          // Check idempotency ledger BEFORE calling `observer` so retries of
          // terminal commits replay cleanly even if external state is gone.
          if (existing !== null && commitKey !== null) {
            const preLk = lookup_ledger({
              ledger: codec.projectLedger(existing),
              commit_key: commitKey,
              step_name: stepName,
            });
            if (preLk.status === "Replay") {
              return {
                record: existing,
                result: {
                  kind: "replay",
                  response: codec.findSavedLedgerResponse(existing, commitKey),
                },
              };
            }
            if (preLk.status === "OpMismatch") {
              return {
                record: existing,
                result: {
                  kind: "error",
                  error: codec.idempotencyMismatchError(
                    stepName,
                    key,
                    commitKey,
                    preLk.matched_step,
                  ),
                },
              };
            }
          }

          let observedBasis: TBasis | undefined;
          let observedBasisId: string | null = null;
          if (existing !== null && observer) {
            observedBasis = await observer(key, existing);
            observedBasisId = protocol.basisId(observedBasis);
          }

          const capOut = evaluate_capture({
            existing: existing ? codec.projectRecord(existing) : null,
            step_name: stepName,
            commit_key: commitKey,
            observed_basis_id: observedBasisId,
            drift_policy: driftPolicy,
            allowed_phases: allowedPhases,
            required_facts: requiredFacts,
            in_flight_phase: transition.inFlightPhase ?? null,
          });

          const resolved = codec.resolveCaptureDecision({
            capOut,
            existing,
            observedBasis,
            key,
            stepName,
            commitKey,
            allowedPhases,
            transition,
            parsedInput,
            capability,
          });
          if (resolved.kind === "captured") {
            preInFlightPhase = resolved.preInFlightPhase;
            inFlightRevision = resolved.inFlightRevision;
            return {
              record: resolved.record,
              result: { kind: "captured", captured: resolved.captured },
            };
          }
          if (resolved.kind === "replay") {
            return {
              record: resolved.record,
              result: { kind: "replay", response: resolved.response },
            };
          }
          return {
            record: resolved.record,
            result: { kind: "error", error: resolved.error },
          };
        },
      );

      if (captureOutcome.kind === "replay") {
        return captureOutcome.response as TransitionOutput<
          TTransitions[typeof stepName]
        >;
      }
      if (captureOutcome.kind === "error") {
        throw captureOutcome.error;
      }
      const captured = captureOutcome.captured;

      const restoreInFlightPhaseOnAbort = async () => {
        if (
          !transition.inFlightPhase ||
          preInFlightPhase === null ||
          inFlightRevision === null
        ) return;
        await store.transact(key, async (cur) => {
          let observedBasis: TBasis | undefined;
          let observedBasisId: string | null = null;
          if (
            cur !== null &&
            observer &&
            cur.phase === transition.inFlightPhase &&
            cur.revision === inFlightRevision
          ) {
            observedBasis = await observer(key, cur);
            observedBasisId = protocol.basisId(observedBasis);
          }
          const restOut = evaluate_restore_in_flight({
            current: cur ? codec.projectRecord(cur) : null,
            in_flight_phase: transition.inFlightPhase ?? null,
            pre_in_flight_phase: preInFlightPhase,
            in_flight_revision: inFlightRevision,
            observed_basis_id: observedBasisId,
          });
          if (!restOut.restored || restOut.next_state === null || !cur) {
            return { record: cur, result: undefined };
          }
          const restoredRec = codec.hydrateRecord(restOut.next_state, {
            recordBasis: observedBasis !== undefined
              ? observedBasis
              : cur.basis,
            existingFacts: cur.facts,
            ledgerResponses: codec.ledgerResponseMap(cur),
            preserveEmptyLedger: cur.ledger !== undefined,
            preserveEmptyObls: cur.openObls !== undefined,
          });
          return { record: restoredRec, result: undefined };
        });
      };

      let effectResult: unknown;
      try {
        effectResult = transition.effect
          ? await transition.effect({
            captured,
            input: parsedInput,
            capability,
          })
          : undefined;
      } catch (effectError) {
        await restoreInFlightPhaseOnAbort();
        throw effectError;
      }

      type ApplyOutcome =
        | { readonly kind: "committed"; readonly response: unknown }
        | {
          readonly kind: "replay_and_compensate";
          readonly response: unknown;
        }
        | { readonly kind: "error"; readonly error: unknown };

      let applyOutcome: ApplyOutcome;
      try {
        applyOutcome = await store.transact<ApplyOutcome>(
          key,
          async (existing) => {
            const existingState = existing
              ? codec.projectRecord(existing)
              : null;
            const existingLedgerResponses = codec.ledgerResponseMap(existing);
            const preLookup = existingState !== null
              ? lookup_ledger({
                ledger: existingState.ledger,
                commit_key: commitKey,
                step_name: stepName,
              })
              : null;
            const storeDrifted = existingState !== null &&
              (existingState.basis_id !== captured.basisId ||
                existingState.basis_epoch !== captured.basisEpoch);

            let projectedBasis: TBasis | undefined;
            let projectedBasisId: string | null = null;
            let projectedRenewedFacts: readonly string[] = [];
            let projectedRenewedValues: ReadonlyMap<string, unknown> =
              new Map();
            let projectedSetSpecs: readonly FactSpecInput[] = [];
            let projectedSetValues: ReadonlyMap<string, unknown> = new Map();

            const shouldSkipCallbacks = existing === null ||
              existingState === null ||
              preLookup?.status !== "Absent" ||
              (driftPolicy === "AbortOnDrift" && storeDrifted);

            if (!shouldSkipCallbacks && transition.rebasedBasisFromEffect) {
              const projected = transition.rebasedBasisFromEffect({
                captured,
                effectResult,
              });
              if (projected) {
                projectedBasis = projected.basis;
                projectedBasisId = protocol.basisId(projected.basis);
                if (
                  projected.allowFactRenewal &&
                  projected.allowFactRenewal.length > 0
                ) {
                  const activeOnExisting = active_fact_names({
                    basis_id: existingState.basis_id,
                    basis_epoch: existingState.basis_epoch,
                    facts: existingState.facts,
                  });
                  const allowSet = new Set(
                    projected.allowFactRenewal as readonly string[],
                  );
                  const eligible = activeOnExisting.filter((fn) => {
                    const spec = protocol.facts[fn as keyof TFacts & string];
                    return (spec?.boundToBasis ?? true) && allowSet.has(fn);
                  });
                  const ren = codec.evaluateRenewals(
                    existing,
                    eligible,
                    projected.basis,
                    projectedBasisId,
                  );
                  projectedRenewedFacts = ren.renewedFacts;
                  projectedRenewedValues = ren.renewedValues;
                }
                const parsedProjSet = codec.parseSetFacts(projected.setFacts);
                projectedSetSpecs = parsedProjSet.specs;
                projectedSetValues = parsedProjSet.values;
              }
            }

            const baseFenceInput = {
              existing: existingState,
              step_name: stepName,
              commit_key: commitKey,
              captured_basis_id: captured.basisId,
              captured_basis_epoch: captured.basisEpoch,
              in_flight_phase: transition.inFlightPhase ?? null,
              pre_in_flight_phase: preInFlightPhase,
              in_flight_revision: inFlightRevision,
              drift_policy: driftPolicy,
              allowed_phases: allowedPhases,
              required_facts: requiredFacts,
              projected_basis_id: projectedBasisId,
              projected_renewed_facts: projectedRenewedFacts,
              projected_set_facts: projectedSetSpecs,
            } as const;

            const preFence = evaluate_fence_apply({
              ...baseFenceInput,
              observed_basis_id: null,
            });

            let fenceOut = preFence;
            let observedBasis: TBasis | undefined;
            if (
              !shouldSkipCallbacks &&
              existing !== null &&
              observer &&
              preFence.pre_sync_state
            ) {
              const preSyncForObserver = codec.hydrateRecord(
                preFence.pre_sync_state,
                {
                  recordBasis: projectedBasis ?? existing.basis,
                  existingFacts: existing.facts,
                  nextBasis: projectedBasis ?? existing.basis,
                  renewedValues: projectedRenewedValues,
                  setValues: projectedSetValues,
                  ledgerResponses: existingLedgerResponses,
                  preserveEmptyLedger: existing.ledger !== undefined,
                  preserveEmptyObls: existing.openObls !== undefined,
                },
              );
              observedBasis = await observer(key, preSyncForObserver);
              const observedBasisId = protocol.basisId(observedBasis);
              if (observedBasisId !== preFence.pre_sync_state.basis_id) {
                fenceOut = evaluate_fence_apply({
                  ...baseFenceInput,
                  observed_basis_id: observedBasisId,
                });
              }
            }

            const abortRecord = (): ProtocolRecord<TPhase, TBasis, TFacts> =>
              codec.hydrateRecord(fenceOut.abort_state!, {
                recordBasis: fenceOut.drifted
                  ? observedBasis!
                  : existing!.basis,
                existingFacts: existing!.facts,
                ledgerResponses: existingLedgerResponses,
                preserveEmptyLedger: existing!.ledger !== undefined,
                preserveEmptyObls: existing!.openObls !== undefined,
              });

            switch (fenceOut.kind) {
              case "MissingEntity":
                return {
                  record: null,
                  result: {
                    kind: "error",
                    error: new ProtocolConflictError(
                      `Entity "${key}" disappeared while "${stepName}" was in flight`,
                      protocol.name,
                      stepName,
                      "entity_missing",
                    ),
                  },
                };
              case "ReplayAndCompensate":
                return {
                  record: existing!,
                  result: {
                    kind: "replay_and_compensate",
                    response: codec.findSavedLedgerResponse(
                      existing!,
                      commitKey!,
                    ),
                  },
                };
              case "ConflictIdempotencyMismatch":
                return {
                  record: abortRecord(),
                  result: {
                    kind: "error",
                    error: codec.idempotencyMismatchError(
                      stepName,
                      key,
                      commitKey!,
                      fenceOut.matched_step,
                    ),
                  },
                };
              case "ConflictBasisChanged": {
                const liveState = fenceOut.working_state!;
                const expBid = fenceOut.did_speculative_projection
                  ? fenceOut.pre_sync_state!.basis_id
                  : captured.basisId;
                const expEpoch = fenceOut.did_speculative_projection
                  ? fenceOut.pre_sync_state!.basis_epoch
                  : captured.basisEpoch;
                return {
                  record: abortRecord(),
                  result: {
                    kind: "error",
                    error: new ProtocolConflictError(
                      `Basis of "${key}" changed concurrently during "${stepName}" (expected "${expBid}"@e${expEpoch}, live "${liveState.basis_id}"@e${liveState.basis_epoch})`,
                      protocol.name,
                      stepName,
                      "basis_changed",
                    ),
                  },
                };
              }
              case "ConflictInvalidPhase":
                return {
                  record: abortRecord(),
                  result: {
                    kind: "error",
                    error: new ProtocolConflictError(
                      `Transition "${stepName}" is not allowed while in phase "${
                        fenceOut.working_state!.phase
                      }" (allowed: ${allowedPhases.join(", ")})`,
                      protocol.name,
                      stepName,
                      "invalid_phase",
                    ),
                  },
                };
              case "MissingFact":
                return {
                  record: abortRecord(),
                  result: {
                    kind: "error",
                    error: codec.missingFactError(
                      stepName,
                      fenceOut.working_state!.basis_id,
                      fenceOut.missing_fact!,
                      fenceOut.missing_fact_stale_basis,
                    ),
                  },
                };
              case "ReadyToApply": {
                const liveExisting = existing!;
                const preSyncRec = codec.hydrateRecord(
                  fenceOut.pre_sync_state!,
                  {
                    recordBasis: projectedBasis ?? liveExisting.basis,
                    existingFacts: liveExisting.facts,
                    nextBasis: projectedBasis ?? liveExisting.basis,
                    renewedValues: projectedRenewedValues,
                    setValues: projectedSetValues,
                    ledgerResponses: existingLedgerResponses,
                    preserveEmptyLedger: liveExisting.ledger !== undefined,
                    preserveEmptyObls: liveExisting.openObls !== undefined,
                  },
                );
                const workingRec = fenceOut.drifted
                  ? codec.hydrateRecord(fenceOut.working_state!, {
                    recordBasis: observedBasis!,
                    existingFacts: preSyncRec.facts,
                    ledgerResponses: existingLedgerResponses,
                    preserveEmptyLedger: liveExisting.ledger !== undefined,
                    preserveEmptyObls: liveExisting.openObls !== undefined,
                  })
                  : observedBasis !== undefined
                  ? { ...preSyncRec, basis: observedBasis }
                  : preSyncRec;

                const liveSnapshot = codec.buildSnapshot(key, workingRec);
                if (transition.when) {
                  const refusal = transition.when({
                    snapshot: liveSnapshot,
                    input: parsedInput,
                    capability,
                  });
                  if (refusal !== null) {
                    return {
                      record: abortRecord(),
                      result: {
                        kind: "error",
                        error: new StepRefusedError(
                          `Transition "${stepName}" refused: ${refusal}`,
                          protocol.name,
                          stepName,
                          stepName,
                        ),
                      },
                    };
                  }
                }

                const reqFacts = [...requiredFacts];
                const proof = mint.mint({
                  protocol: protocol.name,
                  step: stepName,
                  key,
                  basis: workingRec.basis,
                  basisId: workingRec.basisId,
                  basisEpoch: codec.epochOf(workingRec),
                  verifiedFacts: reqFacts,
                  verifiedFactSet: Object.fromEntries(
                    reqFacts.map((f) => [f, true as const]),
                  ),
                });

                let mutation: TransitionMutation<
                  TPhase,
                  TBasis,
                  TFacts,
                  unknown
                >;
                try {
                  mutation = await transition.apply!({
                    captured,
                    live: liveSnapshot,
                    input: parsedInput,
                    capability,
                    effectResult,
                    proof,
                  });
                } catch (applyErr) {
                  return {
                    record: abortRecord(),
                    result: { kind: "error", error: applyErr },
                  };
                }

                const parsedRes = transition.response.safeParse(
                  mutation.response,
                );
                if (!parsedRes.success) {
                  return {
                    record: abortRecord(),
                    result: {
                      kind: "error",
                      error: new InvalidResponseError(
                        `Invalid response from "${stepName}": ${parsedRes.error.message}`,
                        protocol.name,
                        stepName,
                        parsedRes.error.issues,
                      ),
                    },
                  };
                }

                const committed = codec.finalizeApplyCommit({
                  key,
                  stepName,
                  commitKey,
                  liveExisting,
                  preSyncState: fenceOut.pre_sync_state!,
                  preSyncRec,
                  workingState: fenceOut.working_state!,
                  workingRec,
                  captured,
                  projectedBasisChanged: fenceOut.projected_basis_changed,
                  drifted: fenceOut.drifted,
                  mutation,
                  validatedResponse: parsedRes.data,
                });

                switch (committed.kind) {
                  case "replay":
                    return {
                      record: liveExisting,
                      result: {
                        kind: "replay_and_compensate",
                        response: committed.response,
                      },
                    };
                  case "conflict":
                    return {
                      record: abortRecord(),
                      result: { kind: "error", error: committed.error },
                    };
                  case "committed":
                    return {
                      record: committed.record,
                      result: {
                        kind: "committed",
                        response: committed.response,
                      },
                    };
                }
              }
            }
          },
        );
      } catch (storeErr) {
        try {
          await restoreInFlightPhaseOnAbort();
        } catch {
          // Best-effort phase restore if store itself is unavailable.
        }
        return await runCompensation(
          transition,
          stepName,
          { captured, input: parsedInput, capability, effectResult },
          storeErr,
        );
      }

      if (applyOutcome.kind === "replay_and_compensate") {
        await runReplayCompensation(
          transition,
          stepName,
          key,
          { captured, input: parsedInput, capability, effectResult },
        );
        return applyOutcome.response as TransitionOutput<
          TTransitions[typeof stepName]
        >;
      }
      if (applyOutcome.kind === "error") {
        return await runCompensation(
          transition,
          stepName,
          { captured, input: parsedInput, capability, effectResult },
          applyOutcome.error,
        );
      }
      return applyOutcome.response as TransitionOutput<
        TTransitions[typeof stepName]
      >;
    },

    executeSync(stepName, key, rawInput, ...tailArgs) {
      if (!store.transactSync) {
        throw new TypeError(
          `Protocol "${protocol.name}" store does not support synchronous executeSync (missing transactSync)`,
        );
      }
      const rawTransition = protocol.transitions[stepName];
      if (!rawTransition) {
        throw new UnknownStepError(protocol.name, stepName);
      }
      const transition = rawTransition as unknown as RuntimeTransition<
        TPhase,
        TBasis,
        TFacts
      >;
      if (transition.effect) {
        throw new TypeError(
          `Transition "${stepName}" of protocol "${protocol.name}" declares an effect and cannot be run via executeSync(); use await engine.execute()`,
        );
      }
      const parsedInputRes = transition.request.safeParse(rawInput);
      if (!parsedInputRes.success) {
        throw new InvalidRequestError(
          `Invalid input for "${stepName}": ${parsedInputRes.error.message}`,
          protocol.name,
          stepName,
          parsedInputRes.error.issues,
        );
      }
      const parsedInput = parsedInputRes.data;
      const { capability, commitKey } = codec.parseExecArgs(
        transition,
        tailArgs,
      );
      const mint = codec.proofMints.get(stepName)!;
      const driftPolicy = transition.abortOnExternalBasisDrift
        ? "AbortOnDrift"
        : "AllowDrift";

      if (transition.kind === "create") {
        return store.transactSync(key, (existing) => {
          if (existing !== null) {
            const evalExisting = evaluate_create({
              existing: codec.projectRecord(existing),
              step_name: stepName,
              commit_key: commitKey,
              max_ledger_entries: maxLedgerEntries,
              when_refusal: null,
              created_phase: "",
              created_basis_id: "",
              minted_basis_id: null,
              initial_facts: [],
              initial_open_obls: [],
            });
            if (evalExisting.kind === "ReplayLedger" && commitKey !== null) {
              return {
                record: existing,
                result: codec.findSavedLedgerResponse(
                  existing,
                  commitKey,
                ) as TransitionOutput<TTransitions[typeof stepName]>,
              };
            }
            if (
              evalExisting.kind === "ConflictIdempotencyMismatch" &&
              commitKey !== null
            ) {
              throw codec.idempotencyMismatchError(
                stepName,
                key,
                commitKey,
                evalExisting.matched_step,
              );
            }
            throw new ProtocolConflictError(
              `Entity "${key}" already exists in protocol "${protocol.name}"`,
              protocol.name,
              stepName,
              "entity_exists",
            );
          }
          if (transition.when) {
            const refusal = transition.when({
              key,
              input: parsedInput,
              capability,
            });
            if (refusal !== null) {
              throw new StepRefusedError(
                `Transition "${stepName}" refused: ${refusal}`,
                protocol.name,
                stepName,
                stepName,
              );
            }
          }
          let mintedBasisId: string | null = null;
          const created = transition.create!({
            key,
            input: parsedInput,
            capability,
            effectResult: undefined,
            mintProof: (basis: TBasis) => {
              const bId = protocol.basisId(basis);
              mintedBasisId = bId;
              return mint.mint({
                protocol: protocol.name,
                step: stepName,
                key,
                basis,
                basisId: bId,
                basisEpoch: INITIAL_EPOCH,
                verifiedFacts: [],
                verifiedFactSet: {},
              });
            },
          });
          if (isPromiseLike(created)) {
            throw new TypeError(
              `Transition "${stepName}" of protocol "${protocol.name}" returned a Promise from create() during executeSync()`,
            );
          }
          const { record, response } = codec.finalizeCreateCommit({
            stepName,
            commitKey,
            transition,
            created,
            mintedBasisId,
          });
          return {
            record,
            result: response as TransitionOutput<TTransitions[typeof stepName]>,
          };
        });
      }

      const allowedPhases = transition.allowedPhases ?? [];
      const requiredFacts = transition.requires ?? [];
      const syncObserver = store.observeLiveBasisSync ?? store.observeLiveBasis;

      type SyncOutcome =
        | {
          readonly ok: true;
          readonly data: TransitionOutput<TTransitions[typeof stepName]>;
        }
        | { readonly ok: false; readonly error: unknown };

      const outcome = store.transactSync<SyncOutcome>(key, (existing) => {
        // Check idempotency ledger BEFORE calling `syncObserver` so retries of
        // terminal commits replay cleanly even if external state is gone.
        if (existing !== null && commitKey !== null) {
          const preLk = lookup_ledger({
            ledger: codec.projectLedger(existing),
            commit_key: commitKey,
            step_name: stepName,
          });
          if (preLk.status === "Replay") {
            return {
              record: existing,
              result: {
                ok: true,
                data: codec.findSavedLedgerResponse(
                  existing,
                  commitKey,
                ) as TransitionOutput<TTransitions[typeof stepName]>,
              },
            };
          }
          if (preLk.status === "OpMismatch") {
            return {
              record: existing,
              result: {
                ok: false,
                error: codec.idempotencyMismatchError(
                  stepName,
                  key,
                  commitKey,
                  preLk.matched_step,
                ),
              },
            };
          }
        }
        let observedBasis: TBasis | undefined;
        let observedBasisId: string | null = null;
        if (existing !== null && syncObserver) {
          const observed = syncObserver(key, existing);
          if (isPromiseLike(observed)) {
            throw new TypeError(
              `Protocol "${protocol.name}" observeLiveBasis returned a Promise during synchronous executeSync("${stepName}")`,
            );
          }
          observedBasis = observed;
          observedBasisId = protocol.basisId(observed);
        }

        const capOut = evaluate_capture({
          existing: existing ? codec.projectRecord(existing) : null,
          step_name: stepName,
          commit_key: commitKey,
          observed_basis_id: observedBasisId,
          drift_policy: driftPolicy,
          allowed_phases: allowedPhases,
          required_facts: requiredFacts,
          in_flight_phase: null,
        });

        const resolved = codec.resolveCaptureDecision({
          capOut,
          existing,
          observedBasis,
          key,
          stepName,
          commitKey,
          allowedPhases,
          transition,
          parsedInput,
          capability,
        });

        if (resolved.kind === "replay") {
          return {
            record: resolved.record,
            result: {
              ok: true,
              data: resolved.response as TransitionOutput<
                TTransitions[typeof stepName]
              >,
            },
          };
        }
        if (resolved.kind === "error") {
          if (existing === null) {
            throw resolved.error;
          }
          return {
            record: resolved.record,
            result: { ok: false, error: resolved.error },
          };
        }

        const syncedState = capOut.captured_state!;
        const syncedRec = resolved.syncedRecord;
        const snap = resolved.captured;
        const reqFacts = [...requiredFacts];
        const proof = mint.mint({
          protocol: protocol.name,
          step: stepName,
          key,
          basis: syncedRec.basis,
          basisId: syncedRec.basisId,
          basisEpoch: codec.epochOf(syncedRec),
          verifiedFacts: reqFacts,
          verifiedFactSet: Object.fromEntries(
            reqFacts.map((f) => [f, true as const]),
          ),
        });

        // Throws propagate directly out of `transactSync` so SQLite triggers ROLLBACK.
        const mutation = transition.apply!({
          captured: snap,
          live: snap,
          input: parsedInput,
          capability,
          effectResult: undefined,
          proof,
        });
        if (isPromiseLike(mutation)) {
          throw new TypeError(
            `Transition "${stepName}" of protocol "${protocol.name}" returned a Promise from apply() during executeSync()`,
          );
        }

        const parsedRes = transition.response.safeParse(mutation.response);
        if (!parsedRes.success) {
          throw new InvalidResponseError(
            `Invalid response from "${stepName}": ${parsedRes.error.message}`,
            protocol.name,
            stepName,
            parsedRes.error.issues,
          );
        }

        const committed = codec.finalizeApplyCommit({
          key,
          stepName,
          commitKey,
          liveExisting: existing!,
          preSyncState: syncedState,
          preSyncRec: syncedRec,
          workingState: syncedState,
          workingRec: syncedRec,
          captured: snap,
          projectedBasisChanged: false,
          drifted: capOut.drifted,
          mutation,
          validatedResponse: parsedRes.data,
        });

        switch (committed.kind) {
          case "replay":
            return {
              record: existing!,
              result: {
                ok: true,
                data: committed.response as TransitionOutput<
                  TTransitions[typeof stepName]
                >,
              },
            };
          case "conflict":
            // Throw inside `transactSync` so SQLite rolls back atomically.
            throw committed.error;
          case "committed":
            return {
              record: committed.record,
              result: {
                ok: true,
                data: committed.response as TransitionOutput<
                  TTransitions[typeof stepName]
                >,
              },
            };
        }
      });

      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.data;
    },
  };
}

/**
 * Create a server protocol engine backed by a synchronous `SyncServerProtocolStore`
 * (for example `node:sqlite` `BEGIN IMMEDIATE`), supporting both `executeSync`
 * and `execute`.
 */
export function createSyncServerProtocolEngine<
  TProtocolName extends string,
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
  TTransitions extends Record<
    string,
    { readonly kind: "create" | "transition" }
  >,
>(
  protocol: ServerProtocolDef<
    TProtocolName,
    TKey,
    TPhase,
    TBasis,
    TFacts,
    TTransitions
  >,
  syncStore: SyncServerProtocolStore<TKey, TPhase, TBasis, TFacts>,
  options: ServerProtocolEngineOptions = {},
): ServerProtocolEngine<
  TProtocolName,
  TKey,
  TPhase,
  TBasis,
  TFacts,
  TTransitions
> {
  const adapted: ServerProtocolStore<TKey, TPhase, TBasis, TFacts> = {
    transactSync: (key, fn) => syncStore.transactSync(key, fn),
    observeLiveBasisSync: syncStore.observeLiveBasisSync,
    observeLiveBasis: syncStore.observeLiveBasisSync,
    transact(key, fn) {
      return Promise.resolve(
        syncStore.transactSync(key, (current) => {
          const out = fn(current);
          if (isPromiseLike(out)) {
            throw new TypeError(
              `SyncServerProtocolStore cannot await an asynchronous transact() callback in protocol "${protocol.name}"`,
            );
          }
          return out as {
            readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
            readonly result: never;
          };
        }),
      );
    },
  };
  return createServerProtocolEngine(protocol, adapted, options);
}
