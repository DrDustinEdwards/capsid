import type { Env } from "./env";
import { getDefaultBranch, ghFetch, resolveRepo } from "./github/client";
import { APP_ROSTER } from "./roster";
import type { Finding } from "./watcher-detect";

// GitHub serves no step summary through its API, so the outcome is read from the job's conclusion,
// its rollback step's conclusion, and the check-run annotations where the step's ::error:: lines
// land ("rolled back: was A, now B"). No CI secret is added: the App already reads CI.

const LIVE_JOB = "live gate";
const LIVE_JOB_SUFFIX = ` / ${LIVE_JOB}`;
// dustinedwards.info deploys from its own Deploy workflow, started by CI's completion
// (workflow_run) and on a schedule, never by a push, so its runs are read by `workflow`, of any
// event. `key` names the fingerprint, so two repos of one namespace never share a finding.
export interface DeployRepo {
  key: string;
  namespace: string;
  selector?: string;
  workflow?: string;
}
const OWN_DEPLOY_WORKFLOW: Readonly<Record<string, string>> = { dustinedwards: "deploy.yml" };
export const DEPLOY_ROSTER: readonly DeployRepo[] = [
  ...[
    ...APP_ROSTER,
    "carrel",
    "julieedwards",
    "indgamers",
    "txasm",
    "bsw",
    "home",
    "capsomer",
    "enarratio",
  ].map((namespace) => ({
    key: namespace,
    namespace,
    ...(OWN_DEPLOY_WORKFLOW[namespace] ? { workflow: OWN_DEPLOY_WORKFLOW[namespace] } : {}),
  })),
  { key: "prelum", namespace: "dustinedwards", selector: "prelum" },
];

export function isLiveGateJob(name: string): boolean {
  return name === LIVE_JOB || name.endsWith(LIVE_JOB_SUFFIX);
}

const ROLLBACK_STEP = /^Roll back/i;
const RUNS_READ = 3;

type DeployOutcome =
  | "verified"
  | "rolled_back"
  | "rollback_failed"
  | "rollback_skipped"
  | "unverified";

interface Job {
  id: number;
  name: string;
  conclusion: string | null;
  completed_at?: string | null;
  steps?: Array<{ name: string; conclusion: string | null; completed_at?: string | null }>;
}

/**
 * The deploy job is the gate's sibling: "deploy" beside capsid's "live gate", "<caller job> /
 * deploy" beside a called worker-deploy's "<caller job> / live gate", so a run with two deploys
 * (carrel's) pairs each with its own.
 */
function restoreSeconds(jobs: readonly Job[], gate: Job): number | null {
  const deployName = `${gate.name.slice(0, gate.name.length - LIVE_JOB.length)}deploy`;
  const ship = jobs.find((j) => j.name === deployName)?.completed_at;
  const back = (gate.steps ?? []).find((s) => ROLLBACK_STEP.test(s.name))?.completed_at;
  if (!ship || !back) return null;
  const seconds = Math.round((Date.parse(back) - Date.parse(ship)) / 1000);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

export interface OutcomeRead {
  outcome: DeployOutcome;
  rollback_from: string | null;
  rollback_to: string | null;
  detail: string;
}

export function outcomeFrom(job: Job | undefined, annotations: string[]): OutcomeRead | null {
  if (
    !job ||
    job.conclusion === "skipped" ||
    job.conclusion === null ||
    job.conclusion === "cancelled"
  )
    return null;
  const rollback = (job.steps ?? []).find((s) => ROLLBACK_STEP.test(s.name));
  const said = (re: RegExp) => annotations.map((a) => re.exec(a)).find((m) => m !== null) ?? null;
  if (
    job.conclusion === "success" &&
    (!rollback || rollback.conclusion === "skipped" || rollback.conclusion === null)
  ) {
    return {
      outcome: "verified",
      rollback_from: null,
      rollback_to: null,
      detail: "the live gate passed",
    };
  }
  if (rollback?.conclusion === "failure") {
    const m = said(/the rollback did not take effect: \/health still reports (\S+)/);
    return {
      outcome: "rollback_failed",
      rollback_from: null,
      rollback_to: m?.[1] ?? null,
      detail: "the live gate refused the deploy and the rollback did not take effect",
    };
  }
  if (rollback?.conclusion === "success") {
    const back = said(/rolled back: was (\S+) \(this run's commit \S+\), now ([^.\s]+)/);
    if (back)
      return {
        outcome: "rolled_back",
        rollback_from: back[1]!,
        rollback_to: back[2]!,
        detail: "the live gate refused the deploy and it was rolled back",
      };
    if (said(/not rolling back/))
      return {
        outcome: "rollback_skipped",
        rollback_from: null,
        rollback_to: null,
        detail:
          "the live gate refused the deploy and the guard declined to roll back: master and production may disagree",
      };
    return {
      outcome: "rollback_skipped",
      rollback_from: null,
      rollback_to: null,
      detail:
        "the rollback step succeeded but said neither that it rolled back nor that it declined",
    };
  }
  return {
    outcome: "unverified",
    rollback_from: null,
    rollback_to: null,
    detail: `the live gate concluded ${job.conclusion} with no rollback (it could not run, or the deploy was not this run's)`,
  };
}

interface RunRow {
  id: number;
  head_sha: string;
  created_at: string;
  html_url: string;
  // Re-running a workflow keeps its run id and raises this.
  run_attempt?: number;
}

export interface DeployRow extends OutcomeRead {
  run_id: number;
  restore_seconds: number | null;
  head_sha: string;
  pr: number | null;
  run_url: string | null;
  run_at: string;
}

const mk = (
  namespace: string,
  fingerprint: string,
  headline: string,
  evidence: string[],
): Finding => ({
  fingerprint,
  namespace,
  title: `Watcher: ${headline} [${fingerprint}]`,
  evidence,
});

export function deployFindings(
  namespace: string,
  row: DeployRow,
  key: string = namespace,
): Finding[] {
  const sha = row.head_sha.slice(0, 7);
  const evidence = [
    `run: ${row.run_url ?? row.run_id}`,
    `commit: ${row.head_sha}${row.pr ? ` (#${row.pr})` : ""}`,
    row.detail,
  ];
  if (row.outcome === "rolled_back") {
    return [
      mk(namespace, `deploy-rolled-back-${key}`, `${key} deploy ${sha} was rolled back`, [
        ...evidence,
        `production went from ${row.rollback_from} back to ${row.rollback_to}`,
      ]),
    ];
  }
  if (row.outcome === "rollback_failed") {
    return [
      mk(
        namespace,
        `deploy-rollback-failed-${key}`,
        `${key} deploy ${sha} was refused and its rollback did not take effect`,
        [...evidence, `production may still serve ${row.rollback_to ?? "the refused deploy"}`],
      ),
    ];
  }
  return [];
}

export async function readDeployOutcomes(
  env: Env,
  namespace: string,
  selector?: string,
  workflow?: string,
): Promise<DeployRow | null> {
  const { owner, repo, full } = await resolveRepo(env, namespace, selector);
  const branch = await getDefaultBranch(env, owner, repo);
  const runsPath = workflow
    ? `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=${RUNS_READ}`
    : `/repos/${owner}/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&event=push&status=completed&per_page=${RUNS_READ}`;
  const listed = await ghFetch(env, owner, repo, runsPath);
  if (!listed.ok) throw new Error(`the run list returned ${listed.status}`);
  const runs = (((await listed.json()) as { workflow_runs?: RunRow[] }).workflow_runs ?? []).sort(
    (a, b) => b.id - a.id,
  );
  if (!runs.length) return null;
  const { results } = await env.DB.prepare(
    `SELECT run_id, head_sha, pr, outcome, rollback_from, rollback_to, detail, run_url, run_at, restore_seconds, run_attempt FROM deploy_outcomes
     WHERE repo = ?1 AND run_id IN (SELECT value FROM json_each(?2))`,
  )
    .bind(full, JSON.stringify(runs.map((r) => r.id)))
    .all<DeployRow & { run_attempt: number }>();
  const known = new Map((results ?? []).map((r) => [r.run_id, r]));
  let newest: DeployRow | null = null;
  for (const run of runs) {
    const stored = known.get(run.id) ?? null;
    const attempt = run.run_attempt ?? 1;
    // A re-run is read again: its gate may have ended differently from the attempt on record.
    let row: DeployRow | null = stored && stored.run_attempt >= attempt ? stored : null;
    if (!row) {
      const jobsResp = await ghFetch(
        env,
        owner,
        repo,
        `/repos/${owner}/${repo}/actions/runs/${run.id}/jobs?per_page=100`,
      );
      if (!jobsResp.ok) throw new Error(`the jobs of run ${run.id} returned ${jobsResp.status}`);
      const jobs = ((await jobsResp.json()) as { jobs?: Job[] }).jobs ?? [];
      const gates = jobs.filter((j) => isLiveGateJob(j.name));
      const job =
        gates.find((j) => j.conclusion !== "success" && j.conclusion !== "skipped") ?? gates[0];
      let annotations: string[] = [];
      if (job && job.conclusion !== "success" && job.conclusion !== "skipped") {
        const notes = await ghFetch(
          env,
          owner,
          repo,
          `/repos/${owner}/${repo}/check-runs/${job.id}/annotations?per_page=100`,
        );
        if (!notes.ok) throw new Error(`the annotations of job ${job.id} returned ${notes.status}`);
        annotations = ((await notes.json()) as Array<{ message?: string }>).map(
          (a) => a.message ?? "",
        );
      }
      const read = outcomeFrom(job, annotations);
      if (!read) {
        newest ??= stored;
        continue;
      }
      const pulls = await ghFetch(
        env,
        owner,
        repo,
        `/repos/${owner}/${repo}/commits/${run.head_sha}/pulls`,
      );
      const pr = pulls.ok
        ? ((((await pulls.json()) as Array<{ number?: number }>)[0]?.number as
            | number
            | undefined) ?? null)
        : null;
      const restore = read.outcome === "rolled_back" && job ? restoreSeconds(jobs, job) : null;
      row = {
        ...read,
        run_id: run.id,
        restore_seconds: restore,
        head_sha: run.head_sha,
        pr,
        run_url: run.html_url ?? null,
        run_at: run.created_at,
      };
      await env.DB.prepare(
        `INSERT INTO deploy_outcomes (repo, namespace, run_id, head_sha, pr, outcome, rollback_from, rollback_to, detail, run_url, run_at, restore_seconds, run_attempt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT (repo, run_id) DO UPDATE SET head_sha = excluded.head_sha, pr = excluded.pr, outcome = excluded.outcome,
           rollback_from = excluded.rollback_from, rollback_to = excluded.rollback_to, detail = excluded.detail,
           restore_seconds = excluded.restore_seconds, run_attempt = excluded.run_attempt, recorded_at = datetime('now')
         WHERE excluded.run_attempt > deploy_outcomes.run_attempt`,
      )
        .bind(
          full,
          namespace,
          row.run_id,
          row.head_sha,
          row.pr,
          row.outcome,
          row.rollback_from,
          row.rollback_to,
          row.detail,
          row.run_url,
          row.run_at,
          row.restore_seconds,
          attempt,
        )
        .run();
    }
    newest ??= row;
  }
  return newest;
}
