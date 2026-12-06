import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeEnv, fakeKv, withFetch, type FetchCall, type Route } from "./fakes.ts";
import { gatherFindings } from "../src/watcher-gather.ts";
import { type WatcherCheck } from "../src/watcher-checks.ts";
import { type Finding } from "../src/watcher-detect.ts";

const OWNER = "DrDustinEdwards";
const REPO = "capsid";
const MASTER = "a".repeat(40);
const DEPLOYED = "b".repeat(40);
const LIVE_SCHEMA = "0015_sample_table.sql";
const NEWER = "0016_sample_index.sql";

function healthDb(schema: string, repos = [{ repo: `${OWNER}/${REPO}`, label: "primary" }]) {
  const stmt = (sql: string) => {
    const first = async () => {
      if (sql.includes("SELECT 1 AS ok")) return { ok: 1 };
      if (sql.includes("documents_fts")) return { path: "conventions.md" };
      if (sql.includes("d1_migrations")) return { name: schema };
      if (sql.includes("FROM namespaces")) return { repos: JSON.stringify(repos) };
      throw new Error(`fake D1 has no answer for: ${sql.slice(0, 60)}`);
    };
    const all = async () => {
      if (sql.includes("SELECT namespace, repos FROM namespaces"))
        return { results: [{ namespace: REPO, repos: JSON.stringify(repos) }] };
      throw new Error(`fake D1 has no rows for: ${sql.slice(0, 60)}`);
    };
    const bound = { first, all, run: all };
    return { ...bound, bind: () => bound };
  };
  return { prepare: stmt };
}

function env(schema: string, repos?: Array<{ repo: string; label: string }>) {
  const kv = fakeKv({ seedToken: true, seed: { "backup:last-ok": new Date().toISOString() } });
  return fakeEnv({
    DB: healthDb(schema, repos),
    APP_KV: kv.kv,
    BUILD_SHA: DEPLOYED,
    GITHUB_APP_CLIENT_ID: "x",
    GITHUB_APP_PRIVATE_KEY: "x",
  });
}

const commit = (sha: string) => ({
  sha,
  commit: { message: "m", author: { name: "a", date: "2026-09-16T00:00:00Z" } },
});
const entry = (name: string) => ({
  path: `migrations/${name}`,
  type: "file",
  size: 1,
  sha: "c".repeat(40),
});
const routes: Record<string, Route> = {
  [`GET /repos/${OWNER}/${REPO}`]: { body: { default_branch: "master" } },
  [`GET /repos/${OWNER}/${REPO}/commits/master`]: { body: commit(MASTER) },
  [`GET /repos/${OWNER}/${REPO}/commits`]: { body: [commit(MASTER)] },
  [`GET /repos/${OWNER}/${REPO}/contents/migrations`]: {
    body: [entry(LIVE_SCHEMA), entry(NEWER), { ...entry("README.md") }],
  },
};

async function gather(
  schema: string,
  repos?: Array<{ repo: string; label: string }>,
  extra: Record<string, Route> = {},
): Promise<{
  found: Finding[];
  ran: ReadonlySet<WatcherCheck>;
  failures: string[];
  calls: FetchCall[];
}> {
  const failures: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    failures.push(args.map(String).join(" "));
  };
  let found: Finding[] = [];
  let ran: ReadonlySet<WatcherCheck> = new Set();
  let calls: FetchCall[] = [];
  try {
    await withFetch({ ...routes, ...extra }, async (made) => {
      calls = made;
      ({ findings: found, ran } = await gatherFindings(env(schema, repos), new Date()));
    });
  } finally {
    console.error = original;
  }
  return { found, ran, failures, calls };
}

const fingerprints = (found: Finding[]) => found.map((f) => f.fingerprint);

const headRuns = (status: string, conclusion: string | null): Record<string, Route> => ({
  [`GET /repos/${OWNER}/${REPO}/actions/runs`]: (_body, params) => ({
    body: {
      workflow_runs:
        params.get("head_sha") === MASTER
          ? [
              {
                id: 1,
                name: "CI",
                head_sha: MASTER,
                status,
                conclusion,
                event: "push",
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                html_url: "u",
              },
            ]
          : [],
    },
  }),
});

test("a deploy-drift finding waits while master head's CI run is in progress, and the check is left un-judged", async () => {
  const { found, ran, calls } = await gather(NEWER, undefined, headRuns("in_progress", null));
  assert.ok(
    calls.some((c) => c.path.endsWith("/actions/runs") && c.search.includes(`head_sha=${MASTER}`)),
    "the watcher never read master head's CI run",
  );
  assert.ok(
    !fingerprints(found).some((f) => f.startsWith("deploy-drift-")),
    JSON.stringify(fingerprints(found)),
  );
  assert.ok(!ran.has("master head"), "a deploy in flight must not clear an open drift finding");
});

test("a deploy-drift finding is found when master head's CI run failed", async () => {
  const { found, ran, failures } = await gather(NEWER, undefined, headRuns("completed", "failure"));
  assert.deepEqual(
    failures.filter((f) => f.includes("master head")),
    [],
  );
  const drift = found.find((f) => f.fingerprint === `deploy-drift-${MASTER.slice(0, 7)}`);
  assert.ok(drift, JSON.stringify(fingerprints(found)));
  assert.match((drift.evidence ?? []).join("\n"), /CI run ended failure/);
  assert.ok(ran.has("master head"));
});

test("a live schema behind the newest migration is found, and one at the newest is not", async () => {
  const behind = await gather(LIVE_SCHEMA);
  assert.ok(
    fingerprints(behind.found).includes(`schema-behind-${NEWER}`),
    JSON.stringify(fingerprints(behind.found)),
  );
  assert.deepEqual(
    behind.failures.filter((f) => f.includes("migrations")),
    [],
  );
  const current = await gather(NEWER);
  assert.ok(!fingerprints(current.found).some((f) => f.startsWith("schema-behind-")));
});

const workflowRoutes = (
  repo: string,
  workflows: Array<{ id: number; file: string; conclusion: string; hoursAgo: number }>,
): Record<string, Route> => ({
  [`GET /repos/${OWNER}/${repo}`]: { body: { default_branch: "main" } },
  [`GET /repos/${OWNER}/${repo}/actions/workflows`]: {
    body: {
      workflows: [
        ...workflows.map((w) => ({
          id: w.id,
          name: w.file,
          path: `.github/workflows/${w.file}`,
          state: "active",
        })),
        { id: 99, name: "Pages", path: "dynamic/pages", state: "active" },
        { id: 98, name: "Old", path: ".github/workflows/old.yml", state: "disabled_manually" },
      ],
    },
  },
  ...Object.fromEntries(
    workflows.map((w) => [
      `GET /repos/${OWNER}/${repo}/actions/workflows/${w.id}/runs`,
      (_body: unknown, params: URLSearchParams) => ({
        body: {
          workflow_runs:
            params.get("branch") === "main" && params.get("status") === "completed"
              ? [
                  {
                    id: w.id * 10,
                    head_sha: "d".repeat(40),
                    status: "completed",
                    conclusion: w.conclusion,
                    event: "schedule",
                    created_at: new Date(Date.now() - w.hoursAgo * 3_600_000).toISOString(),
                    html_url: `https://github.com/${OWNER}/${repo}/actions/runs/${w.id * 10}`,
                  },
                ]
              : [],
        },
      }),
    ]),
  ),
});

test("a red scheduled workflow is found in every mapped repo, behind a newer green workflow", async () => {
  const repos = [
    { repo: `${OWNER}/${REPO}`, label: "primary" },
    { repo: `${OWNER}/devkit`, label: "devkit" },
  ];
  const { found, ran, failures } = await gather(NEWER, repos, {
    ...workflowRoutes(REPO, [{ id: 1, file: "ci.yml", conclusion: "success", hoursAgo: 1 }]),
    [`GET /repos/${OWNER}/devkit`]: { body: { default_branch: "main" } },
    ...Object.fromEntries(
      Object.entries(
        workflowRoutes("devkit", [
          { id: 2, file: "ci.yml", conclusion: "success", hoursAgo: 1 },
          { id: 3, file: "live.yml", conclusion: "failure", hoursAgo: 30 },
        ]),
      ),
    ),
  });
  assert.deepEqual(
    failures.filter((f) => f.includes("ci ")),
    [],
  );
  const ci = fingerprints(found).filter((f) => f.startsWith("ci-red-"));
  assert.deepEqual(ci, ["ci-red-devkit-live.yml"]);
  assert.ok(ran.has("ci"));
});

test("a workflow run by a v* tag push is judged by its newest tag run, not an old red run on main", async () => {
  const hours = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const run = (id: number, conclusion: string, h: number, head_branch: string, event: string) => ({
    id,
    head_sha: "e".repeat(40),
    status: "completed",
    conclusion,
    event,
    created_at: hours(h),
    head_branch,
    html_url: `https://github.com/${OWNER}/${REPO}/actions/runs/${id}`,
  });
  const base = workflowRoutes(REPO, [
    { id: 4, file: "bump-consumers.yml", conclusion: "failure", hoursAgo: 900 },
  ]);
  const { found, failures } = await gather(
    NEWER,
    [{ repo: `${OWNER}/${REPO}`, label: "primary" }],
    {
      ...base,
      [`GET /repos/${OWNER}/${REPO}/actions/workflows/4/runs`]: (
        _b: unknown,
        params: URLSearchParams,
      ) => ({
        body: {
          workflow_runs:
            params.get("branch") === "main"
              ? [run(1, "failure", 900, "main", "push")]
              : params.get("event") === "push"
                ? [run(2, "success", 5, "v1.2.0", "push"), run(3, "failure", 800, "main", "push")]
                : [],
        },
      }),
    },
  );
  assert.deepEqual(
    failures.filter((f) => f.includes("ci ")),
    [],
  );
  assert.deepEqual(
    fingerprints(found).filter((f) => f.startsWith("ci-red-")),
    [],
  );
});

// A check whose read failed is not reported as run, so runPass does not clear the findings it owns; here every roster CI read fails while the rest succeed.
test("gatherFindings reports only the checks whose reads succeeded", async () => {
  const { ran, failures } = await gather(NEWER);
  assert.ok(
    failures.some((f) => f.includes("ci ")),
    "no ci read failed, so this proves nothing",
  );
  for (const check of ["health", "master head", "migrations"] as const)
    assert.ok(ran.has(check), `${check} ran and was not reported`);
  for (const check of ["ci"] as const)
    assert.ok(!ran.has(check), `${check} failed and was reported as run`);
});
