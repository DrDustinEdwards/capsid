// Prints the explorer's Wrangler config, which the deploy passes with --config. Generated, not committed.
//
//   node explorer/wrangler-config.mjs <assets directory> [--local]
//
// --local leaves the custom domain out, for `wrangler dev`.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [directory, flag] = process.argv.slice(2);
if (!directory)
  throw new Error("usage: node explorer/wrangler-config.mjs <assets directory> [--local]");
const config = {
  name: "capsid",
  // The root wrangler.jsonc.example's date, so `wrangler dev` (the browser spec) serves what deploys.
  compatibility_date: "2026-09-06",
  // request.signal fires on a client disconnect (site-runtime reads it); on by default only from 2026-11-17.
  compatibility_flags: ["enable_request_signal"],
  main: join(dirname(fileURLToPath(import.meta.url)), "worker.mjs"),
  assets: {
    directory: resolve(directory),
    binding: "ASSETS",
    // Every page reaches worker.mjs first; the assets and fonts go straight to the asset server.
    // An address with no file gets dist/404.html from the Worker; /s/x is /s/x/ (src/pages.mjs
    // writes index.html).
    run_worker_first: ["/*", "!/assets/*", "!/fonts/*"],
    not_found_handling: "none",
    html_handling: "auto-trailing-slash",
  },
  workers_dev: false,
  ...(flag === "--local"
    ? {}
    : { routes: [{ pattern: "capsid.dustinedwards.info", custom_domain: true }] }),
};
process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
