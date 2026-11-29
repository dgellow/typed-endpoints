/**
 * The answers of the corpus's answer cases (`ANSWER_CASES`): what the
 * TypeScript handlers answer, which every server has to answer too, and
 * the comparison.
 */

import { createApiHandlers, endpoint } from "../../src/integrations/fetch.ts";
import type { AnswerCase, KnownAnswers } from "./cases.ts";

/** An answer: its status, and its body as JSON (`null` for none). */
export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** A response as an answer: its status and its JSON body. */
export async function answerOf(response: Response): Promise<Answer> {
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** What the TypeScript handlers answer to each request of a case. */
export async function typescriptAnswers(item: AnswerCase): Promise<Answer[]> {
  const handlers = createApiHandlers({
    POST: endpoint({ body: item.body, handler: () => {} }),
  });
  const answers: Answer[] = [];
  for (const body of item.requests) {
    answers.push(
      await answerOf(
        await handlers.POST(
          new Request("http://localhost/check", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        ),
      ),
    );
  }
  return answers;
}

/** JSON text of a value with the members of every object sorted. */
function canonical(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, inner: unknown) =>
      inner !== null && typeof inner === "object" && !Array.isArray(inner)
        ? Object.fromEntries(
          Object.entries(inner).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
        )
        : inner,
  );
}

/**
 * The difference between a server's answers and the TypeScript handlers',
 * against what the case records, or `undefined` when they agree.
 */
export function judgeAnswers(
  known: KnownAnswers | undefined,
  expected: readonly Answer[],
  actual: readonly Answer[],
): string | undefined {
  // As values: the order of the members of an object is not part of it.
  const differ = expected.flatMap((answer, i) =>
    canonical(answer) === canonical(actual[i]) ? [] : [i]
  );
  const recorded = known?.differ ?? [];
  if (JSON.stringify(differ) === JSON.stringify(recorded)) return undefined;
  const shown = differ.map((i) =>
    `  ${i}: ${JSON.stringify(expected[i])}\n  ${
      " ".repeat(String(i).length)
    }  ${JSON.stringify(actual[i])}`
  );
  return `expected ${
    known
      ? `(${known.issue}) to differ at ${recorded.join(", ")}`
      : "the same answers"
  }; differs at ${differ.join(", ") || "none"}${
    shown.length > 0 ? `\n${shown.join("\n")}` : ""
  }`;
}
