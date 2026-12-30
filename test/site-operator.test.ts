import assert from "node:assert/strict";
import { test } from "node:test";
import {
  callOperator,
  parseOperator,
  repairToolRefusal,
  toolRefusal,
} from "../src/site-operator.ts";
import { failingChecks, repairPlan, watchSites } from "../src/site-watch.ts";
import { runSiteJob } from "../src/site-jobs.ts";
import { fakeD1, fakeEnv, fakeKv, fakeRateLimiter } from "./fakes.ts";
import { backupSites, backupTargetsDigest, runSiteBackups } from "../src/site-backup.ts";
import { takeLimit } from "../src/site-repair.ts";
import { convergenceChecks, secretPresence, statusFields } from "../src/site-convergence.ts";
import type { Env } from "../src/env.ts";
import type { SiteOperator } from "../src/ops-types/sites.ts";

const TOKEN = "sample-operator-token-for-tests-only-0000";
const OPERATOR: SiteOperator = {
  path: "/api/operator",
  auth_var: "SAMPLE_OPERATOR_TOKEN",
  repairs: {
    "content-drift": "sync_posts",
    "pages-drift": "sync_pages",
    "ask-index-drift": "sync_ask",
  },
  weekly: ["refresh_citations"],
  secrets: ["GITHUB_TOKEN"],
  backup: false,
};
const SITE = { origin: "https://sample.example.com", operator: OPERATOR };
const ENV = { SAMPLE_OPERATOR_TOKEN: TOKEN } as unknown as Env;

function recorder(answer: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return answer(url, init);
  };
  return { calls, impl };
}

test("a configuration naming run_job, a write tool or sync_status as a repair is refused whole", () => {
  const base = { path: "/api/operator", auth_var: "SAMPLE_OPERATOR_TOKEN" };
  for (const [label, extra, pattern] of [
    [
      "run_job as a repair",
      { repairs: { "media-backup-drift": "run_job" } },
      /run_job is a backup or a job run, not a repair/,
    ],
    ["run_job weekly", { weekly: ["run_job"] }, /run_job is a backup or a job run, not a repair/],
    ["backup not a boolean", { backup: "yes" }, /backup must be true or false/],
    ["a write tool", { repairs: { "content-drift": "save_post" } }, /'save_post' is not a repair/],
    [
      "sync_status as a repair",
      { repairs: { "content-drift": "sync_status" } },
      /sync_status is a read/,
    ],
    [
      "a token that is not an operator token",
      { auth_var: "GITHUB_APP_PRIVATE_KEY" },
      /must name a Capsid Worker secret ending in _OPERATOR_TOKEN/,
    ],
    ["a path off the origin", { path: "https://elsewhere.example.com/x" }, /path must be a path/],
    ["another site's token", { auth_var: "OTHER_OPERATOR_TOKEN" }, /is not sample's token/],
    [
      "a token whose name only starts like this site's",
      { auth_var: "SAMPLEX_OPERATOR_TOKEN" },
      /is not sample's token/,
    ],
    ["an unknown key", { url: "x" }, /'url' is not one of them/],
  ] as const) {
    const got = parseOperator(JSON.stringify({ ...base, ...extra }), "sample");
    assert.equal(got.ok, false, `${label} was accepted`);
    if (!got.ok) assert.match(got.refusal, pattern, label);
  }
  assert.ok(parseOperator(JSON.stringify(base), "sample-mcp").ok);
  assert.equal(parseOperator(JSON.stringify(base), "other-sample").ok, false);
  assert.equal(repairToolRefusal("sync_media"), null);
  assert.equal(repairToolRefusal("refresh_citations"), null);
});

test("the backup tools go only from the backups and only to a site that sets backup: true; nothing else goes as a backup", async () => {
  const { calls, impl } = recorder(() =>
    Response.json({ ok: true, data: { last_ok: "2026-11-06T05:00:00.000Z", age_hours: 2 } }),
  );
  const off = await callOperator(ENV, SITE, "backup_status", impl, { backup: true });
  assert.match(off.error ?? "", /does not set backup: true/);
  const on = { origin: SITE.origin, operator: { ...OPERATOR, backup: true } };
  for (const tool of ["sync_posts", "delete_post"])
    assert.match(
      (await callOperator(ENV, on, tool, impl, { backup: true })).error ?? "",
      /is not a backup tool/,
    );
  assert.match(
    (await callOperator(ENV, on, "run_job", impl)).error ?? "",
    /is a backup or a job run, not a repair/,
    "a repair call cannot reach a backup tool",
  );
  assert.equal(calls.length, 0, "a refused call reached the site");
  const read = await callOperator(ENV, on, "backup_status", impl, { backup: true });
  assert.deepEqual(
    [read.ok, read.data],
    [true, { last_ok: "2026-11-06T05:00:00.000Z", age_hours: 2 }],
  );
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { tool: "backup_status", args: {} });
});

test("run_job and an unknown tool are refused at the Worker before any request, even when a stored configuration names them", async () => {
  const tampered: SiteOperator = {
    ...OPERATOR,
    repairs: {
      ...OPERATOR.repairs,
      "media-backup-drift": "run_job",
      "x-drift": "delete_post",
    },
  };
  const { calls, impl } = recorder(() => Response.json({ ok: true, data: { converged: true } }));
  for (const tool of ["run_job", "delete_post", "sync_unlisted"]) {
    const got = await callOperator(ENV, { origin: SITE.origin, operator: tampered }, tool, impl);
    assert.equal(got.ok, false, `${tool} was called`);
    assert.match(got.error ?? "", /refused by Capsid before any request/);
  }
  assert.match(
    toolRefusal(tampered, "sync_unlisted") ?? "",
    /^sync_unlisted is not in this site's allowlist/,
  );
  assert.deepEqual(calls, [], "a refused tool reached the site");
});

test("with the token unset nothing is called; with it set the call carries it to the site's own route and reads the verdict", async () => {
  const { calls, impl } = recorder((_url, init) =>
    JSON.parse(String(init.body)).tool === "sync_pages"
      ? Response.json({
          ok: true,
          data: { repaired: 2, expected: 14, present: 14, converged: true },
        })
      : Response.json(
          { ok: false, error: "sync_posts could not apply 1 file(s)" },
          { status: 422 },
        ),
  );
  const unset = await callOperator({} as Env, SITE, "sync_pages", impl);
  assert.match(unset.error ?? "", /SAMPLE_OPERATOR_TOKEN is not set, so nothing was called/);
  assert.equal(calls.length, 0);

  const ok = await callOperator(ENV, SITE, "sync_pages", impl);
  assert.deepEqual(
    [ok.ok, ok.converged, ok.expected, ok.present, ok.data],
    [true, true, 14, 14, null],
  );
  assert.equal(calls[0].url, "https://sample.example.com/api/operator");
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { tool: "sync_pages", args: {} });

  const refused = await callOperator(ENV, SITE, "sync_posts", impl);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /answered 422: sync_posts could not apply/);
  assert.ok(!JSON.stringify(refused).includes(TOKEN), "the token reached a result");
});

test("the watcher repairs only when every failing check maps, in the configuration's order", () => {
  const body = {
    ok: false,
    checks: [
      { name: "ask-index-drift", ok: false },
      { name: "content-drift", ok: false },
      { name: "pages-drift", ok: true },
      { name: "no-ok-field" },
    ],
  };
  assert.deepEqual(failingChecks(body), ["ask-index-drift", "content-drift"]);
  assert.deepEqual(repairPlan(failingChecks(body), OPERATOR), {
    tools: ["sync_posts", "sync_ask"],
  });
  const unmapped = repairPlan(["content-drift", "media-backup-drift"], OPERATOR);
  assert.ok("none" in unmapped && /media-backup-drift maps to no repair/.test(unmapped.none));
  assert.ok("none" in repairPlan([], OPERATOR));
});

test("the rate limit: one call a time per site and tool, and a preview counts nothing", async () => {
  const env = fakeEnv({});
  assert.equal(await takeLimit(env, "sample", "sync_posts", false, true), null);
  assert.equal(await takeLimit(env, "sample", "sync_posts", false, true), null, "a peek spends");
  assert.equal(await takeLimit(env, "sample", "sync_posts", false), null);
  assert.match((await takeLimit(env, "sample", "sync_posts", false)) ?? "", /is spent/);
  assert.equal(await takeLimit(env, "sample", "sync_ask", false), null, "per tool");
  assert.equal(await takeLimit(env, "sample", "sync_posts", true), null, "the watcher has its own");
  assert.match(
    (await takeLimit(
      fakeEnv({ RATE_LIMITER: fakeRateLimiter({ failing: true }) }),
      "s",
      "t",
      false,
    )) ?? "",
    /could not be read/,
  );
});

test("the convergence view maps each check to its repair and keeps sync_status's scalars and divergences", () => {
  const checks = convergenceChecks(
    {
      checks: [
        { name: "content-drift", ok: false, detail: "2 posts differ", expected: 42, present: 40 },
        { name: "media-backup-drift", ok: true },
        { bad: 1 },
      ],
    },
    OPERATOR,
  );
  assert.deepEqual(
    checks.map((c) => [c.name, c.ok, c.repair, c.repair_refusal, c.present]),
    [
      ["content-drift", false, "sync_posts", null, 40],
      ["media-backup-drift", true, null, null, null],
    ],
  );
  assert.deepEqual(
    statusFields({
      headSha: "abc",
      d1Posts: 42,
      askConfigured: true,
      nested: { x: 1 },
      divergences: { known: true, list: [] },
    }),
    [
      { key: "headSha", value: "abc" },
      { key: "d1Posts", value: "42" },
      { key: "askConfigured", value: "true" },
      { key: "divergences", value: "none" },
    ],
  );
});

test("secret presence: each expected name set or not, then the Worker's other names", () => {
  assert.deepEqual(
    secretPresence(["GITHUB_TOKEN", "SMOKE_TOKEN"], ["OPERATOR_TOKEN", "GITHUB_TOKEN"]),
    [
      { name: "GITHUB_TOKEN", set: true, expected: true },
      { name: "SMOKE_TOKEN", set: false, expected: true },
      { name: "OPERATOR_TOKEN", set: true, expected: false },
    ],
  );
});

test("a backup click is refused when where it would call changed after its preview, and calls nothing", async () => {
  const db = fakeD1({
    sites: [
      {
        namespace: "sample",
        name: "Sample",
        origin: SITE.origin,
        platform: "cloudflare",
        operator: JSON.stringify({ ...OPERATOR, backup: true }),
      },
    ],
  });
  const env = fakeEnv({ DB: db.db, SAMPLE_OPERATOR_TOKEN: TOKEN });
  const targets = await backupTargetsDigest(await backupSites(env));
  db.sql
    .prepare("UPDATE ops_sites SET operator = json_set(operator, '$.path', '/api/elsewhere')")
    .run();
  let calls = 0;
  const outcome = await runSiteBackups(
    env,
    { actor: "access:admin@example.com", via: "portal", targets },
    async () => {
      calls++;
      return new Response("{}");
    },
  );
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok ? "" : outcome.refusal, /changed after the preview/);
  // A click that carries no digest is refused the same way.
  const bare = await runSiteBackups(env, {
    actor: "access:admin@example.com",
    via: "portal",
    targets: undefined,
  });
  assert.match(bare.ok ? "" : bare.refusal, /changed after the preview/);
  assert.equal(calls, 0);
});

const watched = (operator: Partial<SiteOperator>, healthPath: string | null = null) => [
  {
    namespace: "sample",
    name: "Sample",
    origin: SITE.origin,
    health_path: healthPath,
    operator: { ...OPERATOR, ...operator },
  },
];
const watchEnv = (kv = fakeKv()) =>
  fakeEnv({ DB: fakeD1().db, APP_KV: kv.kv, SAMPLE_OPERATOR_TOKEN: TOKEN });
const noSleep = async () => {};

test("a weekly tool that answers converged: false is not stamped done and raises a finding", async () => {
  const kv = fakeKv();
  const { impl } = recorder(() => Response.json({ ok: true, data: { converged: false } }));
  const report = await watchSites(
    watchEnv(kv),
    watched({}) as never,
    "system:watcher",
    impl,
    new Date("2026-10-10T12:00:00.000Z"),
    noSleep,
  );
  assert.deepEqual(
    report.findings.map((f) => f.fingerprint),
    ["site-weekly-sample-refresh_citations"],
  );
  assert.equal(kv.puts.filter((p) => p.key.startsWith("site-weekly:")).length, 0);
});

test(
  "a watcher pass gives up on an operator call at its own deadline, not the call's five minutes",
  {
    timeout: 5000,
  },
  async () => {
    const impl = (_url: string, init: RequestInit = {}) =>
      new Promise<Response>((_resolve, reject) => {
        // Holds the loop open, as a real request would.
        const held = setTimeout(() => reject(new Error("never answered")), 10_000);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(held);
          reject(new Error("aborted at the pass's deadline"));
        });
      });
    const report = await watchSites(
      watchEnv(),
      watched({}) as never,
      "system:watcher",
      impl,
      new Date("2026-10-10T12:00:00.000Z"),
      noSleep,
      20,
    );
    assert.match(report.lines.join(), /refresh_citations/);
    assert.equal(report.findings.length, 1);
  },
);

test("run_job refuses a backup job's name on a site without backup: true, and only that", async () => {
  const site = (backup: boolean) =>
    fakeEnv({
      DB: fakeD1({
        sites: [
          {
            namespace: "sample",
            name: "Sample",
            origin: SITE.origin,
            platform: "cloudflare",
            operator: JSON.stringify({ ...OPERATOR, backup }),
          },
        ],
      }).db,
      SAMPLE_OPERATOR_TOKEN: TOKEN,
    });
  const { calls, impl } = recorder(() => Response.json({ ok: true, data: { runs: [] } }));
  const run = (env: Env, name: string) =>
    runSiteJob(env, { namespace: "sample", name, actor: "a", via: "chat" }, impl);
  for (const name of ["backup", "media-backup", "backup-uploads"]) {
    const got = await run(site(false), name);
    assert.match(got.ran ? "" : got.refusal, /does not set backup: true/, name);
  }
  assert.equal(calls.length, 0);
  assert.equal((await run(site(false), "prune")).ran, true);
  assert.equal((await run(site(true), "media-backup")).ran, true);
});
