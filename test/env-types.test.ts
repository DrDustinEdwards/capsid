import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// A stale generated worker-configuration.d.ts would type undeclared bindings or miss declared
// ones, so names are compared both ways, with the count asserted so an empty parse cannot pass.

const TYPES = {
  d1_databases: "D1Database",
  kv_namespaces: "KVNamespace",
  r2_buckets: "R2Bucket",
  ai_search_namespaces: "AiSearchNamespace",
} as const;

function exampleBindings(): Map<string, string> {
  const text = readFileSync(join(ROOT, "wrangler.jsonc.example"), "utf8");
  // Line comments only start a line here; "//" inside a string value (a URL) is kept.
  const json = text.replace(/^\s*\/\/.*$/gm, "");
  const config = JSON.parse(json.replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>;
  const found = new Map<string, string>();
  for (const [key, type] of Object.entries(TYPES)) {
    for (const entry of (config[key] ?? []) as Array<{ binding: string }>)
      found.set(entry.binding, type);
  }
  const objects = (config.durable_objects ?? {}) as { bindings?: Array<{ name: string }> };
  for (const entry of objects.bindings ?? []) found.set(entry.name, "DurableObjectNamespace");
  for (const entry of (config.send_email ?? []) as Array<{ name: string }>)
    found.set(entry.name, "SendEmail");
  const ai = config.ai as { binding?: string } | undefined;
  if (ai?.binding) found.set(ai.binding, "Ai");
  for (const name of Object.keys((config.vars ?? {}) as object)) found.set(name, "var");
  return found;
}

function generatedBindings(): Map<string, string> {
  const text = readFileSync(join(ROOT, "worker-configuration.d.ts"), "utf8");
  const body = /interface __BaseEnv_Env \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
  const found = new Map<string, string>();
  for (const line of body.split("\n")) {
    const m = /^\s*(\w+): (.+?)(?: \/\*.*\*\/)?;$/.exec(line);
    if (!m) continue;
    // A Durable Object binding is typed by its class: DurableObjectNamespace<import("./src/index").CronLock>.
    const type = m[2].replace(/^DurableObjectNamespace<.*>$/, "DurableObjectNamespace");
    found.set(
      m[1],
      [...Object.values(TYPES), "DurableObjectNamespace", "Ai", "SendEmail"].includes(type)
        ? type
        : "var",
    );
  }
  return found;
}

test("worker-configuration.d.ts declares exactly the bindings and vars wrangler.jsonc.example does", () => {
  const example = exampleBindings();
  const generated = generatedBindings();
  assert.ok(example.size >= 6, `read only ${example.size} bindings from the example`);
  assert.deepEqual(
    [...generated].sort(),
    [...example].sort(),
    "run `npm run types` and commit worker-configuration.d.ts",
  );
});
