/**
 * The code generation benchmark: run by `scripts/bench-codegen`.
 *
 * For each size, a routes directory is written (`bench_routes.ts`), and a
 * fresh process extracts its contract once and renders every target from
 * it, a few times each. A fresh process per size, because a route module
 * is imported once per process: a second extraction would time the module
 * cache.
 *
 * It prints numbers and asserts nothing. The SHA-256 of each output is
 * printed so that two runs (before and after a change) can be compared for
 * identical output.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { generateContract } from "../src/contract/index.ts";
import { renderFastApi } from "../src/python/fastapi.ts";
import { renderPythonClient } from "../src/python/client.ts";
import { renderAxum } from "../src/rust/axum.ts";
import { renderRustClient } from "../src/rust/client.ts";
import type { Contract } from "../src/contract/index.ts";
import { writeBenchRoutes } from "./bench_routes.ts";

const TARGETS: Readonly<Record<string, (contract: Contract) => string>> = {
  fastapi: renderFastApi,
  "python-client": renderPythonClient,
  axum: renderAxum,
  "rust-client": renderRustClient,
};

/** What a child process reports for one size. */
interface Report {
  readonly operations: number;
  readonly extractMs: number;
  readonly contractMb: number;
  readonly contractSha256: string;
  readonly heapAfterExtractMb: number;
  readonly targets: readonly {
    readonly name: string;
    readonly ms: readonly number[];
    readonly outputMb: number;
    readonly heapMb: number;
    readonly sha256: string;
    readonly error?: string | undefined;
  }[];
}

const mb = (bytes: number) => bytes / 1e6;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Extract `dir` once and render each target `reps` times. */
async function child(dir: string, reps: number): Promise<Report> {
  const start = performance.now();
  const contract = await generateContract({
    routesDirs: [join(dir, "routes", "api")],
  });
  const extractMs = performance.now() - start;
  const heapAfterExtract = Deno.memoryUsage().heapUsed;

  const targets: Report["targets"][number][] = [];
  for (const [name, render] of Object.entries(TARGETS)) {
    const ms: number[] = [];
    let output = "";
    let heap = 0;
    try {
      for (let i = 0; i < reps; i++) {
        const before = Deno.memoryUsage().heapUsed;
        const t = performance.now();
        output = render(contract);
        ms.push(performance.now() - t);
        heap = Math.max(heap, Deno.memoryUsage().heapUsed - before);
      }
      targets.push({
        name,
        ms,
        outputMb: mb(output.length),
        heapMb: mb(heap),
        sha256: await sha256(output),
      });
    } catch (error) {
      targets.push({
        name,
        ms,
        outputMb: 0,
        heapMb: 0,
        sha256: "",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const json = JSON.stringify(contract);
  return {
    operations: contract.operations.length,
    extractMs,
    contractMb: mb(json.length),
    contractSha256: await sha256(json),
    heapAfterExtractMb: mb(heapAfterExtract),
    targets,
  };
}

const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

function print(resources: number, report: Report): void {
  console.log(
    `\n${resources} resources, ${report.operations} operations: extraction ${
      report.extractMs.toFixed(0)
    } ms, contract ${report.contractMb.toFixed(2)} MB (sha256 ${
      report.contractSha256.slice(0, 16)
    }), heap after ${report.heapAfterExtractMb.toFixed(0)} MB`,
  );
  for (const target of report.targets) {
    if (target.error !== undefined) {
      console.log(`  ${target.name.padEnd(14)} fails: ${target.error}`);
      continue;
    }
    console.log(
      `  ${target.name.padEnd(14)} median ${
        median(target.ms).toFixed(0).padStart(6)
      } ms (${target.ms.map((t) => t.toFixed(0)).join(" / ")}), output ${
        target.outputMb.toFixed(2)
      } MB, heap +${target.heapMb.toFixed(0)} MB, sha256 ${
        target.sha256.slice(0, 16)
      }`,
    );
  }
}

const { values } = parseArgs({
  args: Deno.args,
  options: {
    sizes: { type: "string", default: "120,400" },
    reps: { type: "string", default: "3" },
    child: { type: "string" },
  },
});
const reps = Number(values.reps);

if (values.child !== undefined) {
  console.log(JSON.stringify(await child(values.child, reps)));
} else {
  console.log(
    `Deno ${Deno.version.deno}, V8 ${Deno.version.v8}; ${reps} renderings per target`,
  );
  for (const resources of values.sizes.split(",").map(Number)) {
    const dir = await mkdtemp(join(tmpdir(), "bench-codegen-"));
    try {
      await writeBenchRoutes(dir, resources);
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--allow-read",
          "--allow-env",
          import.meta.filename!,
          "--child",
          dir,
          "--reps",
          String(reps),
        ],
        stderr: "inherit",
      }).output();
      if (!output.success) throw new Error(`the run of ${resources} failed`);
      const lines = new TextDecoder().decode(output.stdout).trim().split("\n");
      print(resources, JSON.parse(lines.at(-1) ?? "{}") as Report);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
