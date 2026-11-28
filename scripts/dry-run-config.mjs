// A wrangler.jsonc for `wrangler deploy --dry-run`, built offline: `npm run types` generates worker-configuration.d.ts from it, because the real file is gitignored and CI holds no credential for ci-config.mjs.
// Not ci-config.mjs: nothing is resolved or verified; pinned ids just replace the example's placeholders. Never use it to deploy: it writes wrangler.dryrun.jsonc (named with --config) so a developer's real wrangler.jsonc is not overwritten.

import { readFileSync, writeFileSync } from "node:fs";
import { fillExample } from "./bindings.mjs";

const OUT = "wrangler.dryrun.jsonc";

let config;
try {
  config = fillExample(readFileSync("wrangler.jsonc.example", "utf8"));
} catch (err) {
  console.error(`dry-run-config: ${err.message}; fix bindings.mjs and the example together.`);
  process.exit(1);
}

// Remove the dashboard assets block: the dry run measures the Worker bundle and the build job builds no dashboard. A missing marker fails loudly.
const ASSETS = /\n[ \t]*\/\/ ASSETS-BEGIN\n[\s\S]*?\n[ \t]*\/\/ ASSETS-END\n/;
if (!ASSETS.test(config)) {
  console.error(
    "dry-run-config: wrangler.jsonc.example has no ASSETS-BEGIN / ASSETS-END block to remove; fix this script and the example together.",
  );
  process.exit(1);
}
config = config.replace(ASSETS, "\n");

writeFileSync(OUT, config);
console.log(
  `dry-run-config: wrote ${OUT} from wrangler.jsonc.example with its pinned values, no network, no secrets`,
);
