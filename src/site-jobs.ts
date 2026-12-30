import type { Env } from "./env";
import type { FetchLike } from "./http";
import { exportAuditLog } from "@dustinedwards/site-runtime/audit-log";
import { CRON_SKIPPED, describeRuns, runsSucceeded } from "@dustinedwards/site-runtime/cron";
import { withLease } from "@dustinedwards/site-runtime/cron-lock";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
import { withAuditKey } from "./audit-key";
import { backupTaskResult, runBackup } from "./backup";
import { readSiteRow } from "./ops-sites";
import type { SiteOperator } from "./ops-types/sites";
import { callOperator, tokenSet } from "./site-operator";
import { takeLimit } from "./site-repair";
import { auditStatement } from "./store-guards";
import { supersedePass } from "./supersede";
import { runTask, taskRunStatements, type TaskId, type TaskResult } from "./task-runs";
import { MINUTE_MS } from "./time";

// RUN A SCHEDULED JOB NOW, ON ANY SITE One control, run_job { namespace, name }, in place of a "run
// now" copy of a job's work on each site.

const JOB_AUDIT_ACTION = "site-job";
const JOB_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
// The sites name their backup jobs with the word: backup, media-backup, backup-uploads.
const BACKUP_JOB = /(^|-)backup(-|$)/;

/** The namespace whose jobs are this Worker's own. */
export const CAPSID_NAMESPACE = "capsid";

type Judged = { ok: boolean; line: string };

/** Capsid's BACKUP_CRON jobs by name: the task each records under and its body with its judge. */
const CAPSID_JOB_BODIES = {
  backup: {
    task: "backup",
    tag: "BACKUP",
    run: (env: Env) => runBackup(env),
    judge: backupTaskResult,
  },
  // The tool-call log's daily copy to AUDIT_BUCKET and the 90-day prune of copied rows (area
  // 11, L6-L7). It throws on a failed write, so the run is recorded threw and /health's
  // tool-call-log check warns after two days. verified says whether the copy's chain checked.
  "tool-call-log-export": {
    task: "tool-call-log-export",
    tag: "TOOL_CALL_LOG_EXPORT",
    run: (env: Env) => exportAuditLog(withAuditKey(env), env.AUDIT_BUCKET),
    judge: (done: Awaited<ReturnType<typeof exportAuditLog>>): TaskResult => ({
      outcome: "ok",
      reason: `copied ${done.exported} rows in ${done.objects.length} objects; pruned ${done.pruned}; chain ${done.verified ? (done.verified.ok ? "verified" : `broken at ${done.verified.seq}: ${done.verified.reason}`) : "had nothing to verify"}`,
    }),
  },
  // design-hybrid-search 3.4.
  supersede: {
    task: "supersede",
    tag: "SUPERSEDE_PASS",
    run: (env: Env) => supersedePass(env),
    judge: (report: Awaited<ReturnType<typeof supersedePass>>): TaskResult => {
      if (report.marked.length === 0) return null;
      const line = report.marked.map((m) => `${m.document} by ${m.by}`).join("; ");
      return {
        outcome: "ok",
        reason: `marked ${report.marked.length} superseded${report.more ? " (more next pass)" : ""}: ${line}`,
      };
    },
  },
} as const satisfies Record<
  string,
  {
    task: TaskId;
    tag: string;
    run: (env: Env) => Promise<never> | Promise<unknown>;
    judge: (v: never) => TaskResult;
  }
>;

export type CapsidJob = keyof typeof CAPSID_JOB_BODIES;
export const CAPSID_JOBS = Object.keys(CAPSID_JOB_BODIES) as CapsidJob[];
const isCapsidJob = (name: string): name is CapsidJob => Object.hasOwn(CAPSID_JOB_BODIES, name);

// Past the 15-minute cron wall, so a run cut off there still holds its lease.
const JOB_LEASE_MS = 16 * MINUTE_MS;

// One of Capsid's own BACKUP_CRON jobs through runTask, under its CronLock lease, so a trigger and a run now never run
// it at once; `claim` runs once the lease is held. Only the nightly trigger rethrows a throw.
export async function runCapsidJob(
  env: Env,
  name: CapsidJob,
  rethrow: boolean,
  claim: () => Promise<void> = async () => {},
): Promise<Judged> {
  const job = CAPSID_JOB_BODIES[name];
  let judged: TaskResult = null;
  let skipped = false;
  await runTask(
    env,
    job.task,
    () =>
      withLease(env.CRON_LOCK, name, JOB_LEASE_MS, async () => {
        await claim();
        return job.run(env) as Promise<unknown>;
      }),
    (value) => {
      if (value === CRON_SKIPPED) {
        skipped = true;
        return null;
      }
      judged = (job.judge as (v: unknown) => TaskResult)(value);
      return judged;
    },
    { tag: `${job.tag}${rethrow ? "_CRON" : "_NOW"}_THREW`, rethrow },
  );
  if (skipped) return { ok: true, line: `capsid ${name}: skipped; another run holds its lease` };
  const result = judged as TaskResult;
  if (result)
    return {
      ok: result.outcome === "ok",
      line: `capsid ${name}: ${result.outcome}: ${result.reason}`,
    };
  return { ok: true, line: `capsid ${name}: ran, nothing to record` };
}

// A run now never runs in the click's request, which is canceled when the client disconnects (waitUntil adds 30 s;
// a dump cut there held its lease an hour, 2026-11-25). The next TICK_CRON runs the ask with the cron's 15-minute wall.
const RUN_NOW_KEY = (name: CapsidJob) => `capsid:run-now:${name}`;
const RUN_NOW_TTL_SECONDS = 86400;

/** Ask the next tick to run one of Capsid's own jobs; answers at once. */
async function queueCapsidJob(env: Env, name: CapsidJob, actor: string): Promise<Judged> {
  await env.APP_KV.put(RUN_NOW_KEY(name), `${new Date().toISOString()} ${actor}`, {
    expirationTtl: RUN_NOW_TTL_SECONDS,
  });
  return {
    ok: true,
    line: `capsid ${name}: started; it runs within five minutes, on the next tick, and records a task_runs row (${CAPSID_JOB_BODIES[name].task})`,
  };
}

// Each ask runs once; one asked while its job's lease is held waits for a later tick.
export async function runQueuedCapsidJobs(env: Env): Promise<void> {
  await Promise.all(
    CAPSID_JOBS.map(async (name) => {
      if ((await env.APP_KV.get(RUN_NOW_KEY(name))) === null) return;
      await runCapsidJob(env, name, false, () => env.APP_KV.delete(RUN_NOW_KEY(name)));
    }),
  );
}

/** Why `name` cannot run on `namespace`, or null. Reads only, so the preview refuses what the run refuses. */
export async function jobRefusal(
  env: Env,
  namespace: string,
  name: string,
): Promise<string | null> {
  if (!JOB_NAME.test(name)) return `'${name}' is not a job name.`;
  if (namespace === CAPSID_NAMESPACE)
    return isCapsidJob(name)
      ? null
      : `Capsid's jobs that run now are ${CAPSID_JOBS.join(", ")}; '${name}' is not one.`;
  return operatorRefusal(env, namespace, (operator) =>
    BACKUP_JOB.test(name) && !operator.backup
      ? `'${name}' is a backup job, and ${namespace} does not set backup: true in its operator configuration.`
      : null,
  );
}

// Why nothing can be called on `namespace`'s operator API, or null: it is not a configured site,
// has no operator API, `also` refuses (a caller's own condition on the operator), or the operator's
// secret is not set. Reads only.
export async function operatorRefusal(
  env: Env,
  namespace: string,
  also?: (operator: SiteOperator) => string | null,
): Promise<string | null> {
  const row = await readSiteRow(env.DB, namespace);
  if (!row?.origin) return `${namespace} is not a configured site.`;
  if (!row.operator)
    return (
      row.operator_problem ??
      `${namespace} has no operator API configured, so Capsid may call nothing on it.`
    );
  const own = also?.(row.operator);
  if (own) return own;
  if (!tokenSet(env, row.operator))
    return `the Capsid Worker secret ${row.operator.auth_var} is not set, so nothing can be called on ${namespace}.`;
  return null;
}

export type JobRun =
  | { ran: false; refusal: string }
  | { ran: true; ok: boolean; line: string; recorded: boolean };

/** Run `name` now on `namespace`: Capsid's own job in this Worker, or the site's through run_job. */
export async function runSiteJob(
  env: Env,
  args: { namespace: string; name: string; actor: string; via: string },
  fetchImpl: FetchLike = fetch,
): Promise<JobRun> {
  const refusal = await jobRefusal(env, args.namespace, args.name);
  if (refusal) return { ran: false, refusal };
  if (args.namespace === CAPSID_NAMESPACE) {
    const done = await queueCapsidJob(env, args.name as CapsidJob, args.actor);
    return { ran: true, ok: done.ok, line: done.line, recorded: true };
  }
  const row = await readSiteRow(env.DB, args.namespace);
  if (!row?.origin || !row.operator)
    return { ran: false, refusal: `${args.namespace} is not a configured site.` };
  const site = { origin: row.origin, operator: row.operator };
  const wait = await takeLimit(env, args.namespace, `run_job:${args.name}`, false);
  if (wait) return { ran: false, refusal: `${args.name} on ${args.namespace} waits: ${wait}` };
  const started = new Date();
  const call = await callOperator(env, site, "run_job", fetchImpl, {
    job: true,
    args: { job: args.name },
  });
  const ok = runsSucceeded(call);
  const line = describeRuns("run_job", call);
  let recorded = true;
  try {
    await env.DB.batch([
      auditStatement(env.DB, args.actor, JOB_AUDIT_ACTION, args.namespace, null, {
        tool: "run_job",
        job: args.name,
        via: args.via,
        status: call.status,
        ok,
        error: call.error,
      }),
      ...taskRunStatements(
        env.DB,
        "site-job",
        started,
        new Date(),
        ok ? "ok" : "refused",
        `${args.namespace}: ${line} (${args.via})`,
      ),
    ]);
  } catch (err) {
    recorded = false;
    logEvent(
      "SITE_JOB_NOT_RECORDED",
      {
        message: `SITE_JOB_NOT_RECORDED ${args.namespace}: ${errorMessage(err)}`,
      },
      { level: "error" },
    );
  }
  return { ran: true, ok, line, recorded };
}
