// Which check produces each fingerprint. An open finding is cleared only when the check that would find
// it again actually ran: a failed read is not evidence the problem went away.
export const WATCHER_CHECKS = [
  "health",
  "master head",
  "migrations",
  "offaccount",
  "offaccount drill",
  "offaccount coverage",
  "ci",
  "site map",
  "repo map",
  "site probes",
  "cloudflare",
  "live checks",
  "site repairs",
  "agent anomalies",
  "domains",
  "deploys",
  "stale canon",
] as const;
export type WatcherCheck = (typeof WATCHER_CHECKS)[number];

// What a finding is for: every alert actionable, the rest to a digest.
export type FindingClass = "alert" | "digest" | "attention";

// First match wins. A fingerprint no row matches has no owner (so it is cleared only when every check ran) and is an alert.
const PATTERNS: ReadonlyArray<readonly [RegExp, WatcherCheck, FindingClass]> = [
  [/^(health-degraded|backup-stale|backup-never)$/, "health", "alert"],
  [/^deploy-drift-/, "master head", "alert"],
  [/^schema-behind-/, "migrations", "alert"],
  [/^schema-ahead-/, "migrations", "digest"],
  [/^offaccount-drill-/, "offaccount drill", "alert"],
  [/^offaccount-uncovered-/, "offaccount coverage", "alert"],
  [/^offaccount-late-/, "offaccount", "attention"],
  [/^offaccount-/, "offaccount", "alert"],
  [/^ci-red-/, "ci", "alert"],
  [/^site-map-drift-/, "site map", "alert"],
  [/^unmapped-repo/, "repo map", "alert"],
  [/^site-down-/, "site probes", "alert"],
  [/^site-(errors|cpu)-/, "cloudflare", "alert"],
  [/^live-config-/, "live checks", "alert"],
  [/^live-/, "live checks", "digest"],
  [/^site-health-/, "site repairs", "alert"],
  [/^site-weekly-/, "site repairs", "digest"],
  [/^anomaly-/, "agent anomalies", "attention"],
  [/^domain-expiry-/, "domains", "alert"],
  [/^deploy-(rolled-back|rollback-failed)-/, "deploys", "alert"],
  [/^stale-canon-/, "stale canon", "digest"],
];

const row = (fingerprint: string) => PATTERNS.find(([pattern]) => pattern.test(fingerprint));

export function owningCheck(fingerprint: string): WatcherCheck | null {
  return row(fingerprint)?.[1] ?? null;
}

export function findingClass(fingerprint: string): FindingClass {
  return row(fingerprint)?.[2] ?? "alert";
}
