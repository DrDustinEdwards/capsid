import type { RepoEnv as Env } from "../env";
import { redact, redactText, type Redacted } from "@dustinedwards/site-runtime/redact";
import { mapLimit } from "../map-limit";
import { assertRepoArg, cachedGet, ghFetch, resolveRepo } from "./client";

const ACTIONS_READ_MISSING =
  "ci_status: the capsid-repo-access GitHub App lacks Actions: Read. Add that permission in the App settings and accept the installation prompt, then retry.";

// Read-only keys get no log tail: a build log carries whatever a step echoed (ids, wrangler
// output), which run metadata does not. Every log text is redacted first (site-runtime ./redact).

// GitHub has two query parameters (head sha, branch) and none that accepts either, so one `ref` is
// classified here.
const SHA_SHAPE = /^[0-9a-f]{7,40}$/i;

interface CiRunsOpts {
  limit?: number;
  // One workflow's runs, by its file name (offaccount.yml): a busy repo's other
  // workflows would otherwise push a monthly one out of the newest 20.
  workflow?: string;
  logTail?: boolean;
  ref?: string;
  runId?: number;
}
interface CiDrillOpts extends CiRunsOpts {
  jobs?: boolean;
  job?: string;
  step?: string;
}
type CiRunsResult = Awaited<ReturnType<typeof ciStatusFromRuns>>;
type CiJobsResult = Awaited<ReturnType<typeof ciRunJobs>>;

// Without the drill-in arguments the answer is always the run list, which job-outcomes.ts and
// watcher.ts read by type.
export async function ciStatus(
  env: Env,
  namespace: string,
  repoSelector?: string,
  opts?: CiRunsOpts,
): Promise<CiRunsResult>;
export async function ciStatus(
  env: Env,
  namespace: string,
  repoSelector: string | undefined,
  opts: CiDrillOpts,
): Promise<CiRunsResult | CiJobsResult>;
export async function ciStatus(
  env: Env,
  namespace: string,
  repoSelector?: string,
  opts: CiDrillOpts = {},
) {
  // Each drill-in argument needs the one above it; refused rather than ignored, so a run list is
  // never read as the step asked for.
  if (opts.step !== undefined && opts.job === undefined) {
    throw new Error("ci_status: step needs job, the job (name or id) the step ran in, and run_id");
  }
  if (opts.job !== undefined && opts.runId === undefined) {
    throw new Error(
      "ci_status: job needs run_id, the run the job belongs to. capsid_inspect_repo action ci without it lists runs and their ids",
    );
  }
  if (opts.jobs === true && opts.runId === undefined) {
    throw new Error(
      "ci_status: jobs needs run_id, the run whose jobs to list. capsid_inspect_repo action ci without it lists runs and their ids",
    );
  }
  if (opts.jobs === true && opts.job !== undefined) {
    throw new Error(
      "ci_status: pass jobs: true to list every job in the run, or job to read one, not both",
    );
  }
  if (opts.ref) assertRepoArg("ref", opts.ref);
  const { owner, repo, full } = await resolveRepo(env, namespace, repoSelector);
  const limit = opts.limit && opts.limit > 0 ? Math.min(opts.limit, 20) : 10;
  if (opts.workflow !== undefined && !/^[A-Za-z0-9_.-]{1,100}\.ya?ml$/.test(opts.workflow)) {
    throw new Error("ci_status: workflow must be a workflow file name such as ci.yml");
  }
  let query = opts.workflow
    ? `/repos/${owner}/${repo}/actions/workflows/${opts.workflow}/runs?per_page=${limit}`
    : `/repos/${owner}/${repo}/actions/runs?per_page=${limit}`;
  if (opts.runId) {
    const one = await ghFetch(
      env,
      owner,
      repo,
      `/repos/${owner}/${repo}/actions/runs/${opts.runId}`,
    );
    if (one.status === 404)
      throw new Error(`ci_status: run ${opts.runId} does not exist on ${full}`);
    if (!one.ok)
      throw new Error(`ci_status run lookup failed (${one.status}): ${await errorBody(one)}`);
    const run = await one.json();
    if (opts.jobs === true || opts.job !== undefined) {
      return ciRunJobs(env, { owner, repo, full }, run as CiRun, {
        job: opts.job,
        step: opts.step,
        logTail: opts.logTail === true,
      });
    }
    return ciStatusFromRuns(env, owner, repo, full, [run as CiRun], opts.logTail === true, {
      run_id: opts.runId,
    });
  }
  if (opts.ref) {
    if (SHA_SHAPE.test(opts.ref)) {
      // GitHub matches head_sha exactly and returns an empty list, not an error, for a short sha,
      // so it is expanded first.
      let full40 = opts.ref;
      if (opts.ref.length < 40) {
        const commit = await cachedGet(
          env,
          owner,
          repo,
          `/repos/${owner}/${repo}/commits/${encodeURIComponent(opts.ref)}`,
        );
        if (!commit.ok) {
          throw new Error(
            `ci_status: ${opts.ref} does not resolve to a commit on ${full} (${commit.status}), so runs cannot be filtered by it`,
          );
        }
        full40 = ((await commit.json()) as { sha: string }).sha;
      }
      query += `&head_sha=${encodeURIComponent(full40)}`;
    } else {
      query += `&branch=${encodeURIComponent(opts.ref)}`;
    }
  }
  const resp = await ghFetch(env, owner, repo, query);
  if (resp.status === 403) {
    throw new Error(ACTIONS_READ_MISSING);
  }
  if (!resp.ok)
    throw new Error(`ci_status failed (${resp.status}): ${redactText(await resp.text())}`);
  const data = (await resp.json()) as { workflow_runs: CiRun[] };
  return ciStatusFromRuns(
    env,
    owner,
    repo,
    full,
    data.workflow_runs,
    opts.logTail === true,
    opts.ref ? { ref: opts.ref } : {},
  );
}

// One workflow's newest completed runs on the repo's default branch, newest first.
interface WorkflowRuns {
  name: string;
  path: string;
  runs: Array<{
    id: number;
    head_sha: string;
    status: string;
    conclusion: string | null;
    event: string;
    created_at: string;
    url: string;
  }>;
}

export interface DefaultBranchWorkflows {
  repo: string;
  branch: string;
  workflows: WorkflowRuns[];
}

const WORKFLOW_RUNS_READ = 5;
const WORKFLOW_READ_CONCURRENCY = 3;

/**
 * Every active workflow of a repo with its newest completed runs on the default branch. Read per
 * workflow, never as one list of the repo's runs: a repo's busy workflows would push a daily or weekly
 * schedule out of any single page, and a red schedule would hide behind the newest green run of
 * another workflow. An archived repo runs nothing, so it has no workflows.
 */
export async function defaultBranchWorkflows(
  env: Env,
  namespace: string,
  repoSelector: string,
): Promise<DefaultBranchWorkflows> {
  const { owner, repo, full } = await resolveRepo(env, namespace, repoSelector);
  const info = await ghFetch(env, owner, repo, `/repos/${owner}/${repo}`);
  if (!info.ok) throw new Error(`repo lookup failed for ${full} (${info.status})`);
  const { default_branch: branch, archived } = (await info.json()) as {
    default_branch: string;
    archived?: boolean;
  };
  if (archived) return { repo: full, branch, workflows: [] };
  const listed = await ghFetch(
    env,
    owner,
    repo,
    `/repos/${owner}/${repo}/actions/workflows?per_page=100`,
  );
  if (listed.status === 403) throw new Error(ACTIONS_READ_MISSING);
  if (!listed.ok) throw new Error(`workflow list failed for ${full} (${listed.status})`);
  const { workflows } = (await listed.json()) as {
    workflows: Array<{ id: number; name: string; path: string; state: string }>;
  };
  // Dynamic workflows (Dependabot, Pages) have no file under .github/workflows and no run to fix there.
  const active = workflows.filter(
    (w) => w.state === "active" && w.path.startsWith(".github/workflows/"),
  );
  const read = await mapLimit(active, WORKFLOW_READ_CONCURRENCY, async (w) => {
    const resp = await ghFetch(
      env,
      owner,
      repo,
      `/repos/${owner}/${repo}/actions/workflows/${w.id}/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=${WORKFLOW_RUNS_READ}`,
    );
    if (!resp.ok) throw new Error(`runs of ${w.path} failed for ${full} (${resp.status})`);
    const { workflow_runs } = (await resp.json()) as { workflow_runs: CiRun[] };
    return {
      name: w.name,
      path: w.path,
      runs: workflow_runs.map((r) => ({
        id: r.id,
        head_sha: r.head_sha,
        status: r.status,
        conclusion: r.conclusion,
        event: r.event,
        created_at: r.created_at,
        url: r.html_url,
      })),
    };
  });
  return { repo: full, branch, workflows: read };
}

interface CiRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  event: string;
  created_at: string;
  updated_at?: string;
  html_url: string;
}

// A job log ends with post-run cleanup, so the failure is far above the last few thousand
// characters: tail from the failing step's region, 64KB.
export const CI_LOG_BUDGET = 64 * 1024;

// The failing step is found by its started_at..completed_at window, since a name search matches an
// incidental later occurrence. The jobs API truncates to the second, so the upper bound extends to
// the end of that second.
const STEP_STAMP_PRECISION_MS = 1000;

// Redact BEFORE the budget cut: a cut first could split a secret so neither half matches a pattern.
function stepLog(
  log: string,
  step: { name?: string; started_at?: string | null; completed_at?: string | null } | undefined,
  label: "failing step" | "step" = "failing step",
): { text: string; how: string; redactions: Redacted["redactions"] } {
  const name = step?.name;
  const from = step?.started_at ? Date.parse(step.started_at) : NaN;
  const to = step?.completed_at ? Date.parse(step.completed_at) : NaN;

  if (Number.isFinite(from) && Number.isFinite(to)) {
    const windowed = log
      .split("\n")
      .filter((line) => {
        const stamp = /^(\S+Z)/.exec(line);
        if (!stamp) return false;
        const at = Date.parse(stamp[1]);
        return Number.isFinite(at) && at >= from && at < to + STEP_STAMP_PRECISION_MS;
      })
      .join("\n");
    if (windowed.length > 0) {
      const clean = redact(windowed);
      return {
        text: clean.text.length > CI_LOG_BUDGET ? clean.text.slice(-CI_LOG_BUDGET) : clean.text,
        how:
          clean.text.length > CI_LOG_BUDGET
            ? `${label} "${name}" by timestamp window, last ${CI_LOG_BUDGET} bytes of it`
            : `${label} "${name}" by timestamp window, whole (${clean.text.length} bytes)`,
        redactions: clean.redactions,
      };
    }
  }

  // NAMED FALLBACK, not a silent one: "the end of the job log" and "the failing step" are different
  // claims.
  const clean = redact(log);
  return {
    text: clean.text.slice(-CI_LOG_BUDGET),
    how: name
      ? `step "${name}" had no usable timestamp window, so this is the last ${CI_LOG_BUDGET} bytes of the whole job, cleanup included`
      : `no failing step was named, so this is the last ${CI_LOG_BUDGET} bytes of the whole job, cleanup included`,
    redactions: clean.redactions,
  };
}

const errorBody = async (resp: Response): Promise<string> =>
  redactText(await resp.text()).slice(0, 200) || "no response body";

async function ciStatusFromRuns(
  env: Env,
  owner: string,
  repo: string,
  full: string,
  workflowRuns: CiRun[],
  logTail: boolean,
  filter: { ref?: string; run_id?: number },
) {
  const runs = workflowRuns.map((r) => ({
    name: r.name,
    head_sha: r.head_sha?.slice(0, 7),
    status: r.status,
    conclusion: r.conclusion,
    event: r.event,
    created_at: r.created_at,
    updated_at: r.updated_at ?? null,
    url: r.html_url,
  }));

  const result: {
    repo: string;
    filter?: { ref?: string; run_id?: number };
    runs: typeof runs;
    failed_run?: unknown;
  } = { repo: full, runs };
  if (filter.ref || filter.run_id) result.filter = filter;

  // Every degraded path is named, so a write-grant caller can tell "no log" from "the log was
  // refused for you".
  const failed = workflowRuns.find((r) => r.conclusion === "failure");
  if (failed) {
    const failedRun: Record<string, unknown> = {
      name: failed.name,
      head_sha: failed.head_sha?.slice(0, 7),
      url: failed.html_url,
    };
    const jobsResp = await ghFetch(
      env,
      owner,
      repo,
      `/repos/${owner}/${repo}/actions/runs/${failed.id}/jobs`,
    );
    if (!jobsResp.ok) {
      failedRun.jobs_unavailable = `${jobsResp.status}: ${await errorBody(jobsResp)}`;
    } else {
      const jobsData = (await jobsResp.json()) as {
        jobs: Array<{
          id: number;
          name: string;
          conclusion: string | null;
          steps?: Array<{
            name: string;
            conclusion: string | null;
            started_at?: string | null;
            completed_at?: string | null;
          }>;
        }>;
      };
      failedRun.jobs = jobsData.jobs
        .filter((j) => j.conclusion === "failure")
        .map((j) => ({
          name: j.name,
          failed_steps: (j.steps ?? [])
            .filter((s) => s.conclusion === "failure")
            .map((s) => s.name),
        }));
      const firstFailedJob = jobsData.jobs.find((j) => j.conclusion === "failure");
      if (!logTail) {
        failedRun.log_tail_withheld =
          "read-only key: run metadata only. A write-grant key returns the failing step's log.";
      } else if (!firstFailedJob) {
        failedRun.log_tail_unavailable =
          "the run is marked failed but no job in it is, so there is no job log to read";
      } else {
        const logResp = await ghFetch(
          env,
          owner,
          repo,
          `/repos/${owner}/${repo}/actions/jobs/${firstFailedJob.id}/logs`,
        );
        if (logResp.ok) {
          const failedStep = (firstFailedJob.steps ?? []).find((s) => s.conclusion === "failure");
          const picked = stepLog(await logResp.text(), failedStep);
          failedRun.failing_job = firstFailedJob.name;
          failedRun.failing_step = failedStep?.name ?? null;
          failedRun.log_region = picked.how;
          failedRun.log = picked.text;
          if (Object.keys(picked.redactions).length > 0)
            failedRun.log_redactions = picked.redactions;
        } else {
          failedRun.log_tail_unavailable = `${logResp.status}: ${await errorBody(logResp)}`;
        }
      }
    }
    result.failed_run = failedRun;
  }
  return result;
}

export const CI_JOBS_MAX = 100;

interface CiJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  html_url?: string;
  steps?: CiStep[];
}

interface CiStep {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

const stepView = (s: CiStep) => ({
  number: s.number,
  name: s.name,
  status: s.status,
  conclusion: s.conclusion,
  started_at: s.started_at ?? null,
  completed_at: s.completed_at ?? null,
});

const jobView = (j: CiJob) => ({
  id: j.id,
  name: j.name,
  status: j.status,
  conclusion: j.conclusion,
  started_at: j.started_at ?? null,
  completed_at: j.completed_at ?? null,
  url: j.html_url ?? null,
  steps: (j.steps ?? []).map(stepView),
});

// A name two entries share is refused with what tells them apart, never resolved to the first.
function pickOne<T extends { name: string }>(
  items: T[],
  wanted: string,
  byNumber: (item: T) => number,
  what: string,
  where: string,
): T {
  if (/^\d+$/.test(wanted)) {
    const numbered = items.find((item) => byNumber(item) === Number(wanted));
    if (numbered) return numbered;
  }
  const named = items.filter((item) => item.name === wanted);
  if (named.length === 1) return named[0];
  if (named.length > 1) {
    throw new Error(
      `ci_status: ${named.length} ${what}s in ${where} are named "${wanted}". Pass one by its ${what === "job" ? "id" : "number"}: ${named.map(byNumber).join(", ")}`,
    );
  }
  const known = items.slice(0, 30).map((item) => `"${item.name}" (${byNumber(item)})`);
  throw new Error(
    `ci_status: no ${what} "${wanted}" in ${where}. It has: ${known.join(", ") || "none"}${items.length > 30 ? ", and more" : ""}`,
  );
}

async function ciRunJobs(
  env: Env,
  target: { owner: string; repo: string; full: string },
  run: CiRun,
  opts: { job?: string; step?: string; logTail: boolean },
) {
  const { owner, repo, full } = target;
  const resp = await ghFetch(
    env,
    owner,
    repo,
    `/repos/${owner}/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=${CI_JOBS_MAX}`,
  );
  if (resp.status === 403) {
    throw new Error(ACTIONS_READ_MISSING);
  }
  if (!resp.ok)
    throw new Error(
      `ci_status jobs lookup for run ${run.id} failed (${resp.status}): ${await errorBody(resp)}`,
    );
  const data = (await resp.json()) as { total_count?: number; jobs: CiJob[] };
  const jobs = data.jobs.slice(0, CI_JOBS_MAX);
  const total = typeof data.total_count === "number" ? data.total_count : jobs.length;

  const result: Record<string, unknown> = {
    repo: full,
    filter: {
      run_id: run.id,
      ...(opts.job === undefined ? { jobs: true } : { job: opts.job }),
      ...(opts.step === undefined ? {} : { step: opts.step }),
    },
    run: {
      name: run.name,
      head_sha: run.head_sha?.slice(0, 7),
      status: run.status,
      conclusion: run.conclusion,
      event: run.event,
      created_at: run.created_at,
      url: run.html_url,
    },
  };
  const truncated =
    total > jobs.length
      ? `the run has ${total} jobs in its latest attempt and only the first ${jobs.length} were read (at most ${CI_JOBS_MAX})`
      : null;

  if (opts.job === undefined) {
    result.jobs = jobs.map(jobView);
    result.jobs_total = total;
    if (truncated) result.jobs_truncated = truncated;
    return result;
  }

  const where = `run ${run.id}${truncated ? ` (${truncated})` : ""}`;
  const job = pickOne(jobs, opts.job, (j) => j.id, "job", where);
  result.job = jobView(job);
  if (opts.step === undefined) return result;

  const step = pickOne(job.steps ?? [], opts.step, (s) => s.number, "step", `job "${job.name}"`);
  result.step = stepView(step);
  if (!opts.logTail) {
    result.log_withheld =
      "read-only key: step metadata only. A write-grant key returns the step's log.";
    return result;
  }
  const logResp = await ghFetch(
    env,
    owner,
    repo,
    `/repos/${owner}/${repo}/actions/jobs/${job.id}/logs`,
  );
  if (!logResp.ok) {
    result.log_unavailable = `${logResp.status}: ${await errorBody(logResp)}`;
    return result;
  }
  const picked = stepLog(await logResp.text(), step, "step");
  result.log_region = picked.how;
  result.log = picked.text;
  if (Object.keys(picked.redactions).length > 0) result.log_redactions = picked.redactions;
  return result;
}
