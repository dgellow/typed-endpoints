/**
 * The adversarial corpus (`e2e_tests/corpus/cases.ts`), Python side: the
 * FastAPI module and the client of every case, through what the fixture's
 * modules go through.
 *
 * Run by `./scripts/test-python`, from the repository, with the uv project
 * (`e2e_tests/python`): the modules are written there as `corpus_*.py`,
 * so that its configuration of ruff and pyright applies, and removed
 * after.
 */

import { CASES, type Target } from "../corpus/cases.ts";
import { generate, type Outcome, report } from "../corpus/judge.ts";

const [project] = Deno.args;
if (!project) throw new Error("usage: corpus.ts <uv project>");

const PYTHON_TARGETS = ["fastapi", "python-client"] as const;
const moduleOf = (name: string, target: Target) =>
  `corpus_${name}_${target === "fastapi" ? "server" : "client"}`;

async function uv(...args: string[]): Promise<string> {
  const { stdout } = await new Deno.Command("uv", {
    args: ["run", "--frozen", "--quiet", ...args],
    cwd: project,
    stdout: "piped",
    stderr: "null",
  }).output();
  return new TextDecoder().decode(stdout);
}

const codes = new Map<string, Set<string>>();
const throws = new Map<string, string>();
const add = (module: string, code: string) =>
  codes.get(module)?.add(code) ?? codes.set(module, new Set([code]));

const written: string[] = [];
try {
  for (const item of CASES) {
    for (const target of PYTHON_TARGETS) {
      const module = moduleOf(item.name, target);
      const result = generate(item, target);
      if ("throws" in result) {
        throws.set(module, result.throws);
        continue;
      }
      await Deno.writeTextFile(`${project}/${module}.py`, result.text);
      written.push(module);
      codes.set(module, new Set());
    }
  }
  const files = written.map((module) => `${module}.py`);
  const moduleOfFile = (file: string) =>
    file.replace(/^.*\//, "").replace(/\.py$/, "");

  // Laid out as ruff lays it out.
  for (
    const match of (await uv("ruff", "format", "--check", ...files))
      .matchAll(/^Would reformat: (.*)$/gm)
  ) add(moduleOfFile(match[1]), "ruff-format");

  // Every rule of ruff.
  const lint = JSON.parse(
    (await uv("ruff", "check", "--output-format=json", ...files)) || "[]",
  ) as { code: string | null; filename: string }[];
  for (const issue of lint) {
    add(moduleOfFile(issue.filename), issue.code ?? "ruff-syntax");
  }

  // pyright, strict.
  const checked = JSON.parse(await uv("pyright", "--outputjson", ...files)) as {
    generalDiagnostics: {
      file: string;
      severity: string;
      rule?: string | undefined;
    }[];
  };
  for (const diagnostic of checked.generalDiagnostics) {
    if (diagnostic.severity !== "error") continue;
    add(moduleOfFile(diagnostic.file), diagnostic.rule ?? "pyright");
  }

  // Imported: what Python only finds when the module runs.
  for (const module of written) {
    const failure = (await uv(
      "python",
      "-c",
      `import importlib, sys
try:
    importlib.import_module(${JSON.stringify(module)})
except Exception as error:  # noqa: BLE001
    print(type(error).__name__)`,
    )).trim();
    if (failure !== "") add(module, `import:${failure}`);
  }
} finally {
  for (const module of written) {
    await Deno.remove(`${project}/${module}.py`).catch(() => {});
  }
}

report(CASES.flatMap((item) =>
  PYTHON_TARGETS.map((target) => {
    const module = moduleOf(item.name, target);
    const outcome: Outcome = throws.has(module)
      ? { throws: throws.get(module), codes: [] }
      : { codes: [...codes.get(module) ?? []].sort() };
    return { item, target, outcome };
  })
));
