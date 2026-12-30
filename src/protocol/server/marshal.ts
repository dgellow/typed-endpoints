/**
 * Pure domain ↔ `BasisKernel` marshaling, proof minting, error constructors,
 * and shared single-step transaction reducers for both async and sync server
 * protocol engines (zero store I/O, zero `async`/`await`).
 *
 * @module
 */

import { createCapabilityMint } from "../../core/policy.ts";
import {
  InvalidResponseError,
  StepNotAvailableError,
  StepRefusedError,
} from "../errors.ts";
import {
  active_fact_names,
  type BasisState,
  type CaptureEvalOutput,
  evaluate_abandon,
  evaluate_commit_apply,
  evaluate_create,
  type FactSlot,
  type FactSpecInput,
  type LedgerEntry,
  plan_renewal_candidates,
} from "./kernel_generated.ts";
import {
  type AbandonResult,
  type ActiveFactsView,
  type CapturedSnapshot,
  type ExecuteOptions,
  type FactSpec,
  ProtocolConflictError,
  type ProtocolLedgerEntry,
  type ProtocolRecord,
  type RuntimeTransition,
  type ServerProtocolDef,
  type StampedFact,
  type StoredFacts,
  type TransitionMutation,
} from "./types.ts";

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function";
}

export type ProofMint<TProtocolName extends string, TBasis> = ReturnType<
  typeof createCapabilityMint<
    string,
    {
      readonly protocol: TProtocolName;
      readonly step: string;
      readonly key: string;
      readonly basis: TBasis;
      readonly basisId: string;
      readonly basisEpoch: number;
      readonly verifiedFacts: readonly string[];
      readonly verifiedFactSet: Readonly<Record<string, true>>;
    }
  >
>;

export interface HydrateContext<TBasis, TFacts extends object> {
  readonly recordBasis: TBasis;
  readonly existingFacts: StoredFacts<TFacts, TBasis>;
  readonly capturedBasis?: TBasis | undefined;
  readonly nextBasis?: TBasis | undefined;
  readonly renewedValues?: ReadonlyMap<string, unknown> | undefined;
  readonly setValues?: ReadonlyMap<string, unknown> | undefined;
  readonly ledgerResponses?: ReadonlyMap<string, unknown> | undefined;
  readonly preserveEmptyLedger?: boolean | undefined;
  readonly preserveEmptyObls?: boolean | undefined;
  readonly timestamp?: string | undefined;
}

export type CaptureResolution<
  TKey extends string,
  TPhase extends string,
  TBasis,
  TFacts extends object,
> =
  | {
    readonly kind: "captured";
    readonly record: ProtocolRecord<TPhase, TBasis, TFacts>;
    readonly captured: CapturedSnapshot<TKey, TPhase, TBasis, TFacts, never>;
    readonly syncedRecord: ProtocolRecord<TPhase, TBasis, TFacts>;
    readonly preInFlightPhase: TPhase | null;
    readonly inFlightRevision: number | null;
  }
  | {
    readonly kind: "replay";
    readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
    readonly response: unknown;
  }
  | {
    readonly kind: "error";
    readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
    readonly error: unknown;
  };

/** Shared pure codec and kernel-marshaling toolkit bound to one protocol definition. */
export function createServerProtocolCodec<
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
  now: () => string,
  maxLedgerEntries: number | null,
) {
  const proofMints = new Map<string, ProofMint<TProtocolName, TBasis>>();
  for (const [stepName, rawDef] of Object.entries(protocol.transitions)) {
    const tDef = rawDef as unknown as RuntimeTransition<TPhase, TBasis, TFacts>;
    if (tDef.kind === "transition" && tDef.requireLiveFence === false) {
      throw new Error(
        `Protocol "${protocol.name}" transition "${stepName}" cannot set requireLiveFence=false without breaking TransitionProof soundness (live phase, guard, and fact fencing are mandatory)`,
      );
    }
    proofMints.set(
      stepName,
      createCapabilityMint(`protocol:${protocol.name}:${stepName}`),
    );
  }

  const factEntries = Object.entries(protocol.facts) as [
    keyof TFacts & string,
    FactSpec<unknown, TBasis>,
  ][];

  const epochOf = (record: ProtocolRecord<TPhase, TBasis, TFacts>): number =>
    record.basisEpoch ?? 0;

  const projectFacts = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): readonly FactSlot[] => {
    const slots: FactSlot[] = [];
    for (const [factName, spec] of factEntries) {
      const stamped = record.facts[factName];
      if (!stamped) continue;
      slots.push({
        name: factName,
        bound_to_basis: spec.boundToBasis ?? true,
        basis_id: stamped.basisId,
        basis_epoch: stamped.basisEpoch ?? null,
        origin: "KeepExisting",
      });
    }
    return slots;
  };

  const projectLedger = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): readonly LedgerEntry[] =>
    (record.ledger ?? []).map((entry) => ({
      commit_key: entry.commitKey,
      step_name: entry.stepName,
    }));

  const projectRecord = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): BasisState => ({
    revision: record.revision,
    phase: record.phase,
    basis_id: record.basisId,
    basis_epoch: epochOf(record),
    facts: projectFacts(record),
    ledger: projectLedger(record),
    open_obls: [...(record.openObls ?? [])],
  });

  const ledgerResponseMap = (
    record: ProtocolRecord<TPhase, TBasis, TFacts> | null,
    extraKey?: string | null,
    extraResponse?: unknown,
  ): Map<string, unknown> => {
    const map = new Map<string, unknown>();
    if (record?.ledger) {
      for (const entry of record.ledger) {
        if (!map.has(entry.commitKey)) {
          map.set(entry.commitKey, entry.response);
        }
      }
    }
    if (extraKey !== undefined && extraKey !== null) {
      map.set(extraKey, extraResponse);
    }
    return map;
  };

  const findSavedLedgerResponse = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
    commitKey: string,
  ): unknown => {
    const found = (record.ledger ?? []).find((e) => e.commitKey === commitKey);
    return found?.response;
  };

  const hydrateRecord = (
    state: BasisState,
    ctx: HydrateContext<TBasis, TFacts>,
  ): ProtocolRecord<TPhase, TBasis, TFacts> => {
    let ts = ctx.timestamp;
    const getTs = (): string => {
      ts ??= now();
      return ts;
    };
    const nextBasis = ctx.nextBasis ?? ctx.recordBasis;
    const rawExisting = ctx.existingFacts as Record<
      string,
      StampedFact<unknown, TBasis> | undefined
    >;
    const hydratedFacts: Record<
      string,
      StampedFact<unknown, TBasis> | undefined
    > = {};

    for (const slot of state.facts) {
      const slotEpoch = slot.basis_epoch === null
        ? undefined
        : slot.basis_epoch;
      switch (slot.origin) {
        case "KeepExisting": {
          const prev = rawExisting[slot.name];
          if (!prev) continue;
          if (
            prev.basisId === slot.basis_id &&
            prev.basisEpoch === slotEpoch
          ) {
            hydratedFacts[slot.name] = prev;
          } else {
            hydratedFacts[slot.name] = {
              ...prev,
              basisId: slot.basis_id,
              basisEpoch: slotEpoch,
            };
          }
          break;
        }
        case "Renewed": {
          if (!ctx.renewedValues?.has(slot.name)) continue;
          hydratedFacts[slot.name] = {
            value: ctx.renewedValues.get(slot.name),
            basis: nextBasis,
            basisId: slot.basis_id,
            basisEpoch: slotEpoch,
            establishedAt: getTs(),
          };
          break;
        }
        case "SetCaptured": {
          if (!ctx.setValues?.has(slot.name)) continue;
          hydratedFacts[slot.name] = {
            value: ctx.setValues.get(slot.name),
            basis: ctx.capturedBasis ?? ctx.recordBasis,
            basisId: slot.basis_id,
            basisEpoch: slotEpoch,
            establishedAt: getTs(),
          };
          break;
        }
        case "SetNext": {
          if (!ctx.setValues?.has(slot.name)) continue;
          hydratedFacts[slot.name] = {
            value: ctx.setValues.get(slot.name),
            basis: nextBasis,
            basisId: slot.basis_id,
            basisEpoch: slotEpoch,
            establishedAt: getTs(),
          };
          break;
        }
      }
    }

    const hydratedLedger: readonly ProtocolLedgerEntry[] | undefined =
      state.ledger.length > 0 || ctx.preserveEmptyLedger
        ? state.ledger.map((e) => ({
          commitKey: e.commit_key,
          stepName: e.step_name,
          response: ctx.ledgerResponses?.get(e.commit_key),
        }))
        : undefined;

    const hydratedObls: readonly string[] | undefined =
      state.open_obls.length > 0 || ctx.preserveEmptyObls
        ? [...state.open_obls]
        : undefined;

    return {
      revision: state.revision,
      phase: state.phase as TPhase,
      basis: ctx.recordBasis,
      basisId: state.basis_id,
      basisEpoch: state.basis_epoch,
      facts: hydratedFacts as StoredFacts<TFacts, TBasis>,
      ...(hydratedLedger !== undefined ? { ledger: hydratedLedger } : {}),
      ...(hydratedObls !== undefined ? { openObls: hydratedObls } : {}),
    };
  };

  const activeFactsOf = (
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): Partial<TFacts> => {
    const activeNames = active_fact_names({
      basis_id: record.basisId,
      basis_epoch: epochOf(record),
      facts: projectFacts(record),
    });
    const out: Partial<TFacts> = {};
    for (const name of activeNames) {
      const fk = name as keyof TFacts & string;
      const stamped = record.facts[fk];
      if (stamped !== undefined) {
        out[fk] = stamped.value as TFacts[typeof fk];
      }
    }
    return out;
  };

  const buildSnapshot = (
    key: TKey,
    record: ProtocolRecord<TPhase, TBasis, TFacts>,
  ): CapturedSnapshot<TKey, TPhase, TBasis, TFacts, never> => ({
    key,
    revision: record.revision,
    phase: record.phase,
    basis: record.basis,
    basisId: record.basisId,
    basisEpoch: epochOf(record),
    activeFacts: activeFactsOf(record) as ActiveFactsView<TFacts, never>,
    storedFacts: record.facts,
  });

  const parseSetFacts = (
    rawFacts: Partial<TFacts> | undefined,
  ): {
    readonly specs: readonly FactSpecInput[];
    readonly values: ReadonlyMap<string, unknown>;
  } => {
    const specs: FactSpecInput[] = [];
    const values = new Map<string, unknown>();
    if (!rawFacts) {
      return { specs, values };
    }
    for (
      const [fk, fv] of Object.entries(rawFacts) as [
        keyof TFacts & string,
        unknown,
      ][]
    ) {
      if (fv === undefined) continue;
      const spec = protocol.facts[fk];
      if (!spec) continue;
      values.set(fk, spec.schema.parse(fv));
      specs.push({ name: fk, bound_to_basis: spec.boundToBasis ?? true });
    }
    return { specs, values };
  };

  const toRevokeSpecs = (
    revokeFacts: readonly (keyof TFacts)[] | undefined,
  ): readonly FactSpecInput[] => {
    if (!revokeFacts || revokeFacts.length === 0) return [];
    const specs: FactSpecInput[] = [];
    for (const fk of revokeFacts) {
      const name = fk as keyof TFacts & string;
      const spec = protocol.facts[name];
      specs.push({
        name,
        bound_to_basis: spec ? (spec.boundToBasis ?? true) : false,
      });
    }
    return specs;
  };

  const evaluateRenewals = (
    originRecord: ProtocolRecord<TPhase, TBasis, TFacts>,
    eligibleNames: readonly string[],
    nextBasis: TBasis,
    nextBasisId: string,
  ): {
    readonly renewedFacts: readonly string[];
    readonly renewedValues: ReadonlyMap<string, unknown>;
  } => {
    const renewedFacts: string[] = [];
    const renewedValues = new Map<string, unknown>();
    if (nextBasisId === originRecord.basisId || eligibleNames.length === 0) {
      return { renewedFacts, renewedValues };
    }
    for (const name of eligibleNames) {
      const fk = name as keyof TFacts & string;
      const spec = protocol.facts[fk];
      const existing = originRecord.facts[fk];
      if (!spec?.renewOnBasisChange || !existing) continue;
      const renewed = spec.renewOnBasisChange(existing, nextBasis);
      if (renewed !== undefined) {
        renewedValues.set(name, spec.schema.parse(renewed));
        renewedFacts.push(name);
      }
    }
    return { renewedFacts, renewedValues };
  };

  const missingFactError = (
    stepName: string,
    basisId: string,
    missingFact: string,
    staleBasis: string | null,
  ): StepNotAvailableError =>
    new StepNotAvailableError(
      staleBasis !== null
        ? staleBasis === basisId
          ? `Fact "${missingFact}" required by "${stepName}" is stale for current basis "${basisId}" (was stamped on an earlier epoch of "${staleBasis}")`
          : `Fact "${missingFact}" required by "${stepName}" is stale for current basis "${basisId}" (was stamped on "${staleBasis}")`
        : `Fact "${missingFact}" required by "${stepName}" has not been established`,
      protocol.name,
      stepName,
      missingFact,
      staleBasis !== null ? { staleBasisId: staleBasis } : undefined,
    );

  const idempotencyMismatchError = (
    stepName: string,
    key: TKey,
    commitKey: string,
    matchedStep: string | null,
  ): ProtocolConflictError =>
    new ProtocolConflictError(
      `Idempotency key "${commitKey}" on "${key}" was already committed for step "${
        matchedStep ?? "unknown"
      }", not "${stepName}"`,
      protocol.name,
      stepName,
      "idempotency_conflict",
    );

  const missingObligationError = (
    stepName: string,
    key: TKey,
    missingObl: string | null,
  ): ProtocolConflictError =>
    new ProtocolConflictError(
      `Transition "${stepName}" on "${key}" cannot consume missing obligation "${
        missingObl ?? "unknown"
      }"`,
      protocol.name,
      stepName,
      "missing_obligation",
    );

  const parseExecArgs = (
    transition: RuntimeTransition<TPhase, TBasis, TFacts>,
    tailArgs: readonly unknown[],
  ): {
    readonly capability: unknown;
    readonly commitKey: string | null;
  } => {
    if (transition.capability === undefined) {
      const maybeOpts = (tailArgs[1] ?? tailArgs[0]) as
        | ExecuteOptions
        | undefined;
      return {
        capability: undefined,
        commitKey: maybeOpts?.idempotencyKey ?? null,
      };
    }
    const capability = tailArgs[0];
    const maybeOpts = tailArgs[1] as ExecuteOptions | undefined;
    return {
      capability,
      commitKey: maybeOpts?.idempotencyKey ?? null,
    };
  };

  /** Shared pure `abandon` transaction body for both async and sync engines. */
  const applyAbandon = (
    current: ProtocolRecord<TPhase, TBasis, TFacts> | null,
    terminalPhase: TPhase,
  ): {
    readonly record: ProtocolRecord<TPhase, TBasis, TFacts> | null;
    readonly result: AbandonResult;
  } => {
    const out = evaluate_abandon({
      current: current ? projectRecord(current) : null,
      terminal_phase: terminalPhase,
    });
    if (!out.abandoned || out.next_state === null || current === null) {
      return {
        record: current,
        result: { abandoned: false, dischargedObls: [] },
      };
    }
    const nextRecord = hydrateRecord(out.next_state, {
      recordBasis: current.basis,
      existingFacts: current.facts,
      ledgerResponses: ledgerResponseMap(current),
      preserveEmptyLedger: current.ledger !== undefined,
      preserveEmptyObls: current.openObls !== undefined ||
        out.discharged_obls.length > 0,
    });
    return {
      record: nextRecord,
      result: {
        abandoned: true,
        dischargedObls: [...out.discharged_obls],
      },
    };
  };

  /** Shared pure finalizer for `create` transitions once `transition.create()` has returned. */
  const finalizeCreateCommit = (args: {
    readonly stepName: string;
    readonly commitKey: string | null;
    readonly transition: RuntimeTransition<TPhase, TBasis, TFacts>;
    readonly created: {
      readonly phase: TPhase;
      readonly basis: TBasis;
      readonly facts?: Partial<TFacts> | undefined;
      readonly initialOpenObls?: readonly string[] | undefined;
      readonly response: unknown;
    };
    readonly mintedBasisId: string | null;
  }): {
    readonly record: ProtocolRecord<TPhase, TBasis, TFacts>;
    readonly response: unknown;
  } => {
    const { stepName, commitKey, transition, created, mintedBasisId } = args;
    const createdBasisId = protocol.basisId(created.basis);
    const parsedInitial = parseSetFacts(created.facts);
    const evalOut = evaluate_create({
      existing: null,
      step_name: stepName,
      commit_key: commitKey,
      max_ledger_entries: maxLedgerEntries,
      when_refusal: null,
      created_phase: created.phase,
      created_basis_id: createdBasisId,
      minted_basis_id: mintedBasisId,
      initial_facts: parsedInitial.specs,
      initial_open_obls: created.initialOpenObls ?? [],
    });
    if (evalOut.kind === "ConflictMintedBasisMismatch") {
      throw new ProtocolConflictError(
        `Proof minted during "${stepName}" for basis "${mintedBasisId}" does not match created basis "${createdBasisId}"`,
        protocol.name,
        stepName,
        "basis_changed",
      );
    }
    const parsedRes = transition.response.safeParse(created.response);
    if (!parsedRes.success) {
      throw new InvalidResponseError(
        `Invalid response from "${stepName}": ${parsedRes.error.message}`,
        protocol.name,
        stepName,
        parsedRes.error.issues,
      );
    }
    const record = hydrateRecord(evalOut.next_state!, {
      recordBasis: created.basis,
      existingFacts: {} as StoredFacts<TFacts, TBasis>,
      nextBasis: created.basis,
      setValues: parsedInitial.values,
      ledgerResponses: ledgerResponseMap(null, commitKey, parsedRes.data),
    });
    return { record, response: parsedRes.data };
  };

  /** Shared pure resolver for `evaluate_capture` decisions in both async and sync engines. */
  const resolveCaptureDecision = (args: {
    readonly capOut: CaptureEvalOutput;
    readonly existing: ProtocolRecord<TPhase, TBasis, TFacts> | null;
    readonly observedBasis: TBasis | undefined;
    readonly key: TKey;
    readonly stepName: string;
    readonly commitKey: string | null;
    readonly allowedPhases: readonly TPhase[];
    readonly transition: RuntimeTransition<TPhase, TBasis, TFacts>;
    readonly parsedInput: unknown;
    readonly capability: unknown;
  }): CaptureResolution<TKey, TPhase, TBasis, TFacts> => {
    const {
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
    } = args;

    switch (capOut.kind) {
      case "MissingEntity":
        return {
          kind: "error",
          record: null,
          error: new StepNotAvailableError(
            `Cannot execute "${stepName}": entity "${key}" has not been created`,
            protocol.name,
            stepName,
            "create",
          ),
        };
      case "ReplayLedger":
        return {
          kind: "replay",
          record: existing,
          response: findSavedLedgerResponse(existing!, commitKey!),
        };
      case "ConflictIdempotencyMismatch":
        return {
          kind: "error",
          record: existing,
          error: idempotencyMismatchError(
            stepName,
            key,
            commitKey!,
            capOut.matched_step,
          ),
        };
      case "ConflictBasisChanged": {
        const driftedRec = hydrateRecord(capOut.persisted_state!, {
          recordBasis: capOut.drifted ? observedBasis! : existing!.basis,
          existingFacts: existing!.facts,
          ledgerResponses: ledgerResponseMap(existing),
          preserveEmptyLedger: existing!.ledger !== undefined,
          preserveEmptyObls: existing!.openObls !== undefined,
        });
        return {
          kind: "error",
          record: driftedRec,
          error: new ProtocolConflictError(
            `Basis of "${key}" drifted out-of-band before "${stepName}" (now "${driftedRec.basisId}")`,
            protocol.name,
            stepName,
            "basis_changed",
          ),
        };
      }
      case "ConflictInvalidPhase": {
        const rec = capOut.drifted
          ? hydrateRecord(capOut.persisted_state!, {
            recordBasis: observedBasis!,
            existingFacts: existing!.facts,
            ledgerResponses: ledgerResponseMap(existing),
            preserveEmptyLedger: existing!.ledger !== undefined,
            preserveEmptyObls: existing!.openObls !== undefined,
          })
          : existing!;
        return {
          kind: "error",
          record: rec,
          error: new ProtocolConflictError(
            `Transition "${stepName}" is not allowed while in phase "${rec.phase}" (allowed: ${
              allowedPhases.join(", ")
            })`,
            protocol.name,
            stepName,
            "invalid_phase",
          ),
        };
      }
      case "MissingFact": {
        const rec = capOut.drifted
          ? hydrateRecord(capOut.persisted_state!, {
            recordBasis: observedBasis!,
            existingFacts: existing!.facts,
            ledgerResponses: ledgerResponseMap(existing),
            preserveEmptyLedger: existing!.ledger !== undefined,
            preserveEmptyObls: existing!.openObls !== undefined,
          })
          : existing!;
        return {
          kind: "error",
          record: rec,
          error: missingFactError(
            stepName,
            rec.basisId,
            capOut.missing_fact!,
            capOut.missing_fact_stale_basis,
          ),
        };
      }
      case "Proceed": {
        const syncedRec = capOut.drifted
          ? hydrateRecord(capOut.captured_state!, {
            recordBasis: observedBasis!,
            existingFacts: existing!.facts,
            ledgerResponses: ledgerResponseMap(existing),
            preserveEmptyLedger: existing!.ledger !== undefined,
            preserveEmptyObls: existing!.openObls !== undefined,
          })
          : observedBasis !== undefined
          ? { ...existing!, basis: observedBasis }
          : existing!;
        const snap = buildSnapshot(key, syncedRec);
        if (transition.when) {
          const refusal = transition.when({
            snapshot: snap,
            input: parsedInput,
            capability,
          });
          if (refusal !== null) {
            return {
              kind: "error",
              record: capOut.drifted ? syncedRec : existing,
              error: new StepRefusedError(
                `Transition "${stepName}" refused: ${refusal}`,
                protocol.name,
                stepName,
                stepName,
              ),
            };
          }
        }
        const persistedRec = capOut.entered_in_flight
          ? hydrateRecord(capOut.persisted_state!, {
            recordBasis: syncedRec.basis,
            existingFacts: syncedRec.facts,
            ledgerResponses: ledgerResponseMap(existing),
            preserveEmptyLedger: existing!.ledger !== undefined,
            preserveEmptyObls: existing!.openObls !== undefined,
          })
          : capOut.drifted
          ? syncedRec
          : existing!;
        return {
          kind: "captured",
          record: persistedRec,
          captured: snap,
          syncedRecord: syncedRec,
          preInFlightPhase: capOut.entered_in_flight
            ? capOut.pre_in_flight_phase as TPhase
            : null,
          inFlightRevision: capOut.entered_in_flight
            ? capOut.in_flight_revision
            : null,
        };
      }
    }
  };

  /** Shared pure commit-apply step for both async and sync engines once `mutation` is validated. */
  const finalizeApplyCommit = (args: {
    readonly key: TKey;
    readonly stepName: string;
    readonly commitKey: string | null;
    readonly liveExisting: ProtocolRecord<TPhase, TBasis, TFacts>;
    readonly preSyncState: BasisState;
    readonly preSyncRec: ProtocolRecord<TPhase, TBasis, TFacts>;
    readonly workingState: BasisState;
    readonly workingRec: ProtocolRecord<TPhase, TBasis, TFacts>;
    readonly captured: CapturedSnapshot<TKey, TPhase, TBasis, TFacts, never>;
    readonly projectedBasisChanged: boolean;
    readonly drifted: boolean;
    readonly mutation: TransitionMutation<TPhase, TBasis, TFacts, unknown>;
    readonly validatedResponse: unknown;
  }):
    | {
      readonly kind: "committed";
      readonly record: ProtocolRecord<TPhase, TBasis, TFacts>;
      readonly response: unknown;
    }
    | { readonly kind: "replay"; readonly response: unknown }
    | { readonly kind: "conflict"; readonly error: ProtocolConflictError } => {
    const {
      key,
      stepName,
      commitKey,
      liveExisting,
      preSyncState,
      preSyncRec,
      workingState,
      workingRec,
      captured,
      projectedBasisChanged,
      drifted,
      mutation,
      validatedResponse,
    } = args;

    const nextBasis = mutation.nextBasis ?? workingRec.basis;
    const nextBasisId = protocol.basisId(nextBasis);
    const plan = plan_renewal_candidates({
      pre_sync_basis_id: preSyncState.basis_id,
      pre_sync_basis_epoch: preSyncState.basis_epoch,
      pre_sync_facts: preSyncState.facts,
      working_basis_id: workingState.basis_id,
      working_basis_epoch: workingState.basis_epoch,
      working_facts: workingState.facts,
      captured_basis_id: captured.basisId,
      captured_basis_epoch: captured.basisEpoch,
      has_next_basis: mutation.nextBasis !== undefined,
      next_basis_id: nextBasisId,
      allow_fact_renewal:
        (mutation.allowFactRenewal ?? []) as readonly string[],
    });
    const renewalOriginRec = plan.origin === "PreSync"
      ? preSyncRec
      : workingRec;
    const commitRenewals = evaluateRenewals(
      renewalOriginRec,
      plan.eligible_facts,
      nextBasis,
      nextBasisId,
    );
    const parsedCommitSet = parseSetFacts(mutation.setFacts);

    const commitOut = evaluate_commit_apply({
      pre_sync_state: preSyncState,
      working_state: workingState,
      captured_basis_id: captured.basisId,
      captured_basis_epoch: captured.basisEpoch,
      projected_basis_changed: projectedBasisChanged,
      drifted,
      step_name: stepName,
      commit_key: commitKey,
      max_ledger_entries: maxLedgerEntries,
      next_phase: mutation.nextPhase ?? null,
      next_basis_id: mutation.nextBasis !== undefined ? nextBasisId : null,
      renewed_facts: commitRenewals.renewedFacts,
      revoke_specs: toRevokeSpecs(mutation.revokeFacts),
      set_facts: parsedCommitSet.specs,
      stamp_mode: (mutation.stampFactsWith ?? "captured") === "next"
        ? "Next"
        : "Captured",
      consume_obls: mutation.consumeObls ?? [],
      acquire_obls: mutation.acquireObls ?? [],
    });

    switch (commitOut.kind) {
      case "ReplayAndCompensate":
        return {
          kind: "replay",
          response: findSavedLedgerResponse(liveExisting, commitKey!),
        };
      case "ConflictIdempotencyMismatch":
        return {
          kind: "conflict",
          error: idempotencyMismatchError(
            stepName,
            key,
            commitKey!,
            commitOut.matched_step,
          ),
        };
      case "MissingObligation":
        return {
          kind: "conflict",
          error: missingObligationError(
            stepName,
            key,
            commitOut.missing_obl,
          ),
        };
      case "Committed": {
        const originFacts = commitOut.renewal_origin === "PreSync"
          ? preSyncRec.facts
          : workingRec.facts;
        const record = hydrateRecord(commitOut.committed_state, {
          recordBasis: nextBasis,
          existingFacts: originFacts,
          capturedBasis: captured.basis,
          nextBasis,
          renewedValues: commitRenewals.renewedValues,
          setValues: parsedCommitSet.values,
          ledgerResponses: ledgerResponseMap(
            liveExisting,
            commitKey,
            validatedResponse,
          ),
          preserveEmptyLedger: liveExisting.ledger !== undefined,
          preserveEmptyObls: liveExisting.openObls !== undefined ||
            (mutation.consumeObls?.length ?? 0) > 0,
        });
        return { kind: "committed", record, response: validatedResponse };
      }
    }
  };

  return {
    proofMints,
    epochOf,
    projectFacts,
    projectLedger,
    projectRecord,
    ledgerResponseMap,
    findSavedLedgerResponse,
    hydrateRecord,
    activeFactsOf,
    buildSnapshot,
    parseSetFacts,
    toRevokeSpecs,
    evaluateRenewals,
    missingFactError,
    idempotencyMismatchError,
    missingObligationError,
    parseExecArgs,
    applyAbandon,
    finalizeCreateCommit,
    resolveCaptureDecision,
    finalizeApplyCommit,
  };
}
