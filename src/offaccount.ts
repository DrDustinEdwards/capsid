// /backup/credential mints a read credential only for a bucket named here: the bucket comes from this
// pinned table, never from the request or an editable row such as ops_sites.
// Each site dumps into its own bucket under d1-dump's prefix (BACKUP_DUMP_PREFIX in src/signed-requests.ts).
// The watcher compares `database` with every D1 database a Worker binds, so one with no Amazon copy is a finding.
export const OFFACCOUNT_SOURCES = {
  capsid: { bucket: "capsid-media", database: "capsid" },
  germomics: { bucket: "germomics-backups", database: "germomics" },
  txasm: { bucket: "txasm-backups", database: "txasm" },
  foxing: { bucket: "foxing-backups", database: "foxing" },
  foxhound: { bucket: "foxhound-backups", database: "foxhound" },
  dustinedwards: { bucket: "dustinedwards-backups", database: "dustinedwards" },
  julieedwards: { bucket: "julieedwards-backups", database: "julieedwards" },
  indgamers: { bucket: "indgamers-backups", database: "indgamers" },
  carrel: { bucket: "carrel-backups", database: "carrel" },
  bsw: { bucket: "bsw-backups", database: "bsw" },
  home: { bucket: "home-backups", database: "home" },
} as const satisfies Record<string, { bucket: string; database: string }>;

export type OffaccountSite = keyof typeof OFFACCOUNT_SOURCES;

// The Durable Object that feeds the tool-call logs prunes after 90 days, so days 90 to 365 exist only
// in Cloudflare; capsid-backups copies each bucket add-only. Pinned like the sites.
export const OFFACCOUNT_AUDIT_SOURCES = {
  "capsid-mcp": "capsid-mcp-tool-calls",
  "carrel-desk": "carrel-desk-tool-calls",
  "dustinedwards-admin-mcp": "dustinedwards-admin-mcp-tool-calls",
  foxhound: "foxhound-tool-calls",
  "foxhound-admin-mcp": "foxhound-admin-mcp-tool-calls",
  "foxing-admin-mcp": "foxing-admin-mcp-tool-calls",
} as const satisfies Record<string, string>;

export type OffaccountAudit = keyof typeof OFFACCOUNT_AUDIT_SOURCES;

export const OFFACCOUNT_AUDITS = Object.keys(OFFACCOUNT_AUDIT_SOURCES) as OffaccountAudit[];

export function isOffaccountAudit(name: string): name is OffaccountAudit {
  return Object.hasOwn(OFFACCOUNT_AUDIT_SOURCES, name);
}

// Callers that send no site keep working through the cutover.
export const OFFACCOUNT_DEFAULT_SITE: OffaccountSite = "capsid";

export const OFFACCOUNT_SITES = Object.keys(OFFACCOUNT_SOURCES) as OffaccountSite[];

// Own keys only, so "constructor" or "__proto__" is an unknown site like any other.
export function isOffaccountSite(site: string): site is OffaccountSite {
  return Object.hasOwn(OFFACCOUNT_SOURCES, site);
}

// A row keyed `<site>-<host>` (such as carrel-mcp) belongs to the longest site it starts with.
export function offaccountSiteOf(namespace: string): OffaccountSite | null {
  if (isOffaccountSite(namespace)) return namespace;
  const owners = OFFACCOUNT_SITES.filter((s) => namespace.startsWith(s + "-")).sort(
    (a, b) => b.length - a.length,
  );
  return owners[0] ?? null;
}

// The Worker holds no AWS key: the bucket's state reaches it only through watch.yml's signed report.
// APP_KV is enough: a lost report is rewritten by the next run, and its absence is a finding.
export const OFFACCOUNT_REPORT_PATH = "/backup/offaccount-report";
export const OFFACCOUNT_REPORT_KEY = "offaccount:report";

// `2026-09-12T09-00-11-132Z` as d1-dump writes it. Anchored, so a stray name yields null
// rather than looking like a fresh backup.
const DUMP_STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

export function parseDumpStamp(name: string): Date | null {
  const m = DUMP_STAMP.exec(name);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, ms] = m;
  const at = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`);
  // Date rolls February 30 into March, so only a time that writes back as the same name is real.
  return !Number.isNaN(at.getTime()) && at.toISOString().replace(/[:.]/g, "-") === name ? at : null;
}

// A run id is a dump's own time, so one that is not a real time, or is ahead of the clock by more
// than a slow clock explains, is refused: the watcher would read it as a copy that can never go stale.
const RUN_AHEAD_MS = 5 * 60_000;

export interface OffaccountSiteReport {
  newest: string | null;
  bytes: number | null;
  recent_bytes: number[];
  weekly: string | null;
  monthly: string | null;
}

const runOrNull = (v: unknown): v is string | null =>
  v === null ||
  (typeof v === "string" &&
    (parseDumpStamp(v)?.getTime() ?? Infinity) <= Date.now() + RUN_AHEAD_MS);
const size = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function siteLine(v: unknown): OffaccountSiteReport | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const { newest, bytes, recent_bytes, weekly, monthly } = v as Record<string, unknown>;
  if (!runOrNull(newest) || !runOrNull(weekly) || !runOrNull(monthly)) return null;
  if (!(bytes === null || size(bytes)) || (newest === null) !== (bytes === null)) return null;
  if (!Array.isArray(recent_bytes) || recent_bytes.length > 14 || !recent_bytes.every(size))
    return null;
  return { newest, bytes, recent_bytes, weekly, monthly };
}

// Every site is required, so a report that forgot one cannot read as that site being fine; an unknown
// site is refused, so the two lists cannot drift apart silently.
export function parseOffaccountReport(
  body: string,
):
  | { ok: true; jti: string; sites: Record<OffaccountSite, OffaccountSiteReport> }
  | { ok: false; refusal: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, refusal: "the report body is not JSON" };
  }
  const { jti, sites } = (parsed ?? {}) as { jti?: unknown; sites?: unknown };
  if (typeof jti !== "string" || jti.length < 8 || jti.length > 128)
    return { ok: false, refusal: "the report must carry a jti of 8 to 128 characters" };
  if (typeof sites !== "object" || sites === null || Array.isArray(sites))
    return { ok: false, refusal: "the report must carry a sites object" };
  const named = Object.keys(sites);
  const unknown = named.filter((s) => !isOffaccountSite(s));
  if (unknown.length)
    return { ok: false, refusal: `the report names unknown sites: ${unknown.join(", ")}` };
  const missing = OFFACCOUNT_SITES.filter((s) => !named.includes(s));
  if (missing.length) return { ok: false, refusal: `the report leaves out: ${missing.join(", ")}` };
  const out = {} as Record<OffaccountSite, OffaccountSiteReport>;
  for (const site of OFFACCOUNT_SITES) {
    const line = siteLine((sites as Record<string, unknown>)[site]);
    if (!line)
      return {
        ok: false,
        refusal: `${site}: expected {newest, bytes, recent_bytes, weekly, monthly}, each run a run id or null`,
      };
    out[site] = line;
  }
  return { ok: true, jti, sites: out };
}
