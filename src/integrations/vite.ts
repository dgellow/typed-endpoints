/**
 * Vite Integration
 *
 * Build-time plugins for Vite that run during `vite build` (closeBundle hook).
 *
 * - openApiPlugin() — generates OpenAPI spec files from route definitions
 * - protocolTypesPlugin() — generates branded TypeScript types from protocol modules
 *
 * @module
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Plugin } from "vite";
import { generateOpenApiSpec, type GeneratorOptions } from "../core/openapi.ts";
import { generateProtocolTypesFromModule } from "../protocol/typegen.ts";

/** Options of `openApiPlugin()`. */
export interface OpenApiPluginOptions extends GeneratorOptions {
  /** Output path for the spec file. Default: static/openapi.json */
  readonly outputPath?: string | undefined;
  /**
   * Fail the build when the spec cannot be generated: a route file that
   * cannot be imported, two operations with one `operationId`, an output
   * that cannot be written. Default: true. `false` logs the error and lets
   * the build finish without the spec, or with the one of an earlier build;
   * it also makes `strict` default to false, so that a route that cannot be
   * imported is left out of the spec.
   */
  readonly failOnError?: boolean | undefined;
}

/** Options of `protocolTypesPlugin()`. */
export interface ProtocolTypesPluginOptions {
  /** Path to the protocol module file */
  readonly protocolModule: string;
  /** Output path for the generated types. Default: src/protocol-types.ts */
  readonly outputPath?: string | undefined;
  /** Path to deno.json config (for import map resolution) */
  readonly config?: string | undefined;
  /**
   * Fail the build when the types cannot be generated. Default: true.
   * `false` logs the error and lets the build finish without the types, or
   * with the ones of an earlier build.
   */
  readonly failOnError?: boolean | undefined;
}

/**
 * Vite plugin to generate branded protocol types at build time.
 */
export function protocolTypesPlugin(
  options: ProtocolTypesPluginOptions,
): Plugin {
  const {
    protocolModule,
    outputPath = "src/protocol-types.ts",
    config,
    failOnError = true,
  } = options;

  return {
    name: "typed-endpoints-protocol-types",
    apply: "build",

    async closeBundle() {
      try {
        const output = await generateProtocolTypesFromModule(
          protocolModule,
          config,
        );

        // Ensure output directory exists
        await mkdir(dirname(outputPath), { recursive: true });

        await writeFile(outputPath, output);
        console.log(`\x1b[32m✓\x1b[0m Generated ${outputPath}`);
      } catch (error) {
        const failure = new Error(
          `typed-endpoints: cannot generate ${outputPath} from ${protocolModule}: ${
            messageOf(error)
          }`,
          { cause: error },
        );
        if (failOnError) throw failure;
        console.error(`\x1b[31m✗\x1b[0m ${failure.message}`);
      }
    },
  };
}

/**
 * Vite plugin to generate OpenAPI spec at build time.
 * Only includes routes with public: true.
 */
export function openApiPlugin(options: OpenApiPluginOptions = {}): Plugin {
  const {
    outputPath = "static/openapi.json",
    failOnError = true,
    ...generatorOptions
  } = options;
  const strict = generatorOptions.strict ?? failOnError;

  return {
    name: "typed-endpoints-openapi",
    apply: "build",

    async closeBundle() {
      try {
        const spec = await generateOpenApiSpec({ ...generatorOptions, strict });

        // Ensure output directory exists
        await mkdir(dirname(outputPath), { recursive: true });

        await writeFile(
          outputPath,
          JSON.stringify(spec, null, 2) + "\n",
        );
        console.log(`\x1b[32m✓\x1b[0m Generated ${outputPath}`);
      } catch (error) {
        const failure = new Error(
          `typed-endpoints: cannot generate ${outputPath}: ${messageOf(error)}`,
          { cause: error },
        );
        if (failOnError) throw failure;
        console.error(`\x1b[31m✗\x1b[0m ${failure.message}`);
      }
    },
  };
}

/** The message of a thrown value, whatever was thrown. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
