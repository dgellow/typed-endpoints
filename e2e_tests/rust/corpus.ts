/**
 * The adversarial corpus (`e2e_tests/corpus/cases.ts`), Rust side: the
 * axum module and the client of every case, through what the fixture's
 * modules go through.
 *
 * Run by `./scripts/test-rust`, from the repository, with the crate
 * (`e2e_tests/rust`): each module is written as an example of the crate,
 * so that it is built by itself with the crate's dependencies, and
 * removed after.
 *
 * - rustfmt under the 2021 and 2024 style editions (`rustfmt`).
 * - clippy with `-D warnings -W clippy::pedantic`, which type-checks it
 *   too: the codes of rustc's errors (`E0428`) and clippy's lints
 *   (`clippy::…`), or `rustc` for an error without a code.
 */

import {
  ANSWER_CASES,
  answerContract,
  CASES,
  type Target,
} from "../corpus/cases.ts";
import { generate, type Outcome, report } from "../corpus/judge.ts";
import {
  answerOf,
  judgeAnswers,
  typescriptAnswers,
} from "../corpus/answers.ts";
import { renderAxum } from "../../src/rust/index.ts";

const [rawCrate] = Deno.args;
if (!rawCrate) throw new Error("usage: corpus.ts <crate>");
const crate: string = rawCrate;

const RUST_TARGETS = ["axum", "rust-client"] as const;
const exampleOf = (name: string, target: Target) =>
  `corpus_${name}_${target === "axum" ? "server" : "client"}`;

async function run(
  command: string,
  args: readonly string[],
): Promise<{ readonly success: boolean; readonly stdout: string }> {
  const { success, stdout } = await new Deno.Command(command, {
    args: [...args],
    cwd: crate,
    stdout: "piped",
    stderr: "null",
  }).output();
  return { success, stdout: new TextDecoder().decode(stdout) };
}

const rows: {
  item: (typeof CASES)[number];
  target: Target;
  outcome: Outcome;
}[] = [];
await Deno.mkdir(`${crate}/examples/corpus`, { recursive: true });
try {
  for (const item of CASES) {
    for (const target of RUST_TARGETS) {
      const result = generate(item, target);
      if ("throws" in result) {
        rows.push({
          item,
          target,
          outcome: { throws: result.throws, codes: [] },
        });
        continue;
      }
      const example = exampleOf(item.name, target);
      const module = `examples/corpus/${example}.rs`;
      await Deno.writeTextFile(`${crate}/${module}`, result.text);
      await Deno.writeTextFile(
        `${crate}/examples/${example}.rs`,
        `#[path = "corpus/${example}.rs"]\npub mod generated;\n\nfn main() {}\n`,
      );
      const codes = new Set<string>();
      for (const edition of ["2021", "2024"]) {
        const formatted = await run("rustfmt", [
          "--check",
          "--edition",
          edition,
          module,
        ]);
        if (!formatted.success) codes.add("rustfmt");
      }
      const clippy = await run("cargo", [
        "clippy",
        "--locked",
        "--quiet",
        "--example",
        example,
        "--message-format=json",
        "--",
        "-D",
        "warnings",
        "-W",
        "clippy::pedantic",
      ]);
      for (const line of clippy.stdout.split("\n")) {
        if (!line.startsWith("{")) continue;
        const message = JSON.parse(line) as {
          reason: string;
          message?: {
            level: string;
            code?: { code: string } | null;
            message: string;
          };
        };
        if (
          message.reason !== "compiler-message" ||
          message.message?.level !== "error"
        ) continue;
        // The summary ("could not compile", "aborting due to …") is not
        // an error of its own.
        if (
          /^(aborting due to|could not compile)/.test(message.message.message)
        ) {
          continue;
        }
        codes.add(message.message.code?.code ?? "rustc");
      }
      if (!clippy.success && codes.size === 0) codes.add("cargo");
      rows.push({ item, target, outcome: { codes: [...codes].sort() } });
    }
  }

  // What the generated server answers to the requests of each answer
  // case, against what the TypeScript handlers answer.
  const answerRows: string[] = [];
  let answersWrong = 0;
  for (const item of ANSWER_CASES) {
    const example = `corpus_answers_${item.name}`;
    await Deno.writeTextFile(
      `${crate}/examples/corpus/${example}.rs`,
      renderAxum(answerContract(item), {
        unportableChecks: item.unportableChecks,
      }),
    );
    await Deno.writeTextFile(
      `${crate}/examples/${example}.rs`,
      `#[path = "corpus/${example}.rs"]
pub mod generated;

use generated::{CheckBody, Handlers, InternalError};

struct Accept;

impl Handlers for Accept {
    async fn check(&self, _body: CheckBody) -> Result<(), InternalError> {
        Ok(())
    }
}

#[tokio::main]
async fn main() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    println!("http://{}", listener.local_addr().unwrap());
    axum::serve(listener, generated::router(Accept)).await.unwrap();
}
`,
    );
    const built = await run("cargo", [
      "build",
      "--locked",
      "--quiet",
      "--example",
      example,
    ]);
    if (!built.success) {
      answersWrong++;
      console.error(`answers ${item.name} (axum): does not build`);
      continue;
    }
    const server = new Deno.Command(
      `${crate}/target/debug/examples/${example}`,
      {
        stdout: "piped",
        stderr: "null",
      },
    ).spawn();
    try {
      const reader = server.stdout.pipeThrough(new TextDecoderStream())
        .getReader();
      let printed = "";
      while (!printed.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        printed += value;
      }
      reader.releaseLock();
      const url = printed.trim();
      const actual = [];
      for (const body of item.requests) {
        actual.push(
          await answerOf(
            await fetch(`${url}/check`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
          ),
        );
      }
      const known = item.known?.axum;
      const difference = judgeAnswers(
        known,
        await typescriptAnswers(item),
        actual,
      );
      if (difference === undefined) {
        answerRows.push(
          `answers ${item.name} (axum): ${
            known
              ? `differ as known (${known.issue}) at ${known.differ.join(", ")}`
              : "the same"
          }`,
        );
      } else {
        answersWrong++;
        console.error(`answers ${item.name} (axum): ${difference}`);
      }
    } finally {
      server.kill();
      await server.status;
      await server.stdout.cancel().catch(() => {});
    }
  }
  for (const row of answerRows) console.log(row);
  if (answersWrong > 0) {
    throw new Error(
      `${answersWrong} answer cases are not answered as expected`,
    );
  }
} finally {
  await Deno.remove(`${crate}/examples`, { recursive: true });
}

report(rows);
