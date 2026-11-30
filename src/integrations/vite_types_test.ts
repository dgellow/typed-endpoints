/**
 * The plugins are plugins of every Vite an application may have: Vite 8,
 * and Vite 7, which Fresh's Vite plugin asks for. Checked by the type
 * checker when this file is: a `Plugin` of Vite 8 is not a plugin of Vite
 * 7 (their `hotUpdate` hooks differ), so the plugins are declared by the
 * members they have (`VitePlugin`), and these assignments say both Vites
 * take that.
 */

import { assertEquals } from "@std/assert";
import type { PluginOption as Vite8Plugin } from "vite";
import type { PluginOption as Vite7Plugin } from "vite7";
import { openApiPlugin, protocolTypesPlugin, typesPlugin } from "./vite.ts";

const plugins = [
  openApiPlugin({ outputPath: "static/openapi.json" }),
  typesPlugin({ format: "client", output: "src/api.ts" }),
  protocolTypesPlugin({ protocolModule: "src/protocol.ts" }),
];

export const vite8: Vite8Plugin[] = plugins;
export const vite7: Vite7Plugin[] = plugins;

Deno.test("vite: every plugin has a name, the hooks it needs, and nothing of Vite's", () => {
  for (const plugin of plugins) {
    assertEquals(typeof plugin.name, "string");
    assertEquals(typeof plugin.configResolved, "function");
    assertEquals(typeof plugin.buildStart, "function");
    assertEquals(typeof plugin.configureServer, "function");
  }
});
