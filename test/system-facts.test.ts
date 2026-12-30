import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSystemModel } from "../src/system-model.ts";
import { resourceDrift, resourcesDoc } from "../src/system-resources.ts";
import { bindingOf, userTables, type Binding } from "../src/system-resources-read.ts";
import { toPublicVersions, versionDrift } from "../src/system-versions.ts";
import { systemFactsTick } from "../src/system-facts.ts";
import { fakeEnv, fakeKv } from "./fakes.ts";
import type { SharedCodeView } from "../src/ops-types/feed.ts";

const parsed = parseSystemModel({
  version: 1,
  systems: [
    {
      id: "sample",
      name: "Sample",
      short: "Sample",
      family: "site",
      ring: "used",
      repos: ["example-org/sample"],
      workers: ["sample-web"],
    },
    {
      id: "sample-b",
      name: "Sample B",
      short: "B",
      family: "site",
      ring: "used",
      repos: ["example-org/sample-b"],
      workers: ["sample-b-web", "sample-b-gone"],
    },
  ],
  containers: [
    { id: "sample-db", system: "sample", name: "sample", kind: "database", technology: "D1" },
    {
      id: "sample-files",
      system: "sample",
      name: "sample-files",
      kind: "bucket",
      technology: "R2",
    },
  ],
  relationships: [],
  left_off: [{ repo: "example-org/old", why: "sample", workers: ["old-web"] }],
});
if (!parsed.ok) throw new Error(parsed.problems.join("; "));
const MODEL = parsed.model;
const NOW = new Date("2026-11-03T06:30:00.000Z");

test("PLANT: a variable's value never reaches the document, only its name", () => {
  const raw = [
    { type: "plain_text", name: "SAMPLE_VAR", text: "CANARY-PLAIN" },
    { type: "json", name: "SAMPLE_JSON", json: { canary: "CANARY-JSON" } },
    { type: "secret_text", name: "SAMPLE_SECRET" },
    { type: "d1", name: "DB", id: "d1-id", database_id: "d1-id" },
    { type: "r2_bucket", name: "FILES", bucket_name: "sample-files" },
    { type: "kv_namespace", name: "APP_KV", namespace_id: "kv-id" },
    { type: "durable_object_namespace", name: "ROOM", class_name: "Room", namespace_id: "do-id" },
    { type: "ai", name: "AI", project: "CANARY-OTHER" },
  ];
  const bindings = raw.map(bindingOf).filter((b): b is Binding => b !== null);
  const doc = resourcesDoc(
    MODEL,
    {
      workers: [{ script: "sample-web", bindings }],
      d1: [{ id: "d1-id", name: "sample", tables: ["posts"] }],
      kv: [{ id: "kv-id", title: "sample-kv" }],
      r2: ["sample-files"],
    },
    NOW,
  );
  const text = JSON.stringify(doc);
  assert.ok(!text.includes("CANARY"), `a value reached the document: ${text}`);
  const w = doc.workers[0];
  assert.deepEqual(
    [w.system, w.secrets, w.vars, w.d1, w.kv, w.r2],
    [
      "sample",
      ["SAMPLE_SECRET"],
      ["SAMPLE_JSON", "SAMPLE_VAR"],
      [{ binding: "DB", database: "sample" }],
      [{ binding: "APP_KV", namespace: "sample-kv" }],
      [{ binding: "FILES", bucket: "sample-files" }],
    ],
  );
  assert.deepEqual(
    doc.databases[0].used_by,
    [{ script: "sample-web", system: "sample", binding: "DB" }],
    "who uses a database",
  );
});

test("an FTS5 table's shadow tables are not the database's tables", () => {
  const rows = [
    { name: "posts" },
    { name: "posts_fts", sql: "CREATE VIRTUAL TABLE posts_fts USING fts5(body)" },
    { name: "posts_fts_data" },
    { name: "posts_fts_idx" },
    { name: "posts_drafts" },
  ];
  assert.deepEqual(userTables(rows), ["posts", "posts_fts", "posts_drafts"]);
});

test("PLANT: the drift lines name an unlisted Worker, a listed one that is gone, a store the model lacks or shows wrongly, and an unbound store, never a Preview's store", () => {
  const doc = resourcesDoc(
    MODEL,
    {
      workers: [
        {
          script: "sample-web",
          bindings: [
            { type: "d1", binding: "DB", id: "d1-other" },
            { type: "r2", binding: "FILES", bucket: "sample-uploads" },
          ],
          previews: [{ type: "r2", binding: "FILES", bucket: "sample-preview-files" }],
        },
        { script: "sample-b-web", bindings: [] },
        { script: "stray", bindings: [] },
        { script: "old-web", bindings: [] },
      ],
      d1: [
        { id: "d1-other", name: "sample-other", tables: [] },
        { id: "d1-unused", name: "sample-preview", tables: [] },
      ],
      kv: [],
      r2: ["sample-uploads", "sample-files", "sample-preview-files"],
    },
    NOW,
  );
  const lines = resourceDrift(MODEL, doc).items.map((i) => i.line);
  const has = (part: string) =>
    assert.ok(
      lines.some((l) => l.includes(part)),
      `no line names ${part}: ${lines.join(" | ")}`,
    );
  has("The Worker stray runs in Cloudflare");
  has("lists the Worker sample-b-gone for sample-b");
  has("bind the D1 database sample-other");
  has("shows the D1 database sample in sample");
  has("bind the R2 bucket sample-uploads");
  has("The D1 database sample-preview is bound by no Worker");
  has("The R2 bucket sample-files is bound by no Worker");
  assert.ok(!lines.some((l) => l.includes("old-web")), "a Worker left off the map is not drift");
  // A bucket only a Preview binds is in use, and is not a store the model must draw.
  assert.ok(
    !lines.some((l) => l.includes("sample-preview-files")),
    "a Preview's bucket is not drift",
  );
});

test("a Worker whose settings could not be read never makes a store look unbound", () => {
  const doc = resourcesDoc(
    MODEL,
    {
      workers: [{ script: "sample-web", bindings: "HTTP 500" }],
      d1: [{ id: "d1-unused", name: "sample-preview", tables: [] }],
      kv: [],
      r2: ["sample-files"],
    },
    NOW,
  );
  const lines = resourceDrift(MODEL, doc).items.map((i) => i.line);
  assert.ok(
    lines.some((l) => l.includes("The settings of the Worker sample-web could not be read")),
    lines.join(" | "),
  );
  assert.ok(!lines.some((l) => l.includes("bound by no Worker")), lines.join(" | "));
  assert.ok(!lines.some((l) => l.includes("none of its Workers binds it")), lines.join(" | "));
});

function view(users: SharedCodeView["packages"][number]["users"]): SharedCodeView {
  const pkg = {
    name: "Kit",
    repo: "example-org/kit",
    registry: "git" as const,
    latest: "v0.5.0",
    tags_error: null,
    version: null,
    untagged: false,
    private: false,
    npm_latest: null,
    npm_note: null,
    manifest_error: null,
    users,
    behind: 0,
    local_copies: [],
    local_left: 0,
  };
  return {
    generated: NOW.toISOString(),
    configured: true,
    error: null,
    apps_read: 2,
    apps_failed: [],
    packages: [pkg],
  };
}
const user = (system: string, where: string, pinned: string, behind: number) => ({
  namespace: system,
  name: system,
  system,
  repo: `example-org/${system}`,
  where,
  pinned,
  behind,
  via_old_name: false,
});

test("PLANT: a repo on two versions is drift at once, a pin behind only after three days, and a private system's paths stay private", () => {
  const v = view([
    user("sample", "package.json", "v0.5.0", 0),
    user("sample", "apps/old/package.json", "v0.3.0", 2),
    user("sample-b", "package.json", "v0.4.0", 1),
  ]);
  const first = versionDrift(v, {}, NOW);
  assert.equal(first.items.filter((i) => i.line.includes("installs 2 versions of Kit")).length, 1);
  assert.equal(
    first.items.filter((i) => i.line.includes("behind")).length,
    0,
    "a new pin behind has its grace",
  );
  const later = versionDrift(v, first.since, new Date(NOW.getTime() + 3 * 86_400_000));
  assert.ok(
    later.items.some((i) =>
      i.line.includes(
        "example-org/sample-b pins Kit v0.4.0 in package.json, 1 release behind v0.5.0 for 3 days",
      ),
    ),
  );
  const doc = toPublicVersions(
    v,
    MODEL,
    new Map([
      ["example-org/sample", false],
      ["example-org/sample-b", true],
    ]),
    "2026-11-03",
  );
  assert.deepEqual(
    doc.systems.map((s) => [s.system, s.pins.map((p) => p.where ?? null)]),
    [
      ["sample", ["package.json", "apps/old/package.json"]],
      ["sample-b", [null]],
    ],
  );
});

test("PLANT: a pin moved back since last night, and a repo that runs no no-bloat check, are drift at once", () => {
  const night = (pinned: string) =>
    view([
      user("sample", ".github/workflows (2 uses)", pinned, 0),
      user("sample", "package.json", pinned, 0),
    ]);
  const first = versionDrift(night("v0.42.0"), {}, NOW);
  assert.equal(first.since["pin|example-org/sample|Kit|.github/workflows"], "v0.42.0");
  const back = versionDrift(night("v0.39.0"), first.since, new Date(NOW.getTime() + 86_400_000));
  assert.deepEqual(
    back.items.map((i) => i.line).filter((l) => l.includes("moved Kit back")),
    [
      "example-org/sample moved Kit back from v0.42.0 to v0.39.0 in .github/workflows: an older release runs an older check. Move it forward, or find who moved it.",
      "example-org/sample moved Kit back from v0.42.0 to v0.39.0 in package.json: an older release runs an older check. Move it forward, or find who moved it.",
    ],
  );
  assert.equal(versionDrift(night("v0.43.0"), first.since, NOW).items.length, 0);
  const off = {
    ...night("v0.42.0"),
    no_bloat_off: [
      {
        namespace: "sample",
        repo: "example-org/sample",
        line: "example-org/sample runs no no-bloat check",
      },
    ],
  };
  assert.deepEqual(
    versionDrift(off, {}, NOW).items.map((i) => i.line),
    ["example-org/sample runs no no-bloat check"],
  );
});

test("a versions view with a read error publishes nothing and the build reports a failure", async () => {
  const kv = fakeKv();
  const out = await systemFactsTick(
    fakeEnv({ APP_KV: kv.kv }),
    NOW,
    {
      sharedCode: async () => ({ ...view([]), configured: false, error: "D1_ERROR: sample" }),
      listRepos: async () => ({ repos: [] }),
      resources: async () => {
        throw new Error("not read here");
      },
    },
    MODEL,
  );
  assert.equal(out.ran && out.failed, true);
  assert.match(out.note, /versions failed: D1_ERROR: sample/);
  assert.equal(kv.puts.filter((p) => /version|behind/.test(p.key)).length, 0);
});
