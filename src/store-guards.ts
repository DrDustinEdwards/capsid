import { readDocument } from "./doc-reads";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";

import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
// INSERT that violates NOT NULL, guarded by NOT EXISTS, so a missing row aborts
// the batch. A pre-read is a different transaction. meta.changes is inflated by
// FTS5 triggers and cannot count what a batch did.
const GUARD_VIOLATION = "document_versions.document_id";
export function requireExists(
  db: D1Database,
  namespace: string,
  path: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO document_versions (document_id, namespace, path)
       SELECT NULL, ?1, ?2
       WHERE NOT EXISTS (SELECT 1 FROM documents WHERE namespace = ?1 AND path = ?2)`,
    )
    .bind(namespace, path);
}

export function isMissingRowAbort(err: unknown): boolean {
  return errorMessage(err).includes(GUARD_VIOLATION);
}

// Body equality rather than a stored sha column. `IS` rather than `=` because a
// NULL body is legitimate and `body = NULL` is never true.
export function requireBodyUnchanged(
  db: D1Database,
  namespace: string,
  path: string,
  expectedBody: string | null,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO document_versions (document_id, namespace, path)
       SELECT NULL, ?1, ?2
       WHERE NOT EXISTS (SELECT 1 FROM documents WHERE namespace = ?1 AND path = ?2 AND body IS ?3)`,
    )
    .bind(namespace, path, expectedBody);
}

function requireMissing(db: D1Database, namespace: string, path: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO document_versions (document_id, namespace, path)
       SELECT NULL, ?1, ?2
       WHERE EXISTS (SELECT 1 FROM documents WHERE namespace = ?1 AND path = ?2)`,
    )
    .bind(namespace, path);
}

// The snapshot of the live row, one spelling. It selects the row the table holds when
// the batch runs, not a body read earlier, so a write landing in between is
// snapshotted rather than lost. It inserts nothing when no row exists.
export function snapshotLive(db: D1Database, namespace: string, path: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO document_versions (document_id, namespace, path, title, body)
       SELECT id, namespace, path, title, body FROM documents WHERE namespace = ?1 AND path = ?2
       RETURNING id`,
    )
    .bind(namespace, path);
}

// Whether a snapshotLive statement inserted a row, from its batch result. Read from
// RETURNING rather than meta.changes, which the FTS5 triggers inflate.
export function snapshotTaken(result: D1Result | undefined): boolean {
  return (result?.results?.length ?? 0) > 0;
}

type WriteGuard = "none" | "body" | "missing";

type CommitRefusals = {
  ifMatchOnMissing: string;
  ifMatchMismatch: (currentSha: string, passed: string) => string;
  createCollision: string;
  deletedInFlight: string;
  bodyChanged: (currentSha: string, elicited: boolean) => string;
  batchFailed: (reason: string) => string;
};

export function guardedCommit(opts: {
  db: D1Database;
  namespace: string;
  path: string;
  prior: { body: string | null } | null;
  if_match: string | undefined;
  refusals: CommitRefusals;
}) {
  const { db, namespace, path, prior, if_match, refusals } = opts;
  return {
    async precheckIfMatch(): Promise<string | null> {
      if (if_match === undefined) return null;
      if (!prior) return refusals.ifMatchOnMissing;
      const currentSha = await sha256Hex(prior.body ?? "");
      const passed = if_match.trim().toLowerCase();
      return currentSha === passed ? null : refusals.ifMatchMismatch(currentSha, passed);
    },
    // Either the refusal, or the batch results of the caller's own statements in the
    // order given (the armed guard's result is dropped), so a caller can report what a
    // statement with RETURNING did.
    async run(
      elicited: boolean,
      statements: D1PreparedStatement[],
    ): Promise<{ refusal: string; raced?: true } | { results: D1Result[] }> {
      let guard: WriteGuard = "none";
      const armed: D1PreparedStatement[] = [];
      if (!prior) {
        guard = "missing";
        armed.push(requireMissing(db, namespace, path));
      } else if (if_match !== undefined || elicited) {
        guard = "body";
        armed.push(requireBodyUnchanged(db, namespace, path, prior.body));
      }
      try {
        const results = await db.batch([...armed, ...statements]);
        return { results: results.slice(armed.length) };
      } catch (err) {
        if (!isMissingRowAbort(err)) {
          return {
            refusal: refusals.batchFailed(errorMessage(err)),
          };
        }
        // `raced` marks a refusal that another write caused, so a caller whose change does not
        // depend on the body (an append) may run again.
        if (guard === "missing") return { refusal: refusals.createCollision, raced: true };
        const current = await readDocument(db, namespace, path);
        if (!current) return { refusal: refusals.deletedInFlight, raced: true };
        return {
          refusal: refusals.bodyChanged(await sha256Hex(current.body ?? ""), elicited),
          raced: true,
        };
      }
    },
  };
}

// The document upsert, one spelling, shared by `capsid_write_doc` and `capsid_lint_namespace` mode
// `report`.
export function documentUpsert(
  db: D1Database,
  namespace: string,
  path: string,
  title: string | null,
  body: string,
  type: string | null,
  tags: string | null,
  status: string | null,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO documents (namespace, path, title, body, type, tags, status)
       VALUES (?1, ?2, ?3, ?4, COALESCE(?5, 'note'), ?6, COALESCE(?7, 'published'))
       ON CONFLICT(namespace, path) DO UPDATE SET
         title = COALESCE(?3, documents.title),
         body = excluded.body,
         type = COALESCE(?5, documents.type),
         tags = COALESCE(?6, documents.tags),
         status = COALESCE(?7, documents.status),
         updated_at = datetime('now')`,
    )
    .bind(namespace, path, title, body, type, tags, status);
}

// Who made a write when no MCP client did: the Worker's own passes ("system:maintenance",
// "capsid:push") are "system".
export function clientOf(actor: string, client: string | undefined): string | null {
  if (client) return client;
  return /^(system|capsid):/.test(actor) ? "system" : null;
}

// The audit row, spelled once. Every write path appends one (snapshot invariant,
// test/write-invariants.test.ts). params is stored as JSON. An audit row whose params come from
// inside the batch (delete's edges, a skill transition guarded by its new status) is written by an
// INSERT ... SELECT of its own, where the write is made.
export function auditStatement(
  db: D1Database,
  actor: string,
  action: string,
  namespace: string | null,
  path: string | null,
  params: unknown,
  client?: string,
  // A condition over ?3 (namespace) and ?4 (path), for a row that must be written only if its
  // change will be: the statement goes before the change in the same batch.
  onlyIf?: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_log (actor, action, namespace, path, params, client) ${onlyIf ? `SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE ${onlyIf}` : "VALUES (?1, ?2, ?3, ?4, ?5, ?6)"}`,
    )
    .bind(actor, action, namespace, path, JSON.stringify(params), clientOf(actor, client));
}

// The audit row of a write that has already committed (a revision-guarded RETURNING write cannot
// share a batch with it). A failure is logged and returned as a warning for the caller to show,
// because the write stands and a thrown error would report it as refused.
export async function auditCommitted(
  db: D1Database,
  actor: string,
  action: string,
  namespace: string | null,
  params: unknown,
): Promise<string | undefined> {
  try {
    await auditStatement(db, actor, action, namespace, null, params).run();
    return undefined;
  } catch (err) {
    const warning = `${action} was saved, but its audit row was not written: ${errorMessage(err)}`;
    logEvent("AUDIT_AFTER_WRITE_FAILED", { message: warning }, { level: "error" });
    return warning;
  }
}
