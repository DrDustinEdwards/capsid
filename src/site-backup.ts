import type { Env } from "./env";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";
import { jsonResponse } from "@dustinedwards/site-runtime/http";
import { behindGate } from "./portal-auth";
import type { FetchLike } from "./http";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
import { BACKUP_STALE_HOURS, backupFreshness } from "./health";
import {
  OFFACCOUNT_REPORT_KEY,
  isOffaccountSite,
  offaccountSiteOf,
  parseDumpStamp,
} from "./offaccount";
import { readSiteConfig } from "./ops-sites";
import type { SiteOperator } from "./ops-types/sites";
import type { PortalBackups, SiteBackupRow, SiteBackupStatus } from "./ops-types/views";
import { callOperator, tokenSet, type OperatorCall } from "./site-operator";
import { describeRuns, runsSucceeded } from "@dustinedwards/site-runtime/cron";
import { operatorRefusal } from "./site-jobs";
import { takeLimit } from "./site-repair";
import { auditStatement } from "./store-guards";
import { taskRunStatements } from "./task-runs";
import {
  OFFACCOUNT_LATE_HOURS,
  OFFACCOUNT_STALE_HOURS,
  type OffaccountReport,
} from "./watcher-offaccount";

// Every site's backups in one place: checking them and backing up now are Capsid Admin's, not each site's own admin MCP.

const BACKUP_AUDIT_ACTION = "site-backup";
/** The rate limit's key for back up now (src/site-repair.ts takeLimit): two minutes apart per site. */
export const BACKUP_LIMIT = "run_job:backup";

interface BackupSite {
  namespace: string;
  origin: string;
  operator: SiteOperator;
}

export const NO_BACKUP_SITES =
  "no site sets backup: true in its operator configuration, so there is nothing to back up.";

/** The sites whose operator configuration sets backup: true, in namespace order. */
export async function backupSites(
  env: Env,
  rows?: Awaited<ReturnType<typeof readSiteConfig>>,
): Promise<BackupSite[]> {
  return (rows ?? (await readSiteConfig(env.DB)))
    .filter(
      (r): r is typeof r & { origin: string; operator: SiteOperator } =>
        !!r.origin && !!r.operator?.backup,
    )
    .map((r) => ({ namespace: r.namespace, origin: r.origin, operator: r.operator }))
    .sort((a, b) => a.namespace.localeCompare(b.namespace));
}

/** Where a backup click would call, as one digest: its preview binds it, so the click calls what the preview named. */
export const backupTargetsDigest = (sites: BackupSite[]): Promise<string> =>
  sha256Hex(
    sites
      .map((s) => `${s.namespace} ${s.origin}${s.operator.path} ${s.operator.auth_var}`)
      .join("\n"),
  );

async function amazonCopies(
  env: Env,
): Promise<{ received_at: string | null; sites: OffaccountReport["sites"] } | null> {
  try {
    const report = await env.APP_KV.get<OffaccountReport>(OFFACCOUNT_REPORT_KEY, "json");
    return report ? { received_at: report.received_at, sites: report.sites } : null;
  } catch {
    return null;
  }
}

/** Every site's backup state now, uncached. A site that cannot be read says why; the rest are still read. */
export async function readSiteBackups(
  env: Env,
  fetchImpl: FetchLike = fetch,
): Promise<PortalBackups> {
  const rows = await readSiteConfig(env.DB);
  const [sites, amazon, capsid] = await Promise.all([
    backupSites(env, rows),
    amazonCopies(env),
    backupFreshness(env),
  ]);
  const amazonFor = (namespace: string) => {
    // A further host (carrel-mcp) reports its site's copy (carrel): the copy is of the site's database.
    const site = offaccountSiteOf(namespace);
    const line = site ? amazon?.sites[site] : undefined;
    // The report names a run by its id; the answer gives its time, like every other field.
    return line
      ? {
          newest: line.newest ? (parseDumpStamp(line.newest)?.toISOString() ?? null) : null,
          bytes: line.bytes,
        }
      : null;
  };
  const read = await Promise.all(
    sites.map(async (site): Promise<SiteBackupRow> => {
      const call = await callOperator(env, site, "backup_status", fetchImpl, { backup: true });
      return {
        namespace: site.namespace,
        origin: site.origin,
        status:
          call.ok && call.data && typeof call.data === "object"
            ? (call.data as SiteBackupStatus)
            : null,
        error: call.error,
        amazon: amazonFor(site.namespace),
      };
    }),
  );
  // A site is checked when it or any further host of it (carrel-mcp for carrel) sets backup: true.
  const checked = new Set(sites.map((s) => offaccountSiteOf(s.namespace)));
  const unconfigured = rows
    .filter(
      (r) =>
        r.origin &&
        isOffaccountSite(r.namespace) &&
        r.namespace !== "capsid" &&
        !checked.has(r.namespace),
    )
    .map((r) => r.namespace);
  return {
    read_at: new Date().toISOString(),
    capsid: { status: capsid, amazon: amazonFor("capsid") },
    sites: read,
    amazon_report_at: amazon?.received_at ?? null,
    // Sites with an Amazon copy that Capsid cannot check or back up yet: no backup: true.
    not_configured: unconfigured,
    windows: {
      dump_stale: BACKUP_STALE_HOURS,
      copy_late: OFFACCOUNT_LATE_HOURS,
      copy_stale: OFFACCOUNT_STALE_HOURS,
    },
  };
}

export type BackupRun =
  | { namespace: string; ran: false; refusal: string }
  | { namespace: string; ran: true; call: OperatorCall; line: string; recorded: boolean };

function backupLine(call: OperatorCall): string {
  return describeRuns("run_job { backup: true }", call);
}

/** Why backups cannot run on `namespace`, or null. Reads only, so the control's preview refuses what the run refuses. */
export function backupRefusal(env: Env, namespace: string): Promise<string | null> {
  return operatorRefusal(env, namespace, (operator) =>
    operator.backup
      ? null
      : `${namespace} does not set backup: true in its operator configuration.`,
  );
}

async function runOne(
  env: Env,
  site: BackupSite,
  args: { actor: string; via: string },
  fetchImpl: FetchLike,
): Promise<BackupRun> {
  const wait = await takeLimit(env, site.namespace, BACKUP_LIMIT, false);
  if (wait)
    return {
      namespace: site.namespace,
      ran: false,
      refusal: `back up now on ${site.namespace} waits: ${wait}`,
    };
  const started = new Date();
  const call = await callOperator(env, site, "run_job", fetchImpl, {
    backup: true,
    args: { backup: true },
  });
  // The site answers 200 with each job's own outcome, so a failed dump is read from the runs.
  const ok = runsSucceeded(call);
  const line = backupLine(call);
  let recorded = true;
  try {
    await env.DB.batch([
      auditStatement(env.DB, args.actor, BACKUP_AUDIT_ACTION, site.namespace, null, {
        tool: "run_job",
        backup: true,
        via: args.via,
        status: call.status,
        ok,
        error: call.error,
      }),
      ...taskRunStatements(
        env.DB,
        "site-backup",
        started,
        new Date(),
        ok ? "ok" : "refused",
        `${site.namespace}: ${line} (${args.via})`,
      ),
    ]);
  } catch (err) {
    recorded = false;
    logEvent(
      "SITE_BACKUP_NOT_RECORDED",
      {
        message: `SITE_BACKUP_NOT_RECORDED ${site.namespace}: ${errorMessage(err)}`,
      },
      { level: "error" },
    );
  }
  return { namespace: site.namespace, ran: true, call, line, recorded };
}

/** Back up now: run_job { backup: true } on one site, or on every site that sets backup: true, at once. */
export async function runSiteBackups(
  env: Env,
  args: { namespace?: string; actor: string; via: string; targets: string | undefined },
  fetchImpl: FetchLike = fetch,
): Promise<{ ok: true; runs: BackupRun[] } | { ok: false; refusal: string }> {
  const all = await backupSites(env);
  if (args.namespace) {
    const refusal = await backupRefusal(env, args.namespace);
    if (refusal) return { ok: false, refusal };
  }
  const targets = args.namespace ? all.filter((s) => s.namespace === args.namespace) : all;
  if (targets.length === 0)
    return {
      ok: false,
      refusal: NO_BACKUP_SITES,
    };
  // Every click carries its preview's digest; one without it is refused like one that differs.
  if ((await backupTargetsDigest(targets)) !== args.targets)
    return {
      ok: false,
      refusal:
        "the sites to back up, or where one is called, changed after the preview. Preview again and confirm what it shows now.",
    };
  const runs = await Promise.all(
    targets.map((site) =>
      tokenSet(env, site.operator)
        ? runOne(env, site, args, fetchImpl)
        : Promise.resolve<BackupRun>({
            namespace: site.namespace,
            ran: false,
            refusal: `the Capsid Worker secret ${site.operator.auth_var} is not set.`,
          }),
    ),
  );
  return { ok: true, runs };
}

export const PORTAL_BACKUPS_PATH = "/portal/api/backups";

/** GET /portal/api/backups, Health's Backups tab. */
export const handlePortalBackups = behindGate(async (_request, env) =>
  jsonResponse(await readSiteBackups(env)),
);
