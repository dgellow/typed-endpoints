/**
 * `vite build` of an empty page with one of the build-time plugins, as the
 * Vite CLI runs it: a plugin that throws fails the build, and this process
 * exits non-zero with the error.
 *
 * Arguments: the root, `openapi` or `protocol`, the plugin's options as
 * JSON. Run with every permission: Vite reads the environment.
 */

import { build } from "vite";
import {
  openApiPlugin,
  protocolTypesPlugin,
} from "../../../src/integrations/vite.ts";

const [root, plugin, options] = Deno.args;
if (!root || !plugin || !options) {
  throw new Error("usage: build.ts <root> <openapi|protocol> <options>");
}
await Deno.writeTextFile(
  `${root}/index.html`,
  '<script type="module" src="./main.js"></script>\n',
);
await Deno.writeTextFile(`${root}/main.js`, "export {};\n");
await build({
  root,
  logLevel: "error",
  plugins: [
    plugin === "openapi"
      ? openApiPlugin(JSON.parse(options))
      : protocolTypesPlugin(JSON.parse(options)),
  ],
});
