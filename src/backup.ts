import {
  BackupIncomplete,
  DEFAULT_RETENTION,
  listAllKeys,
  readDumpJson,
  runCheckedBackup,
  type DumpResult,
} from "@dustinedwards/d1-dump";
import { deleteInChunks, pruneD1, pruneDaily } from "./backup-prune";
import type { Env } from "./env";
import { BACKUP_LAST_OK_KEY } from "./health";
import { BRANCH_KEEP_KEY, PRUNE_SWITCH_KEY } from "./maintenance-branches";
import { probeFts } from "./store-probe";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
import type { TaskResult } from "./task-runs";
import { mapLimit } from "./map-limit";

const JSON_PREFIX = "backups/json/";
const MARKDOWN_PREFIX = "backups/markdown/";
const PUT_CONCURRENCY = 20;

// Retention: newest complete run of the last 14 days, 4 ISO weeks, 3 months. `daily` stays 14:
// the 13-day bucket lock (docs/backups.md) refuses deleting younger runs, so fewer only means refusals.
export const DUMP_RETENTION = { daily: DEFAULT_RETENTION.daily, weekly: 4, monthly: 3 };

// Tables page rather than load whole: holding every table in one batch killed the cron once version
// bodies grew. Only append-only AUTOINCREMENT tables qualify: rows at or below the MAX(id) bound cannot change.
// `documents` (bodies, but edited and deleted in place) and the pruned tables (task_runs, deploy_outcomes) do not
// qualify: d1-dump's `paged` fails the dump when a row changes or goes mid-dump, so they stay in the one-instant batch.
const PAGED = {
  document_versions: { idColumn: "id", pageRows: 100 },
  audit_log: { idColumn: "id", pageRows: 1000 },
};
// d1_migrations: a restore builds the schema from migrations/. push_subscriptions: its rows are push
// credentials, and a dump leaves the account. grokbot_replies: one-day Grok Bot messages. routine_fires: which of
// those already started a thread.
const EXCLUDED = ["d1_migrations", "push_subscriptions", "grokbot_replies", "routine_fires"];

// Every real table; test-integration/backup-package.test.ts checks it against the migrated schema. Excluded: documents_fts and
// its shadow tables (rebuilt by triggers) and sqlite_sequence.
export const TABLES = [
  "documents",
  "namespaces",
  "document_versions",
  "audit_log",
  "document_links",
  // Never pruned (except task_runs), so a dump is the only copy outside D1. Revoked agents keep their row so
  // audit entries still resolve.
  "agents",
  "ops_sites",
  // Hand-edited configuration kept nowhere else.
  "ops_packages",
  "watcher_findings",
  "task_runs",
  // Seeded by its migration, so a restore empties it before importing (0036).
  "shared_packages",
  "deploy_outcomes",
  // Pruned below: a jti matters only inside the signature window.
  "improve_jti",
  "page_404_daily",
  "ops_uptime_daily",
  "portal_session_ends",
] as const;

export interface BackupResult {
  json_prefix: string;
  json_keys: string[];
  documents: number;
  markdown_written: number;
  markdown_pruned: number;
  json_backups_kept: number;
  json_backups_pruned: number;
  json_backups_locked: number;
  versions_pruned: number;
  audit_pruned: number;
  deploys_pruned: number;
  // Null on a healthy run; otherwise why NOTHING was deleted. Read it before trusting a zero *_pruned.
  prune_refused: string | null;
  preflight: { documents: number; fts: string };
}

// R2 sometimes refuses a put (10001) and one refusal threw the whole run away; every put writes a
// string under a fixed key, so retrying is safe.
const PUT_ATTEMPTS = 3;
const PUT_RETRY_MS = 1000;

function retryingPuts(bucket: R2Bucket, waitMs: number): R2Bucket {
  const put = async (...args: Parameters<R2Bucket["put"]>) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await bucket.put(...args);
      } catch (err) {
        if (attempt >= PUT_ATTEMPTS) throw err;
        logEvent("BACKUP_PUT_RETRY", {
          message: `BACKUP_PUT_RETRY ${args[0]} attempt ${attempt}: ${errorMessage(err)}`,
        });
        await new Promise((resolve) => setTimeout(resolve, waitMs * attempt));
      }
    }
  };
  return new Proxy(bucket, {
    get(target, prop) {
      if (prop === "put") return put;
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// One run at a time: src/site-jobs.ts runs it under the backup job's CronLock lease.
export async function runBackup(env: Env, putRetryMs = PUT_RETRY_MS): Promise<BackupResult> {
  return exportAndPrune(
    { ...env, MEDIA: retryingPuts(env.MEDIA, putRetryMs) },
    new Date().toISOString(),
  );
}

// Allowlist, never a prefix sweep: APP_KV also holds the GitHub token cache and a dump leaves the
// account. Every key below is a control value. The branch switch and keep list are here because an
// unset switch means prune: a restore without them would start deleting branches the seat had kept.
function kvPinKeys(): string[] {
  return [BACKUP_LAST_OK_KEY, PRUNE_SWITCH_KEY, BRANCH_KEEP_KEY];
}

// null means unset; an unreadable key is { unreadable } because restoring null would clear a real value.
type KvPin = string | null | { unreadable: string };

async function readKvPins(env: Env): Promise<Record<string, KvPin>> {
  const pins: Record<string, KvPin> = {};
  for (const key of kvPinKeys()) {
    try {
      pins[key] = await env.APP_KV.get(key);
    } catch (err) {
      // The D1 dump must not be lost to a KV hiccup.
      pins[key] = { unreadable: errorMessage(err) };
    }
  }
  return pins;
}

type DocRow = { namespace: string; path: string; body: string | null };

// Read back because the package drops each table once written; an unreadable documents object fails the run.
async function dumpedDocs(env: Env, dump: DumpResult): Promise<DocRow[]> {
  const docsKey = dump.tables.find((t) => t.name === "documents")?.key;
  if (!docsKey)
    throw new Error(
      `BACKUP_DOCUMENTS_UNREADABLE the dump at ${dump.prefix} has no readable documents object`,
    );
  const read = await readDumpJson<{ rows: DocRow[] }>(
    env.MEDIA,
    docsKey,
    () => `BACKUP_DOCUMENTS_UNREADABLE the dump at ${dump.prefix} has no readable documents object`,
  );
  return read.rows;
}

// A difference means the live schema is not the one the restore procedure knows, so the run is refused.
function tablesMismatch(dump: DumpResult): string | null {
  const dumped = new Set(dump.tables.map((t) => t.name));
  const listed = new Set<string>(TABLES);
  const missing = TABLES.filter((t) => !dumped.has(t));
  const extra = [...dumped].filter((t) => !listed.has(t));
  return missing.length || extra.length
    ? `tables-mismatch: missing ${missing.join(",") || "none"}; unlisted ${extra.join(",") || "none"}`
    : null;
}

// Run before anything destructive. A SELECT that succeeds with nothing (empty table, or a binding on a
// different database) would mark every markdown object stale and delete the mirror in one call.
async function preflight(
  env: Env,
  docs: DocRow[],
): Promise<{ fts: string; pruneRefused: string | null }> {
  const fts = await probeFts(env.DB);
  const pruneRefused =
    docs.length === 0 ? "documents-empty" : fts === "ok" ? null : `fts-probe-failed: ${fts}`;
  return { fts, pruneRefused };
}

async function mirrorMarkdown(env: Env, docs: DocRow[]): Promise<number> {
  const currentKeys = new Set<string>();
  await mapLimit(docs, PUT_CONCURRENCY, (doc) => {
    const key = `${MARKDOWN_PREFIX}${doc.namespace}/${doc.path}`;
    currentKeys.add(key);
    return env.MEDIA.put(key, doc.body ?? "", {
      httpMetadata: { contentType: "text/markdown" },
    });
  });

  const existingMarkdown = await listAllKeys(env.MEDIA, MARKDOWN_PREFIX);
  const staleMarkdown = existingMarkdown.filter((key) => !currentKeys.has(key));
  if (staleMarkdown.length > 0) await deleteInChunks(env.MEDIA, staleMarkdown);
  return staleMarkdown.length;
}

// Any failed check refuses everything destructive as a unit: a run that cannot trust its read of
// documents cannot trust content derived from it. The JSON dumps stay as evidence.
async function exportAndPrune(env: Env, now: string): Promise<BackupResult> {
  let docs: DocRow[] = [];
  let fts = "not-run";
  // Capsid's reason, named so a log search finds it; the package's only when Capsid's found none.
  let ownReason: string | null = null;

  let dump: DumpResult;
  let pruned = { kept: 0, pruned: 0, locked: 0 };
  let pruneRefused: string | null = null;
  try {
    const result = await runCheckedBackup(env.DB, env.MEDIA, {
      prefix: JSON_PREFIX,
      now: new Date(now),
      retention: { policy: DUMP_RETENTION },
      compress: true,
      paged: PAGED,
      exclude: [...EXCLUDED],
      sidecars: { kv: { keys: await readKvPins(env) } },
      required: ["documents"],
      check: async (d) => {
        docs = await dumpedDocs(env, d);
        const checked = await preflight(env, docs);
        fts = checked.fts;
        ownReason = tablesMismatch(d) ?? checked.pruneRefused;
        return ownReason === null ? [] : [ownReason];
      },
    });
    dump = result.dump;
    pruned = result.pruned;
  } catch (err) {
    if (!(err instanceof BackupIncomplete)) throw err;
    dump = err.dump;
    pruneRefused = ownReason ?? err.problems.join("; ");
  }
  const jsonPrefix = dump.prefix;
  const jsonKeys = dump.keys;

  if (pruneRefused !== null) {
    logEvent(
      "BACKUP_PREFLIGHT_REFUSED",
      {
        message:
          `BACKUP_PREFLIGHT_REFUSED reason=${pruneRefused} documents=${docs.length} fts=${fts} ` +
          `dumps_written=${jsonKeys.length} prefix=${jsonPrefix}; nothing was written to or deleted from the mirror`,
      },
      { level: "error" },
    );
    return {
      json_prefix: jsonPrefix,
      json_keys: jsonKeys,
      documents: docs.length,
      markdown_written: 0,
      markdown_pruned: 0,
      json_backups_kept: 0,
      json_backups_pruned: 0,
      json_backups_locked: 0,
      versions_pruned: 0,
      audit_pruned: 0,
      deploys_pruned: 0,
      prune_refused: pruneRefused,
      preflight: { documents: docs.length, fts },
    };
  }

  const markdownPruned = await mirrorMarkdown(env, docs);
  const history = await pruneD1(env);
  await pruneDaily(env, new Date(now));

  await env.APP_KV.put(BACKUP_LAST_OK_KEY, now);

  return {
    json_prefix: jsonPrefix,
    json_keys: jsonKeys,
    documents: docs.length,
    markdown_written: docs.length,
    markdown_pruned: markdownPruned,
    json_backups_kept: pruned.kept,
    json_backups_pruned: pruned.pruned,
    json_backups_locked: pruned.locked,
    versions_pruned: history.versions,
    audit_pruned: history.audit,
    deploys_pruned: history.deploys,
    prune_refused: null,
    preflight: { documents: docs.length, fts },
  };
}

export function backupTaskResult(result: BackupResult): TaskResult {
  if (result.prune_refused !== null) {
    logEvent(
      "BACKUP_CRON_REFUSED_PRUNE",
      { message: `BACKUP_CRON_REFUSED_PRUNE ${result.prune_refused}` },
      { level: "error" },
    );
    return {
      outcome: "refused",
      reason: `wrote ${result.json_keys.length} dump objects, and the prune refused: ${result.prune_refused}`,
    };
  }
  return {
    outcome: "ok",
    reason: `wrote ${result.json_keys.length} dump objects (${result.documents} documents); pruned ${result.json_backups_pruned} dumps (${result.json_backups_locked} locked), ${result.versions_pruned} versions, ${result.audit_pruned} audit rows, ${result.deploys_pruned} deploy outcomes`,
  };
}
