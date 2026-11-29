/**
 * `vite dev` with the generating plugins, on a project of two routes, as
 * the Vite CLI runs it. Changes a route, then a module a route imports,
 * adds a route that cannot be loaded, removes it, and prints as JSON what
 * the generated files held after each step and what the server logged.
 *
 * The types plugin is given the repository's deno.json, so that it
 * imports the routes in a subprocess each time; the OpenAPI plugin is
 * not, and imports them in this process.
 *
 * Arguments: the root, the deno.json. Run with every permission: Vite
 * reads the environment.
 */

import { createLogger, createServer } from "vite";
import { openApiPlugin, typesPlugin } from "../../../src/integrations/vite.ts";

const [root, config] = Deno.args;
if (!root || !config) throw new Error("usage: dev.ts <root> <deno.json>");
const routes = `${root}/routes/api`;
const client = `${root}/src/api.ts`;
const spec = `${root}/static/openapi.json`;

const route = (fields: string) =>
  `import { z } from "zod";
import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";

export const handler = createApiHandlers({
  GET: endpoint({
    public: true,
    response: z.object({ ${fields} }),
    handler: () => { throw new Error("not called"); },
  }),
});
`;

await Deno.mkdir(routes, { recursive: true });
await Deno.writeTextFile(`${routes}/health.ts`, route("ok: z.boolean()"));
// A route whose schema is in a module of its own.
const model = `${root}/model`;
await Deno.mkdir(model, { recursive: true });
const thing = (fields: string) =>
  `import { z } from "zod";\nexport const Thing = z.object({ ${fields} });\n`;
await Deno.writeTextFile(`${model}/thing.ts`, thing("a: z.string()"));
await Deno.writeTextFile(
  `${routes}/things.ts`,
  `import { createApiHandlers, endpoint } from "@/integrations/fetch.ts";
import { Thing } from "../../model/thing.ts";

export const handler = createApiHandlers({
  GET: endpoint({ response: Thing, handler: () => ({ a: "x" }) }),
});
`,
);

// A protocol the spec lists; its module is in a directory of its own.
const protocols = `${root}/protocols`;
await Deno.mkdir(protocols, { recursive: true });
const protocolModule = (name: string) =>
  `import { z } from "zod";
import { protocol, step } from "@/protocol/index.ts";

export default protocol({
  name: "${name}",
  steps: {
    ping: step({ name: "ping", request: z.object({}), response: z.object({}) }),
  },
  initial: "ping",
  terminal: ["ping"],
});
`;
await Deno.writeTextFile(`${protocols}/session.ts`, protocolModule("First"));

const errors: string[] = [];
const logger = createLogger("error");
const logged = logger.error;
logger.error = (message, options) => {
  errors.push(message);
  logged(message, options);
};

const server = await createServer({
  root,
  configFile: false,
  customLogger: logger,
  server: { port: 0, strictPort: false },
  plugins: [
    typesPlugin({
      routesDirs: [routes],
      output: client,
      format: "client",
      config,
      watch: [model],
    }),
    openApiPlugin({
      routesDir: routes,
      outputPath: spec,
      protocols: [`${protocols}/session.ts`],
    }),
  ],
});
await server.listen();

async function read(path: string): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return undefined;
  }
}

/** Wait until `path` holds something other than `before`. */
async function changed(path: string, before: string | undefined) {
  for (let i = 0; i < 150; i++) {
    const now = await read(path);
    if (now !== undefined && now !== before) return now;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return await read(path);
}

const started = {
  client: await changed(client, undefined),
  spec: await changed(spec, undefined),
};

await Deno.writeTextFile(
  `${routes}/health.ts`,
  route("ok: z.boolean(), uptime: z.number()"),
);
const edited = {
  client: await changed(client, started.client),
  spec: await changed(spec, started.spec),
};

await Deno.writeTextFile(
  `${model}/thing.ts`,
  thing("a: z.string(), b: z.number()"),
);
const imported = { client: await changed(client, edited.client) };

// And when a protocol module the spec lists changes.
await Deno.writeTextFile(`${protocols}/session.ts`, protocolModule("Second"));
const renamed = { spec: await changed(spec, edited.spec) };

await Deno.writeTextFile(
  `${routes}/broken.ts`,
  'throw new Error("the database URL is not set");\n',
);
await new Promise((resolve) => setTimeout(resolve, 2000));
const address = server.resolvedUrls?.local[0];
const alive = address ? (await fetch(address)).status : undefined;
const broken = {
  client: await read(client),
  spec: await read(spec),
  errors: [...errors],
  alive,
};

await Deno.remove(`${routes}/broken.ts`);
await new Promise((resolve) => setTimeout(resolve, 2000));
const repaired = { client: await read(client), spec: await read(spec) };

await server.close();
console.log(
  JSON.stringify({ started, edited, imported, renamed, broken, repaired }),
);
