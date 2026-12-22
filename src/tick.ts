import type { Env } from "./env";
import { offaccountDispatchTick, releaseDispatchTick } from "./workflow-dispatch";
import { runTask, TASKS, type TaskId, type TaskResult } from "./task-runs";
import { runQueuedCapsidJobs } from "./site-jobs";
import { watcherTick } from "./watcher";
import { gatherFindings } from "./watcher-gather";
import { maintenanceTick } from "./maintenance";
import { publicBuildTick } from "./public-data";
import { systemFactsTick } from "./system-facts";
import { docIndexTick } from "./doc-index";
import { pushTick } from "./push";
import { sitePulseTick } from "./site-pulse";
import { type Fetch, signedInCrawlTick } from "./signed-in-crawl";
import { digestTick } from "./digest";
import { lintWeeklyTick } from "./lint-weekly";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
import { CRON_SKIPPED } from "@dustinedwards/site-runtime/cron";
import { withLease } from "@dustinedwards/site-runtime/cron-lock";
import { MINUTE_MS } from "./time";

// One tick step as its own task in the run ledger. A throw is recorded and logged, never rethrown, so one
// step cannot stop the rest; a step that did not run records nothing; `failed` makes the run refused.
type Ran<T> = T extends { ran: true } ? T : T extends { ran: false } ? never : T;

async function step<T extends { ran: boolean }>(
  env: Env,
  id: TaskId,
  body: () => Promise<T>,
  failed: (report: Ran<T>) => boolean = () => false,
): Promise<void> {
  const tag = id.toUpperCase().replaceAll("-", "_");
  await runTask(
    env,
    id,
    body,
    (value) => {
      if (!value.ran) return null;
      const report = value as Ran<T> & { note: string };
      const bad = failed(report);
      logEvent(tag, { message: `${tag} ${report.note}` }, { level: bad ? "error" : "log" });
      return { outcome: bad ? "refused" : "ok", reason: report.note };
    },
    { tag: `${tag}_THREW:`, rethrow: false },
  );
}

// In order: the push step runs after the watcher, so a rollback it just recorded is alerted this tick.
async function runTick(env: Env, now: Date, self?: Fetch): Promise<void> {
  await step(env, "watcher", () => watcherTick(env, now, () => gatherFindings(env, now)));
  await step(
    env,
    "offaccount-dispatch",
    () => offaccountDispatchTick(env, now),
    (r) => !r.ok,
  );
  await step(
    env,
    "release-dispatch",
    () => releaseDispatchTick(env, now),
    (r) => !r.ok,
  );
  await step(env, "maintenance", () => maintenanceTick(env, now));
  // A code map that would not parse is refused; the model was still built.
  await step(
    env,
    "public-build",
    () => publicBuildTick(env, now),
    (r) => "codeFailed" in r,
  );
  await step(
    env,
    "system-facts",
    () => systemFactsTick(env, now),
    (r) => r.failed,
  );
  await step(
    env,
    "doc-index",
    () => docIndexTick(env),
    (r) => r.failed > 0,
  );
  await step(env, "site-pulse", () => sitePulseTick(env, now));
  if (self) await step(env, "signed-in-crawl", () => signedInCrawlTick(env, now, self));
  await step(
    env,
    "push",
    () => pushTick(env, now),
    (r) => r.sent.length === 0,
  );
  await step(
    env,
    "lint-weekly",
    () => lintWeeklyTick(env, now),
    (r) => r.failed,
  );
  await step(
    env,
    "digest",
    () => digestTick(env, now),
    (r) => !r.sent,
  );
}

const TICK_MS = 5 * MINUTE_MS;
// Twice the tick's timeout, as runJobs leases a job.
const TICK_LEASE_MS = 2 * (TASKS.find((t) => t.id === "tick")?.timeout_ms ?? TICK_MS);

// TICK_CRON's work, from the trigger and from CronTicker: the run-now asks, and the tick under its lease, so a late
// trigger and the ticker never run it at once. The tick's throw is rethrown so the invocation shows as failed.
export async function runTickCron(env: Env, self?: Fetch): Promise<void> {
  await Promise.all([
    runQueuedCapsidJobs(env).catch((err: unknown) =>
      logEvent(
        "RUN_NOW_THREW",
        { message: `RUN_NOW_THREW ${errorMessage(err)}` },
        { level: "error" },
      ),
    ),
    runTask(
      env,
      "tick",
      () => withLease(env.CRON_LOCK, "tick", TICK_LEASE_MS, () => runTick(env, new Date(), self)),
      (ran): TaskResult =>
        ran === CRON_SKIPPED
          ? null
          : { outcome: "ok", reason: "the tick's steps ran; each records its own run" },
      { tag: "TICK_THREW", rethrow: true },
    ),
  ]);
}

// The trigger missed a run: no tick has started within a period and a minute.
export async function tickMissed(env: Env, now: Date): Promise<boolean> {
  const last = await env.DB.prepare(
    `SELECT started_at FROM task_runs WHERE task = 'tick' ORDER BY id DESC LIMIT 1`,
  ).first<{ started_at: string }>();
  return !last || now.getTime() - Date.parse(last.started_at) > TICK_MS + MINUTE_MS;
}
