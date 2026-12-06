import assert from "node:assert/strict";
import { test } from "node:test";
import { CI_JOBS_MAX, CI_LOG_BUDGET, ciStatus } from "../src/github/actions.ts";
import { repoEnv, withFetch } from "./fakes.ts";

// Drill-in for any run (jobs, job, step) and redaction of every log it returns, through the real ciStatus against a stubbed GitHub.
// Secret-shaped fixtures are assembled at run time so this public repo holds no string a scanner reads as a credential.

const ONE_REPO = [{ repo: "o/r", label: "primary" }];

const makeEnv = () => repoEnv({ ns: ONE_REPO });

const FAKE_TOKEN = "gh" + "s_" + "Sample0Fake1Token2Not3Real4Value5Xy";

const RUN = (over: Record<string, unknown> = {}) => ({
  id: 42,
  name: "CI",
  head_sha: "3bcf8583a59659c255843ab5b8cecd2f56761da6",
  status: "completed",
  conclusion: "success",
  event: "push",
  created_at: "2026-09-06T00:57:00Z",
  html_url: "https://github.com/o/r/actions/runs/42",
  ...over,
});

const STEPS = [
  {
    number: 1,
    name: "Set up job",
    status: "completed",
    conclusion: "success",
    started_at: "2026-09-06T00:57:20Z",
    completed_at: "2026-09-06T00:57:24Z",
  },
  {
    number: 2,
    name: "Checkout",
    status: "completed",
    conclusion: "success",
    started_at: "2026-09-06T00:57:25Z",
    completed_at: "2026-09-06T00:57:27Z",
  },
  {
    number: 3,
    name: "Deploy",
    status: "completed",
    conclusion: "success",
    started_at: "2026-09-06T00:58:30Z",
    completed_at: "2026-09-06T01:01:53Z",
  },
];
const JOB = (over: Record<string, unknown> = {}) => ({
  id: 9,
  name: "deploy",
  status: "completed",
  conclusion: "success",
  started_at: "2026-09-06T00:57:20Z",
  completed_at: "2026-09-06T01:02:00Z",
  html_url: "https://github.com/o/r/actions/runs/42/job/9",
  steps: STEPS,
  ...over,
});

const JOB_LOG = [
  "2026-09-06T00:57:25.0Z ##[group]Run actions/checkout@abc",
  "2026-09-06T00:57:26.0Z checkout noise",
  "2026-09-06T00:58:31.0Z ##[group]Run npx wrangler deploy",
  `2026-09-06T00:58:40.0Z debug: GITHUB_TOKEN=${FAKE_TOKEN}`,
  `2026-09-06T00:58:41.0Z curl -H "Authorization: Bearer ${FAKE_TOKEN}"`,
  "2026-09-06T01:00:00.0Z Deployed sample-worker (1.2 sec)",
  "2026-09-06T01:01:54.5Z git config --unset-all http.extraheader",
].join("\n");

const routes = (
  log: string | { status: number; text: string } = JOB_LOG,
  jobs = [JOB()],
  total?: number,
) => ({
  "GET /repos/o/r/actions/runs/42": { body: RUN() },
  "GET /repos/o/r/actions/runs/42/jobs": { body: { total_count: total ?? jobs.length, jobs } },
  "GET /repos/o/r/actions/jobs/9/logs": typeof log === "string" ? { text: log } : log,
});

type Out = Record<string, unknown> & {
  jobs?: Array<{ id: number; name: string; steps: Array<{ number: number; name: string }> }>;
  job?: { id: number; name: string };
  step?: { number: number; name: string };
  log?: string;
  log_region?: string;
  log_redactions?: Record<string, number>;
  log_withheld?: string;
  log_unavailable?: string;
};

test("jobs: true lists every job of any run, with steps, for the latest attempt, capped", async () => {
  await withFetch(routes(), async (calls) => {
    const out = (await ciStatus(makeEnv(), "ns", undefined, { runId: 42, jobs: true })) as Out;
    assert.equal(out.jobs?.length, 1);
    assert.equal(out.jobs?.[0].steps.length, 3);
    assert.deepEqual(
      out.jobs?.[0].steps.map((s) => s.name),
      ["Set up job", "Checkout", "Deploy"],
    );
    assert.equal(out.jobs_total, 1);
    assert.equal(out.jobs_truncated, undefined);
    assert.equal(
      (out.run as { conclusion: string }).conclusion,
      "success",
      "a successful run was not drilled into",
    );
    const jobsCall = calls.find((c) => c.path === "/repos/o/r/actions/runs/42/jobs");
    assert.match(jobsCall?.search ?? "", /filter=latest/);
    assert.match(jobsCall?.search ?? "", new RegExp(`per_page=${CI_JOBS_MAX}`));
    assert.equal(
      calls.some((c) => c.path.includes("/logs")),
      false,
      "listing jobs fetched a log",
    );
  });
});

test("a run with more jobs than one page says so instead of claiming the page is all of it", async () => {
  await withFetch(routes(JOB_LOG, [JOB()], CI_JOBS_MAX + 5), async () => {
    const out = (await ciStatus(makeEnv(), "ns", undefined, { runId: 42, jobs: true })) as Out;
    assert.equal(out.jobs_total, CI_JOBS_MAX + 5);
    assert.match(String(out.jobs_truncated), /only the first 1 were read/);
  });
});

test("job picks one job by name or by id; step returns that step's log cut by timestamp", async () => {
  await withFetch(routes(), async () => {
    const byName = (await ciStatus(makeEnv(), "ns", undefined, {
      runId: 42,
      job: "deploy",
    })) as Out;
    assert.equal(byName.job?.id, 9);
    assert.equal(byName.log, undefined, "job without step returned a log");
    const byId = (await ciStatus(makeEnv(), "ns", undefined, {
      runId: 42,
      job: "9",
      step: "3",
      logTail: true,
    })) as Out;
    assert.equal(byId.step?.name, "Deploy");
    const log = byId.log ?? "";
    assert.match(log, /Deployed sample-worker/);
    assert.equal(/checkout noise/.test(log), false, "the previous step leaked in");
    assert.equal(/unset-all/.test(log), false, "post-run cleanup leaked in");
    assert.match(byId.log_region ?? "", /^step "Deploy" by timestamp window/);
  });
});

test("PLANT: a token never reaches the caller from a step log, the failed-run tail, the fallback region, or across the budget cut", async () => {
  const failedStep = { ...STEPS[2], conclusion: "failure" };
  const noWindow = STEPS.map((s) =>
    s.number === 3 ? { number: 3, name: "Deploy", status: "in_progress", conclusion: null } : s,
  );
  // The token sits right at the budget cut: cut before redacting, its tail would no longer match.
  const filler = Array.from({ length: 8000 }, () => "2026-09-06T01:00:00.0Z filler line").join(
    "\n",
  );
  const tail = `2026-09-06T01:01:50.0Z ${"z".repeat(CI_LOG_BUDGET - 60)}`;
  const atCut = `2026-09-06T00:58:31.0Z start\n${filler}\n2026-09-06T01:00:59.0Z token ${FAKE_TOKEN}\n${tail}`;
  const step = { runId: 42, job: "deploy", step: "Deploy", logTail: true };
  const cases: Array<
    [string, Record<string, unknown>, Record<string, unknown>, (out: Out) => void]
  > = [
    [
      "step log",
      routes(),
      step,
      (out) => {
        assert.match(out.log ?? "", /GITHUB_TOKEN=\[REDACTED:github-token\]/);
        assert.match(out.log ?? "", /Authorization: Bearer \[REDACTED:/);
        assert.equal(out.log_redactions?.["github-token"], 2);
      },
    ],
    [
      "failed-run tail",
      {
        "GET /repos/o/r/actions/runs": {
          body: { workflow_runs: [RUN({ conclusion: "failure" })] },
        },
        "GET /repos/o/r/actions/runs/42/jobs": {
          body: { jobs: [JOB({ conclusion: "failure", steps: [failedStep] })] },
        },
        "GET /repos/o/r/actions/jobs/9/logs": { text: JOB_LOG },
      },
      { logTail: true },
      (out) => assert.deepEqual((out.failed_run as Out).log_redactions, { "github-token": 2 }),
    ],
    [
      "fallback region",
      routes(JOB_LOG, [JOB({ steps: noWindow })]),
      step,
      (out) => assert.match(out.log_region ?? "", /no usable timestamp window/),
    ],
    [
      "budget cut",
      routes(atCut),
      step,
      (out) => assert.ok((out.log ?? "").length <= CI_LOG_BUDGET),
    ],
  ];
  for (const [label, fetchRoutes, opts, check] of cases) {
    await withFetch(fetchRoutes as never, async () => {
      const out = (await ciStatus(makeEnv(), "ns", undefined, opts)) as Out;
      const text = JSON.stringify(out);
      assert.equal(text.includes("Value5Xy") || text.includes("Sample0Fake1Token"), false, label);
      check(out);
    });
  }
});

test("an unavailable step log is named, and its error body is redacted", async () => {
  await withFetch(routes({ status: 410, text: `gone, token=${FAKE_TOKEN}` }), async () => {
    const out = (await ciStatus(makeEnv(), "ns", undefined, {
      runId: 42,
      job: "deploy",
      step: "Deploy",
      logTail: true,
    })) as Out;
    assert.match(out.log_unavailable ?? "", /^410: gone/);
    assert.equal((out.log_unavailable ?? "").includes(FAKE_TOKEN), false);
  });
});

test("REFUSES step without job, job or jobs without run_id, and jobs with job, before any call", async () => {
  await withFetch({}, async (calls) => {
    const env = makeEnv();
    await assert.rejects(
      () => ciStatus(env, "ns", undefined, { runId: 42, step: "Deploy" }),
      /step needs job/,
    );
    await assert.rejects(
      () => ciStatus(env, "ns", undefined, { job: "deploy" }),
      /job needs run_id/,
    );
    await assert.rejects(
      () => ciStatus(env, "ns", undefined, { job: "deploy", step: "Deploy" }),
      /job needs run_id/,
    );
    await assert.rejects(() => ciStatus(env, "ns", undefined, { jobs: true }), /jobs needs run_id/);
    await assert.rejects(
      () => ciStatus(env, "ns", undefined, { runId: 42, jobs: true, job: "deploy" }),
      /not both/,
    );
    await assert.rejects(
      () => ciStatus(env, "ns", undefined, { runId: 42, ref: "main" }),
      /run_id to read one run, or ref/,
    );
    assert.equal(calls.length, 0, "a refused call reached GitHub");
  });
});

test("REFUSES a missing job or step by naming what exists, and a shared name by naming the ids", async () => {
  const twins = [JOB(), JOB({ id: 10, html_url: "https://github.com/o/r/actions/runs/42/job/10" })];
  await withFetch(routes(JOB_LOG, twins), async () => {
    await assert.rejects(
      () => ciStatus(makeEnv(), "ns", undefined, { runId: 42, job: "deploy" }),
      /2 jobs in run 42 are named "deploy".*9, 10/,
    );
    await assert.rejects(
      () => ciStatus(makeEnv(), "ns", undefined, { runId: 42, job: "build" }),
      /no job "build" in run 42. It has: "deploy" \(9\)/,
    );
    await assert.rejects(
      () => ciStatus(makeEnv(), "ns", undefined, { runId: 42, job: "9", step: "Test" }),
      /no step "Test" in job "deploy". It has: "Set up job" \(1\), "Checkout" \(2\), "Deploy" \(3\)/,
    );
  });
});

// Through the tool, not ciStatus: the log gate is the registration's own scope check
// (src/tools/repo.ts), and a test that passes logTail itself cannot see it move.
async function callCiStatus(grants: Array<"read" | "write">, args: Record<string, unknown>) {
  const { Client } = await import("@modelcontextprotocol/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/client");
  const { buildServer } = await import("../src/server.ts");
  const { defaultScopes } = await import("../src/agents-schema.ts");
  const scopes = defaultScopes(["ns"]);
  scopes.grants = grants;
  const agent = {
    id: "agent_sample00000",
    name: "sample-driver",
    kind: "driver",
    actor: "agent:sample-driver",
    scopes,
    admin: false,
    row: null,
  } as const;
  const server = buildServer(makeEnv(), agent as unknown as Parameters<typeof buildServer>[1]);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({
      name: "capsid_inspect_repo",
      arguments: { action: "ci", namespace: "ns", ...args },
    });
    // The answer is outside data (src/scope.ts markOutside), so it is read from structuredContent.
    return result.structuredContent as Out;
  } finally {
    await client.close();
  }
}

test("PLANT: through the tool, a read-only key gets no step log and the log is never fetched; a write-grant driver gets it", async () => {
  await withFetch(routes(), async (calls) => {
    const out = await callCiStatus(["read"], { run_id: 42, job: "deploy", step: "Deploy" });
    assert.equal(out.step?.name, "Deploy");
    assert.equal(out.log, undefined, "a read-only key was handed a CI log");
    assert.equal(
      calls.some((c) => c.path.includes("/logs")),
      false,
    );
  });
  await withFetch(routes(), async (calls) => {
    const out = await callCiStatus(["read", "write"], {
      run_id: 42,
      job: "deploy",
      step: "Deploy",
    });
    assert.equal(typeof out.log, "string", "the namespace's driver was refused its own step log");
    assert.ok(calls.some((c) => c.path.includes("/logs")));
  });
});

test("a 403 that is a spent rate limit says so, and any other 403 still names the missing permission", async () => {
  const env = makeEnv();
  const limited = {
    "GET /repos/o/r/actions/runs": {
      status: 403,
      body: { message: "API rate limit exceeded" },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1790000000" },
    },
  };
  await withFetch(limited as never, async () => {
    await assert.rejects(() => ciStatus(env, "ns", undefined, {}), /rate limit.*resets at 20/);
  });
  const denied = { "GET /repos/o/r/actions/runs": { status: 403, body: { message: "no" } } };
  await withFetch(denied as never, async () => {
    await assert.rejects(() => ciStatus(env, "ns", undefined, {}), /lacks Actions: Read/);
  });
});
