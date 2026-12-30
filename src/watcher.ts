import type { Env } from "./env";
import { type HealthReport } from "./health";
import { d1FindingMemory, onSighting, type FindingMemory } from "./watcher-findings";
import { type SiteMapDrift } from "./ops-sites";
import type { ExpirySnapshot, SiteCloudflare } from "./ops-types/sites";
import { archiveRevokedAgents } from "./agents-archive";
import {
  buildSnapshot,
  readSnapshot,
  writeSnapshot,
  type CiObservation,
  type OffaccountObservation,
  type OpsSnapshot,
  type SiteProbe,
} from "./ops-snapshot";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
import type { Finding } from "./watcher-detect";
import { type WatcherCheck, WATCHER_CHECKS, owningCheck } from "./watcher-checks";
import { MINUTE_MS } from "./time";
import { CRON_SKIPPED } from "@dustinedwards/site-runtime/cron";
import { withLease } from "@dustinedwards/site-runtime/cron-lock";

// The watcher looks at the surface every half hour and records what is wrong in watcher_findings,
// which the board shows. It holds no blast-radius flag and cannot fix anything.

const WATCHER_NAME = "watcher";
export const WATCHER_ACTOR = `agent:${WATCHER_NAME}`;

export const WATCHER_LAST_KEY = "watcher:last";

// The tick runs every five minutes, so all but one invocation in six returns after one KV read.
export const WATCHER_CADENCE_MINUTES = 30;

export type DueVerdict = { due: true; reason: string } | { due: false; reason: string };

export function passDue(lastIso: string | null, minutes: number, now: Date): DueVerdict {
  if (!lastIso) return { due: true, reason: "the watcher has not run yet." };
  const last = Date.parse(lastIso);
  // A corrupt stamp runs the pass: an extra pass is cheap, a watcher that silently
  // stopped is not.
  if (Number.isNaN(last))
    return {
      due: true,
      reason: `last-run stamp '${lastIso}' does not parse; running rather than blocking.`,
    };
  const elapsed = (now.getTime() - last) / MINUTE_MS;
  if (elapsed < minutes)
    return {
      due: false,
      reason: `${Math.floor(elapsed)} of ${minutes} minutes since the last pass.`,
    };
  return {
    due: true,
    reason: `${Math.floor(elapsed)} minutes since the last pass, cadence is ${minutes}.`,
  };
}

export interface WatcherReport {
  ran: boolean;
  note: string;
  recorded: string[];
  cleared: string[];
}

// What a pass saw, kept for the operations dashboard (src/ops-snapshot.ts). Null
// where the read failed, so the snapshot says "could not read" rather than "none".
export interface Observed {
  health: HealthReport | null;
  offaccount: OffaccountObservation | null;
  ci: CiObservation[];
  siteMap: SiteMapDrift | null;
  probes: SiteProbe[] | null;
  // Each site's Cloudflare state, keyed by namespace. Optional so a pass assembled
  // without it (a test's Gathered) still builds a snapshot.
  cloudflare?: Record<string, SiteCloudflare>;
  // The TLS and domain expiry dates this pass read; a part that failed is null.
  expiry?: ExpirySnapshot;
}

export interface Gathered {
  findings: Finding[];
  // The checks whose reads all succeeded this pass.
  ran: ReadonlySet<WatcherCheck>;
  observed: Observed;
}

// A keyed write that moved nothing lost a race with another pass (the tick and the Portal's Refresh);
// the next pass reads the row again.
function moved(ok: boolean, fingerprint: string, what: string): void {
  if (!ok)
    logEvent(
      "WATCHER_FINDING_MOVED",
      {
        message: `WATCHER_FINDING_MOVED ${fingerprint}: the row changed between the read and the ${what}; left for the next pass`,
      },
      { level: "error" },
    );
}

// Clears what is no longer found, then records what is seen: clearing first starts the quiet period
// of a finding that flickers off before it is seen again. `held`: seen inside the quiet period.
export async function runPass(
  { findings: found, ran }: Pick<Gathered, "findings" | "ran">,
  memory: FindingMemory,
  now: Date,
): Promise<{ recorded: string[]; cleared: string[]; held: string[] }> {
  const seen = new Set(found.map((f) => f.fingerprint));
  const rows = await memory.load([...seen]);

  const cleared: string[] = [];
  // A row with no owning check is cleared only by a pass on which every check ran.
  const allRan = WATCHER_CHECKS.every((c) => ran.has(c));
  for (const row of rows.values()) {
    if (row.state === "cleared" || seen.has(row.fingerprint)) continue;
    const owner = owningCheck(row.fingerprint);
    if (owner ? !ran.has(owner) : !allRan) continue;
    const ok = await memory.clear(row, now);
    moved(ok, row.fingerprint, "clear");
    if (ok) cleared.push(row.fingerprint);
  }

  const recorded: string[] = [];
  const held: string[] = [];
  for (const f of found) {
    const row = rows.get(f.fingerprint);
    const verdict = onSighting(row ?? null, now);
    if (row && verdict.do === "quiet") {
      held.push(f.fingerprint);
      moved(await memory.sight(row, f, now), f.fingerprint, `sighting (${verdict.why})`);
      continue;
    }
    recorded.push(f.fingerprint);
    const ok = !row
      ? await memory.insert(f, now)
      : row.state === "open"
        ? await memory.sight(row, f, now)
        : await memory.open(row, f, now);
    moved(ok, f.fingerprint, "record");
  }
  return { recorded, cleared, held };
}

/** The snapshot's check list: every check, as clear, finding, or could not run. */
export function checkStates(gathered: Pick<Gathered, "findings" | "ran">): OpsSnapshot["checks"] {
  return WATCHER_CHECKS.map((id) => {
    const findings = gathered.findings
      .filter((f) => owningCheck(f.fingerprint) === id)
      .map((f) => f.fingerprint);
    return {
      id,
      state: !gathered.ran.has(id) ? "could-not-run" : findings.length ? "finding" : "clear",
      findings,
    };
  });
}

// Past the tick's five minutes, so a pass cut off there still holds its lease until the next one is due.
const WATCHER_LEASE_MS = 6 * MINUTE_MS;

// The step the five-minute tick calls. Gates on its own cadence first, unless `force` (the Portal's
// Refresh, src/ops-feed.ts), which skips that check and nothing else.
export async function watcherTick(
  env: Env,
  now: Date,
  gather: () => Promise<Gathered>,
  opts: { force?: boolean } = {},
): Promise<WatcherReport> {
  const last = await env.APP_KV.get(WATCHER_LAST_KEY).catch(() => null);
  const due: DueVerdict = opts.force
    ? { due: true, reason: "an on-demand pass." }
    : passDue(last, WATCHER_CADENCE_MINUTES, now);
  if (!due.due) return { ran: false, note: due.reason, recorded: [], cleared: [] };
  // One pass at a time: the tick's and a Refresh click's would each record and alert the same finding.
  const ran = await withLease(env.CRON_LOCK, "watcher", WATCHER_LEASE_MS, () =>
    runWatcherPass(env, now, gather, due.reason),
  );
  return ran === CRON_SKIPPED
    ? { ran: false, note: "another watcher pass is running now.", recorded: [], cleared: [] }
    : ran;
}

async function runWatcherPass(
  env: Env,
  now: Date,
  gather: () => Promise<Gathered>,
  reason: string,
): Promise<WatcherReport> {
  const started = Date.now();
  const gathered = await gather();
  const { recorded, cleared, held } = await runPass(gathered, d1FindingMemory(env), now);

  // The pass, kept for the dashboard. Before the stamp: a snapshot that fails to write
  // throws, the stamp is not written, and the next tick runs the pass again.
  const o = gathered.observed;
  await writeSnapshot(
    env,
    buildSnapshot(await readSnapshot(env), {
      now,
      pass_ms: Date.now() - started,
      cadence_min: WATCHER_CADENCE_MINUTES,
      checks: checkStates(gathered),
      health: o.health,
      offaccount: o.offaccount,
      ci: o.ci,
      site_map: o.siteMap,
      probes: o.probes,
      cloudflare: o.cloudflare,
      expiry: o.expiry,
    }),
  );

  // Revoked agents out of the live table, history kept (src/agents-archive.ts). A failed
  // move is logged and retried next pass; it never stops the pass.
  try {
    const moved = await archiveRevokedAgents(env.DB, WATCHER_ACTOR, now);
    if (moved.archived.length > 0 || moved.skipped.length > 0) {
      logEvent("WATCHER_AGENTS_ARCHIVED", {
        message: `WATCHER_AGENTS_ARCHIVED ${moved.archived.map((a) => `${a.name} (${a.reason})`).join(", ") || "none"}; changed under the move: ${moved.skipped.join(", ") || "none"}`,
      });
    }
  } catch (err) {
    logEvent(
      "WATCHER_AGENTS_ARCHIVE_FAILED",
      {
        message: `WATCHER_AGENTS_ARCHIVE_FAILED: ${errorMessage(err)}`,
      },
      { level: "error" },
    );
  }

  // Written last and only on a pass that ran. A stamp written first would make a
  // throwing pass look completed and skip the next several ticks.
  await env.APP_KV.put(WATCHER_LAST_KEY, now.toISOString());
  return {
    ran: true,
    note: `${reason} recorded ${recorded.length}, cleared ${cleared.length}, held ${held.length}.`,
    recorded,
    cleared,
  };
}
