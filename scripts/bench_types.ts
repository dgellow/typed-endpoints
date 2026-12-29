/**
 * The type-checker benchmark: run by `scripts/bench-types`.
 *
 * Writes one file per shape and size: a protocol of N steps and code that
 * runs every step, through a session or a plan, so that each `execute()`
 * (or each element of the plan) is checked against the steps done before
 * it. Each file is checked in a fresh compiler process with
 * `--extendedDiagnostics`, by each compiler the script installed.
 * Instantiations are the measure that does not depend on the machine;
 * check time is printed next to it. A file that imports the protocol
 * module and uses nothing (`baseline`) is checked first, and its numbers
 * are subtracted.
 *
 * Shapes:
 *
 * - `chain`: step i forwards a field of step i - 1 (`mappedStep`)
 * - `fan`: every step forwards a field of step 0
 * - `variants`: step i follows one variant of step i - 1 (`dependentStep`
 *   with `when`); the session establishes it with `ready()` each time
 * - `revoking`: a chain in which step i revokes step i - 2
 * - `plan`: the chain as `sequence(...)`, run by `runPlan()` with a plan
 *   typed by `PlanOf`
 *
 * `--limit N` prints instead, per shape, the largest size up to N that
 * checks without an error, found by bisection.
 *
 * It prints numbers and asserts nothing. A compiler error is printed with
 * its code: TS2589 is "Type instantiation is excessively deep and possibly
 * infinite".
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

const SHAPES = ["chain", "fan", "variants", "revoking", "plan"] as const;
type Shape = typeof SHAPES[number];

const HEADER = `import { z } from "zod";
import {
  createSession,
  dependentStep,
  fromStep,
  mappedStep,
  protocol,
  revoking,
  runPlan,
  sequence,
  step,
  type StepExecutor,
} from "@dgellow/typed-endpoints/protocol";

declare const executor: StepExecutor;
const value = z.object({ v: z.string() });
`;

const first =
  `const s0 = step({ name: "s0", request: value, response: value });`;

const mapped = (i: number, from: number) =>
  `mappedStep({ name: "s${i}", dependsOn: "s${from}", requestMapping: { v: fromStep("s${from}", "v") }, requestSchema: value, response: value })`;

/** The source of one benchmark file. */
export function source(shape: Shape | "baseline", n: number): string {
  if (shape === "baseline") return `${HEADER}export {};\n`;
  const names = Array.from({ length: n }, (_, i) => `s${i}`);
  const lines: string[] = [HEADER];

  if (shape === "variants") {
    lines.push(
      `const outcome = z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), v: z.string() }), z.object({ ok: z.literal(false) })]);`,
      `const s0 = step({ name: "s0", request: value, response: outcome });`,
    );
    for (let i = 1; i < n; i++) {
      lines.push(
        `const s${i} = dependentStep({ name: "s${i}", dependsOn: s${
          i - 1
        }, when: (prev) => prev.ok, request: (prev) => z.object({ v: z.literal(prev.v) }), response: outcome });`,
      );
    }
  } else {
    lines.push(first);
    for (let i = 1; i < n; i++) {
      const from = shape === "fan" ? 0 : i - 1;
      const definition = mapped(i, from);
      lines.push(
        shape === "revoking" && i >= 2
          ? `const s${i} = revoking(${definition}, ["s${i - 2}"]);`
          : `const s${i} = ${definition};`,
      );
    }
  }

  if (shape === "plan") {
    // { first, rest: () => ({ first, rest: ... }) }, the last one bare.
    let plan = "{}";
    for (let i = n - 2; i >= 0; i--) {
      plan = `{ first: ${
        i === 0 ? `{ v: "x" }` : "{}"
      }, rest: () => (${plan}) }`;
    }
    lines.push(
      `export async function run() {`,
      `  return await runPlan(sequence(${
        names.join(", ")
      }), ${plan}, executor);`,
      `}`,
    );
    return lines.join("\n") + "\n";
  }

  lines.push(
    `const p = protocol({ name: "P", initial: "s0", steps: { ${
      names.join(", ")
    } } });`,
    `export async function run() {`,
    `  const r0 = await createSession(p, executor).execute("s0", { v: "x" });`,
  );
  for (let i = 1; i < n; i++) {
    if (shape === "variants") {
      lines.push(
        `  const g${i} = r${i - 1}.session.ready("s${i}");`,
        `  if (!g${i}) return;`,
        `  const r${i} = await g${i}.execute("s${i}", { v: "x" });`,
      );
    } else {
      lines.push(
        `  const r${i} = await r${i - 1}.session.execute("s${i}", {});`,
      );
    }
  }
  lines.push(`  return r${n - 1}.response;`, `}`);
  return lines.join("\n") + "\n";
}

/** What `--extendedDiagnostics` reports, and the errors. */
interface Measure {
  /** The compiler's own failure, when it stopped without a report. */
  readonly crash?: string | undefined;
  readonly instantiations: number;
  readonly types: number;
  readonly checkSeconds: number;
  readonly memoryKb: number;
  readonly errors: readonly string[];
}

const FLAGS = [
  "--noEmit",
  "--extendedDiagnostics",
  "--strict",
  "--exactOptionalPropertyTypes",
  "--noImplicitReturns",
  "--target",
  "ES2022",
  "--module",
  "ESNext",
  "--moduleResolution",
  "Bundler",
  "--lib",
  "ESNext,DOM,DOM.Iterable",
  "--types",
  "node",
  "--skipLibCheck",
  "--allowImportingTsExtensions",
];

async function measure(tsc: string, file: string): Promise<Measure> {
  const output = await new Deno.Command("deno", {
    args: [
      "run",
      "--allow-read",
      "--allow-env",
      "--allow-sys",
      "--allow-run",
      tsc,
      ...FLAGS,
      file,
    ],
    // Where `--types node` looks for node_modules/@types.
    cwd: project,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const text = new TextDecoder().decode(output.stdout) +
    new TextDecoder().decode(output.stderr);
  if (!/^Instantiations:/m.test(text)) {
    const reason = /^error: (.*)$/m.exec(text)?.[1] ??
      text.trim().split("\n").at(-1) ?? "";
    return {
      crash: reason,
      instantiations: 0,
      types: 0,
      checkSeconds: 0,
      memoryKb: 0,
      errors: [],
    };
  }
  const number = (label: string) => {
    const match = new RegExp(`^${label}:\\s+([\\d.]+)`, "m").exec(text);
    if (!match) throw new Error(`no "${label}" in:\n${text}`);
    return Number(match[1]);
  };
  // Errors in the file checked: the library's own are the baseline's.
  const errors = [
    ...new Set(
      [...text.matchAll(/^bench\/[^(]+\(\d+,\d+\): error (TS\d+)/gm)]
        .map((match) => match[1]!),
    ),
  ];
  return {
    instantiations: number("Instantiations"),
    types: number("Types"),
    checkSeconds: number("Check time"),
    memoryKb: number("Memory used"),
    errors,
  };
}

const { values } = parseArgs({
  args: Deno.args,
  options: {
    project: { type: "string" },
    sizes: { type: "string", default: "10,50,200" },
    shapes: { type: "string", default: SHAPES.join(",") },
    compilers: { type: "string" },
    limit: { type: "string" },
  },
});
if (values.project === undefined || values.compilers === undefined) {
  throw new Error("run through scripts/bench-types");
}
const project = values.project;
const sizes = values.sizes.split(",").map(Number);
const shapes = values.shapes.split(",") as Shape[];
for (const shape of shapes) {
  if (!SHAPES.includes(shape)) throw new Error(`unknown shape ${shape}`);
}
// name=path of the compiler's tsc
const compilers = values.compilers.split(",").map((entry) => {
  const [name, path] = entry.split("=");
  if (!name || !path) throw new Error(`invalid compiler entry: ${entry}`);
  return { name, path };
});

const dir = join(project, "bench");
await mkdir(dir, { recursive: true });
const write = async (name: string, text: string) => {
  await writeFile(join(dir, `${name}.ts`), text);
  // Relative to the project, where the compiler runs.
  return `bench/${name}.ts`;
};

const baselineFile = await write("baseline", source("baseline", 0));
/** Whether a protocol of `n` steps of `shape` checks without an error. */
async function fits(tsc: string, shape: Shape, n: number): Promise<boolean> {
  const m = await measure(tsc, await write(`${shape}-${n}`, source(shape, n)));
  return m.crash === undefined && m.errors.length === 0;
}

if (values.limit !== undefined) {
  // The largest size up to `limit` that checks, by bisection: a size that
  // fails is assumed to fail for every larger one.
  const max = Number(values.limit);
  for (const compiler of compilers) {
    console.log(`\n${compiler.name}: the most steps that check, up to ${max}`);
    for (const shape of shapes) {
      let limit: string;
      if (await fits(compiler.path, shape, max)) limit = `${max} or more`;
      else {
        let low = 1;
        let high = max;
        while (high - low > 1) {
          const middle = Math.floor((low + high) / 2);
          if (await fits(compiler.path, shape, middle)) low = middle;
          else high = middle;
        }
        limit = String(low);
      }
      console.log(`  ${shape.padEnd(9)} ${limit}`);
    }
  }
  Deno.exit(0);
}

for (const compiler of compilers) {
  const base = await measure(compiler.path, baselineFile);
  console.log(
    `\n${compiler.name}: baseline ${base.instantiations} instantiations, check ${
      base.checkSeconds.toFixed(2)
    } s${base.errors.length ? `, errors ${base.errors.join(" ")}` : ""}`,
  );
  console.log(
    `  ${"shape".padEnd(9)} ${"steps".padStart(5)} ${
      "instantiations".padStart(14)
    } ${"per step".padStart(9)} ${"types".padStart(8)} ${
      "check s".padStart(8)
    } ${"memory MB".padStart(9)}  errors`,
  );
  for (const shape of shapes) {
    for (const n of sizes) {
      const file = await write(`${shape}-${n}`, source(shape, n));
      const m = await measure(compiler.path, file);
      if (m.crash !== undefined) {
        console.log(
          `  ${shape.padEnd(9)} ${
            String(n).padStart(5)
          }  the compiler crashed: ${m.crash}`,
        );
        continue;
      }
      const instantiations = m.instantiations - base.instantiations;
      console.log(
        `  ${shape.padEnd(9)} ${String(n).padStart(5)} ${
          String(instantiations).padStart(14)
        } ${String(Math.round(instantiations / n)).padStart(9)} ${
          String(m.types - base.types).padStart(8)
        } ${(m.checkSeconds - base.checkSeconds).toFixed(2).padStart(8)} ${
          (m.memoryKb / 1000).toFixed(0).padStart(9)
        }  ${m.errors.join(" ") || "-"}`,
      );
    }
  }
}
