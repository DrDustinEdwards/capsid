import { dayKey } from "@dustinedwards/site-runtime/time";
import { canDispatch } from "@dustinedwards/site-runtime/github";
import type { Env } from "./env";
import { ghFetch } from "./github/client";

import { errorMessage } from "@dustinedwards/site-runtime/log";

// Starts a daily workflow from this Worker's tick instead of waiting on GitHub's schedule. GitHub documents that a
// scheduled workflow can be delayed under load, and these have started hours late or not at all: capsid-backups' nightly
// copy (offaccount.yml) left every site's Amazon copy flagged late, and devkit's daily release (release-batch.yml) has
// started 4 to 9 hours after its 14:23 slot, or not by evening.

const OWNER = "DrDustinEdwards";

type Job = {
  repo: string;
  workflow: string;
  /** The branch to start it on. */
  ref: string;
  /** The workflow's own schedule slot, UTC, HH:MM. The tick starts it two minutes after. */
  slot: string;
  /** The KV key prefix, so each job keeps its own once-a-day, retry and probe marks. */
  key: string;
};

// capsid-backups' own schedule is 11:23 UTC. The sites' last nightly dump is 05:00 UTC.
const OFFACCOUNT: Job = {
  repo: "capsid-backups",
  workflow: "offaccount.yml",
  ref: "master",
  slot: "11:23",
  key: "offaccount-dispatch",
};
// devkit's schedule is 14:23 UTC. A run GitHub starts late after Capsid's is not a second release: the batch's
// concurrency group queues it behind the first, which waits for each release pull request to merge, so the late run
// finds no changeset left.
const RELEASE: Job = {
  repo: "devkit",
  workflow: "release-batch.yml",
  ref: "main",
  slot: "14:23",
  key: "release-dispatch",
};

export type DispatchReport = { ran: false } | { ran: true; ok: boolean; note: string };

/** Minutes into the UTC day when the tick starts the job: two after its slot, so a schedule that is on time wins. */
function dispatchAfter(job: Job): number {
  const [h, m] = job.slot.split(":").map(Number);
  return h * 60 + m + 2;
}

function dispatchDue(job: Job, now: Date): boolean {
  return now.getUTCHours() * 60 + now.getUTCMinutes() >= dispatchAfter(job);
}

export const offaccountDispatchTick = (env: Env, now: Date) => dispatchTick(env, now, OFFACCOUNT);
export const releaseDispatchTick = (env: Env, now: Date) => dispatchTick(env, now, RELEASE);

// Runs once per UTC day after the slot. It first asks GitHub whether the workflow has any run
// created since today's slot (schedule, a person's dispatch or an earlier try of this step), so a day the
// schedule was on time, or a person already ran it, is not run twice. A schedule run that GitHub started
// after midnight for yesterday's slot does not count: it ran before today's work was ready.
async function dispatchTick(env: Env, now: Date, job: Job): Promise<DispatchReport> {
  const day = dayKey(now, "UTC");
  const probed = await probeOncePerDay(env, day, job);
  // A failed probe is the report; a passed one is the report only when the start is not due.
  if (probed && (!probed.ok || !dispatchDue(job, now))) return probed;
  if (!dispatchDue(job, now)) return { ran: false };
  const key = `${job.key}:last`;
  if ((await env.APP_KV.get(key)) === day) return { ran: false };
  // A refusal is tried again an hour later, not every five minutes.
  const retry = `${job.key}:retry`;
  if (await env.APP_KV.get(retry)) return { ran: false };
  const report = await attempt(env, now, day, key, job).catch((err) => unreachable(err, job));
  if (report.ran && !report.ok) await env.APP_KV.put(retry, "1", { expirationTtl: 3600 });
  return report;
}

// The start: a workflow_dispatch of the job's workflow on `ref`, with no inputs.
function postDispatch(env: Env, job: Job, ref: string): Promise<Response> {
  return ghFetch(
    env,
    OWNER,
    job.repo,
    `/repos/${OWNER}/${job.repo}/actions/workflows/${job.workflow}/dispatches`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref }),
    },
  );
}

// Once per UTC day, before the start is due: does the App still hold Actions: Write on
// the repo? site-runtime's canDispatch asks for a branch that does not exist: 422 means yes
// and starts nothing, 403 or 404 means no.
async function probeOncePerDay(
  env: Env,
  day: string,
  job: Job,
): Promise<Extract<DispatchReport, { ran: true }> | null> {
  const probeKey = `${job.key}:probe`;
  const probeRetry = `${job.key}:probe-retry`;
  if ((await env.APP_KV.get(probeKey)) === day) return null;
  if (await env.APP_KV.get(probeRetry)) return null;
  let resp: { ok: boolean; status: number };
  try {
    resp = await canDispatch(
      (path, init) => ghFetch(env, OWNER, job.repo, path, init),
      OWNER,
      job.repo,
      job.workflow,
    );
  } catch (err) {
    // No token at all (the App's installation does not cover the repo) throws before any
    // answer. Without this wait it threw on every five-minute tick: 85 failed runs on 2026-11-28.
    await env.APP_KV.put(probeRetry, "1", { expirationTtl: 3600 });
    return unreachable(err, job);
  }
  if (resp.status === 422) {
    await env.APP_KV.put(probeKey, day, { expirationTtl: 3 * 24 * 3600 });
    return {
      ran: true,
      ok: true,
      note: `the App holds Actions: Write on ${job.repo} (probe answered 422)`,
    };
  }
  // A start (204) would mean the probe ref exists; either way the permission is not in doubt,
  // but only a 422 or 204 is a pass, so anything else is the refusal the ledger shows.
  if (resp.status === 204) {
    await env.APP_KV.put(probeKey, day, { expirationTtl: 3 * 24 * 3600 });
    return {
      ran: true,
      ok: true,
      note: `the App holds Actions: Write on ${job.repo} (probe started a run)`,
    };
  }
  await env.APP_KV.put(probeRetry, "1", { expirationTtl: 3600 });
  return {
    ran: true,
    ok: false,
    note: `the App may not dispatch ${job.workflow} on ${job.repo}: probe answered HTTP ${resp.status}; grant Actions: Write (docs/bootstrap.md)`,
  };
}

// The App could not get a token for the repo. GitHub answers 422 "not accessible to the parent
// installation" when the installation's repository list leaves the repo out.
function unreachable(err: unknown, job: Job): Extract<DispatchReport, { ran: true }> {
  return {
    ran: true,
    ok: false,
    note: `the App could not reach ${job.repo}: ${errorMessage(err)}. Its installation must include ${job.repo} (GitHub, Settings, Applications, Configure, Repository access)`,
  };
}

async function attempt(
  env: Env,
  now: Date,
  day: string,
  key: string,
  job: Job,
): Promise<DispatchReport> {
  const base = `/repos/${OWNER}/${job.repo}/actions/workflows/${job.workflow}`;
  const listed = await ghFetch(
    env,
    OWNER,
    job.repo,
    `${base}/runs?created=%3E%3D${day}T${job.slot}:00Z&per_page=1`,
  );
  if (!listed.ok) {
    return {
      ran: true,
      ok: false,
      note: `could not list ${job.workflow} runs: HTTP ${listed.status}`,
    };
  }
  const { total_count: total } = (await listed.json()) as {
    total_count?: number;
  };
  if (typeof total !== "number") {
    return {
      ran: true,
      ok: false,
      note: `${job.workflow} runs list had no total_count`,
    };
  }
  if (total > 0) {
    await env.APP_KV.put(key, day, { expirationTtl: 3 * 24 * 3600 });
    return {
      ran: true,
      ok: true,
      note: `${job.workflow} already has ${total} run since ${job.slot} UTC; left alone`,
    };
  }

  const dispatched = await postDispatch(env, job, job.ref);
  if (dispatched.status !== 204) {
    return {
      ran: true,
      ok: false,
      note: `dispatching ${job.workflow} was refused: HTTP ${dispatched.status}`,
    };
  }
  await env.APP_KV.put(key, day, { expirationTtl: 3 * 24 * 3600 });
  return {
    ran: true,
    ok: true,
    note: `started ${job.workflow} on ${job.ref}: no run had started by ${now.toISOString().slice(11, 16)} UTC`,
  };
}
