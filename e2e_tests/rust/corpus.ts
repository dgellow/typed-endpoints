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

import { CASES, type Target } from "../corpus/cases.ts";
import { generate, type Outcome, report } from "../corpus/judge.ts";

const [crate] = Deno.args;
if (!crate) throw new Error("usage: corpus.ts <crate>");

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
} finally {
  await Deno.remove(`${crate}/examples`, { recursive: true });
}

report(rows);
