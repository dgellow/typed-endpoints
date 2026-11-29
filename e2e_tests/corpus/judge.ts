/**
 * What the corpus drivers share: the output of a case for a target, and
 * the comparison of what happened with what the case expects.
 */

import { renderFastApi, renderPythonClient } from "../../src/python/index.ts";
import { renderAxum, renderRustClient } from "../../src/rust/index.ts";
import type { Contract } from "../../src/contract/index.ts";
import type { Case, Known, Target } from "./cases.ts";

const RENDER: Readonly<Record<Target, (contract: Contract) => string>> = {
  fastapi: renderFastApi,
  "python-client": renderPythonClient,
  axum: renderAxum,
  "rust-client": renderRustClient,
};

/** The module a target writes for a case, or the message it throws. */
export function generate(
  item: Case,
  target: Target,
): { readonly text: string } | { readonly throws: string } {
  try {
    return { text: RENDER[target](item.contract) };
  } catch (error) {
    return { throws: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What a case expects of a target: a known failure, a refusal by design
 * (a known failure without a ticket), or, when `undefined`, to pass.
 */
export function expected(item: Case, target: Target): Known | undefined {
  return item.refused !== undefined
    ? { issue: "invalid by design", throws: item.refused }
    : item.known?.[target];
}

/** What happened to a case, for one target. */
export interface Outcome {
  /** The message the generator threw. */
  readonly throws?: string | undefined;
  /** The codes of the errors the tools reported, each once, sorted. */
  readonly codes: readonly string[];
}

const describe = (outcome: Outcome) =>
  outcome.throws !== undefined
    ? `throws: ${outcome.throws}`
    : outcome.codes.length === 0
    ? "passes"
    : `fails: ${outcome.codes.join(", ")}`;

/**
 * The difference between an outcome and what the case expects, or
 * `undefined` when they agree.
 */
export function judge(
  known: Known | undefined,
  outcome: Outcome,
): string | undefined {
  const actual = describe(outcome);
  if (known === undefined) {
    return actual === "passes" ? undefined : `expected to pass; ${actual}`;
  }
  const expected = known.throws !== undefined
    ? `throw a message with "${known.throws}"`
    : `fail with ${(known.codes ?? []).join(", ")}`;
  const agrees = known.throws !== undefined
    ? outcome.throws?.includes(known.throws) === true
    : outcome.throws === undefined &&
      JSON.stringify([...(known.codes ?? [])].sort()) ===
        JSON.stringify(outcome.codes);
  return agrees
    ? undefined
    : `expected (${known.issue}) to ${expected}; ${actual}`;
}

/** Print a line per case and target; exit 1 if one disagrees. */
export function report(
  rows: readonly {
    readonly item: Case;
    readonly target: Target;
    readonly outcome: Outcome;
  }[],
): void {
  let wrong = 0;
  for (const { item, target, outcome } of rows) {
    const known = expected(item, target);
    const difference = judge(known, outcome);
    const label = `${item.name} (${target})`;
    if (difference === undefined) {
      console.log(
        `${label}: ${
          item.refused !== undefined
            ? "refused by design: "
            : known
            ? `fails as known (${known.issue}): `
            : ""
        }${describe(outcome)}`,
      );
    } else {
      wrong++;
      console.error(`${label}: ${difference}`);
    }
  }
  if (wrong > 0) {
    console.error(`${wrong} of ${rows.length} outcomes are not the expected`);
    Deno.exit(1);
  }
}
