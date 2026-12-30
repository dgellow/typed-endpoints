/**
 * Vite Integration
 *
 * Plugins that write generated files from the route definitions, in
 * `vite build` and in `vite dev`:
 *
 * - openApiPlugin() — the OpenAPI spec of the public routes
 * - typesPlugin() — TypeScript types, the client's `Api`, or the route table
 * - protocolTypesPlugin() — branded TypeScript types of a protocol module
 *
 * Each writes its file when the build or the dev server starts
 * (`buildStart`), so that the code being built can import it. In `vite dev`
 * it writes it again when a file it reads changes. A file is written only
 * when its content changes, and is replaced whole: a reader sees the old
 * file or the new one.
 *
 * A plugin is declared by the members it has (`VitePlugin`), not with
 * Vite's own `Plugin` type: an application's Vite is the version its
 * framework asks for (Fresh's plugin asks for Vite 7), and a `Plugin` of
 * another version is not one of its plugins.
 *
 * @module
 */

import { realpath, stat } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { isDraftOf, writeGenerated } from "../core/generated_file.ts";
import {
  generateOpenApiSpec,
  type GeneratorOptions,
} from "../contract/openapi.ts";
import { isDeno } from "../core/runtime.ts";
import { generateProtocolTypesFromModule } from "../tsgen/protocol.ts";
import { generateTypes, type TypeGenOptions } from "../tsgen/generate.ts";

/**
 * The dev server, by what the plugins read of it: its root and logger,
 * and the watcher of its files.
 */
export interface ViteDevServerLike {
  readonly config: {
    readonly root: string;
    readonly logger: {
      info(message: string, options?: { timestamp?: boolean }): void;
      error(message: string, options?: { timestamp?: boolean }): void;
    };
  };
  readonly watcher: {
    add(paths: string | readonly string[]): unknown;
    on(
      event: "all",
      listener: (event: string, path: string) => void,
    ): unknown;
  };
}

/**
 * A Vite plugin, by the hooks these plugins have. Any Vite from 7 on
 * takes it as one of its plugins: the type names no type of Vite's, so it
 * is the same whatever version the application has.
 */
export interface VitePlugin {
  readonly name: string;
  configResolved(config: { readonly command: "build" | "serve" }): void;
  buildStart(): Promise<void>;
  configureServer(server: ViteDevServerLike): Promise<void>;
}

/** What every plugin takes besides what it generates. */
export interface GeneratingPluginOptions {
  /**
   * Fail `vite build` when the file cannot be generated, naming the file
   * and the error. Default: true. `false` logs the error and lets the
   * build finish without the file, or with the one of an earlier build.
   * In `vite dev` an error is always logged and the server goes on: the
   * file is written again at the next change that fixes it.
   */
  readonly failOnError?: boolean | undefined;
  /**
   * More paths whose changes regenerate the file in `vite dev`, besides
   * the routes directories (or the protocol module's directory): the
   * modules the routes import from elsewhere.
   */
  readonly watch?: readonly string[] | undefined;
}

/** Options of `openApiPlugin()`. */
export interface OpenApiPluginOptions
  extends GeneratorOptions, GeneratingPluginOptions {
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

/** Options of `typesPlugin()`. */
export interface TypesPluginOptions
  extends Omit<TypeGenOptions, "output">, GeneratingPluginOptions {
  /** Output path of the generated module. */
  readonly output: string;
}

/** Options of `protocolTypesPlugin()`. */
export interface ProtocolTypesPluginOptions extends GeneratingPluginOptions {
  /** Path to the protocol module file */
  readonly protocolModule: string;
  /** Output path for the generated types. Default: src/protocol-types.ts */
  readonly outputPath?: string | undefined;
  /** Path to deno.json config (for import map resolution) */
  readonly config?: string | undefined;
}

/**
 * Vite plugin that writes the OpenAPI spec of the routes marked `public`,
 * and of the protocols of the modules `protocols` names (`x-protocols`).
 */
export function openApiPlugin(options: OpenApiPluginOptions = {}): VitePlugin {
  const {
    outputPath = "static/openapi.json",
    failOnError = true,
    watch = [],
    ...generatorOptions
  } = options;
  const strict = generatorOptions.strict ?? failOnError;
  const routesDirs = generatorOptions.routesDirs ??
    [generatorOptions.routesDir ?? "routes/api"];
  return generatingPlugin({
    name: "typed-endpoints-openapi",
    output: outputPath,
    failOnError,
    // A protocol module's directory, as protocolTypesPlugin() watches it.
    watched: [
      ...routesDirs,
      ...(generatorOptions.protocols ?? []).map((path) => dirname(path)),
      ...watch,
    ],
    config: generatorOptions.config,
    generate: async (config) =>
      JSON.stringify(
        await generateOpenApiSpec({ ...generatorOptions, strict, config }),
        null,
        2,
      ) + "\n",
  });
}

/**
 * Vite plugin that writes the types of the routes: flat types, the
 * client's `Api` and route table, or the route table of the HTTP executor
 * (`format`), as the CLI does.
 */
export function typesPlugin(options: TypesPluginOptions): VitePlugin {
  const { output, failOnError = true, watch = [], ...typeOptions } = options;
  return generatingPlugin({
    name: "typed-endpoints-types",
    output,
    failOnError,
    watched: [...(typeOptions.routesDirs ?? ["routes/api"]), ...watch],
    config: typeOptions.config,
    generate: (config) => generateTypes({ ...typeOptions, config }),
  });
}

/**
 * Vite plugin that writes the branded types of a protocol module.
 */
export function protocolTypesPlugin(
  options: ProtocolTypesPluginOptions,
): VitePlugin {
  const {
    protocolModule,
    outputPath = "src/protocol-types.ts",
    config,
    failOnError = true,
    watch = [],
  } = options;
  return generatingPlugin({
    name: "typed-endpoints-protocol-types",
    output: outputPath,
    source: protocolModule,
    failOnError,
    watched: [dirname(protocolModule), ...watch],
    config,
    generate: (config) =>
      generateProtocolTypesFromModule(protocolModule, config),
  });
}

/** What a plugin generates, and from what. */
interface Generating {
  readonly name: string;
  /** The file it writes. */
  readonly output: string;
  /** What it is generated from, for an error message. */
  readonly source?: string | undefined;
  readonly failOnError: boolean;
  /** Files and directories whose changes regenerate it in `vite dev`. */
  readonly watched: readonly string[];
  /** The deno.json the options name, if they name one. */
  readonly config: string | undefined;
  /** The content of the file, generated with this deno.json, if any. */
  readonly generate: (config: string | undefined) => Promise<string>;
}

/**
 * A plugin that writes one generated file: when the build or the dev
 * server starts, and in the dev server again after each change to what it
 * is generated from. Runs never overlap; changes during a run make one
 * more run after it.
 */
function generatingPlugin(generating: Generating): VitePlugin {
  const { name, output, source, failOnError } = generating;
  const outputPath = resolve(output);
  let command: "build" | "serve" = "build";
  // In the dev server, on Deno: the deno.json the route files are imported
  // with, each time in a new subprocess, so that a change to a module they
  // import is seen. A process imports a module once.
  let devConfig: string | undefined;

  /** Write the file; return whether it changed. */
  async function write(config = generating.config): Promise<boolean> {
    return writeGenerated(outputPath, await generating.generate(config));
  }

  /** The error of a run, naming the file and what it is generated from. */
  const failure = (error: unknown) =>
    new Error(
      `typed-endpoints: cannot generate ${output}${
        source ? ` from ${source}` : ""
      }: ${messageOf(error)}`,
      { cause: error },
    );

  return {
    name,

    configResolved(config) {
      command = config.command;
    },

    async buildStart() {
      try {
        if (await write()) console.log(`\x1b[32m✓\x1b[0m Generated ${output}`);
      } catch (error) {
        // In the dev server an error is reported and the server goes on.
        if (failOnError && command === "build") throw failure(error);
        console.error(`\x1b[31m✗\x1b[0m ${failure(error).message}`);
      }
    },

    async configureServer(server: ViteDevServerLike) {
      devConfig = generating.config ??
        (isDeno() ? await denoConfigIn(server.config.root) : undefined);
      const realOutputPath = resolve(
        await realpathOrResolved(dirname(outputPath)),
        basename(outputPath),
      );
      const watched = [
        ...new Set(
          await Promise.all(generating.watched.map(realpathOrResolved)),
        ),
      ];
      server.watcher.add(watched);
      let running: Promise<void> | undefined;
      let again = false;
      const regenerate = async () => {
        if (running) {
          again = true;
          return;
        }
        running = (async () => {
          do {
            // Coalesce paired add/change filesystem events from a single save.
            await new Promise((r) => setTimeout(r, 25));
            again = false;
            try {
              if (await write(devConfig)) {
                server.config.logger.info(`Generated ${output}`, {
                  timestamp: true,
                });
              }
            } catch (error) {
              server.config.logger.error(failure(error).message, {
                timestamp: true,
              });
            }
          } while (again);
        })();
        await running;
        running = undefined;
      };
      server.watcher.on("all", (_event, path) => {
        const changed = resolve(path);
        // Its own output is not a reason to write it again.
        if (
          changed === outputPath ||
          changed === realOutputPath ||
          isDraftOf(changed, outputPath) ||
          isDraftOf(changed, realOutputPath)
        ) {
          return;
        }
        if (
          watched.some((dir) =>
            changed === dir || changed.startsWith(dir + sep)
          )
        ) {
          void regenerate();
        }
      });
    },
  };
}

/** Canonical path when `path` exists on disk (avoiding duplicate symlink watch trees on macOS), else `resolve(path)`. */
async function realpathOrResolved(path: string): Promise<string> {
  const resolved = resolve(path);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

/** The deno.json or deno.jsonc of a directory, if it has one. */
async function denoConfigIn(dir: string): Promise<string | undefined> {
  for (const name of ["deno.json", "deno.jsonc"]) {
    const path = resolve(dir, name);
    try {
      await stat(path);
      return path;
    } catch {
      // Not there; the next name.
    }
  }
  return undefined;
}

/** The message of a thrown value, whatever was thrown. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
