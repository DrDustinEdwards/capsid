import { dayKey } from "@dustinedwards/site-runtime/time";
import type { Env } from "./env";
import { computeTruthReport } from "./lint-report";
import { handoffsToArchive } from "./handoffs";
import { documentUpsert, auditStatement, requireBodyUnchanged, snapshotLive } from "./store-guards";
import { pathMutation } from "./tools/docs";
import { integrityOf, renderTruthReport, reportPath, REPORTS_PREFIX } from "./truth-report";
import { errorMessage } from "@dustinedwards/site-runtime/log";

// THE WEEKLY TRUTH REPORT. Every Monday after this hour (UTC), each namespace's lint report is built
// the way `capsid_lint_namespace` mode `report` builds it, after the namespace's finished handoffs move
// under archive/ as mode `finalize` moves them. A report is stored only when the integrity
// number moved since the previous stored one, so a quiet week adds no documents. A fall of DROP_POINTS or
// more makes the run refused, which the board and the phone alerts already carry.

export const LINT_WEEKLY_LAST_KEY = "lint:weekly:last";
const AFTER_UTC_HOUR = 7;
const MONDAY = 1;
const DROP_POINTS = 2;
const ACTOR = "system:lint";

export type LintWeeklyResult =
  | { ran: false; note: string }
  | { ran: true; note: string; failed: boolean };

export async function lintWeeklyTick(env: Env, now: Date): Promise<LintWeeklyResult> {
  if (now.getUTCDay() !== MONDAY) return { ran: false, note: "not a Monday" };
  if (now.getUTCHours() < AFTER_UTC_HOUR)
    return { ran: false, note: `before ${AFTER_UTC_HOUR}:00 UTC` };
  const today = dayKey(now, "UTC");
  const last = await env.APP_KV.get(LINT_WEEKLY_LAST_KEY);
  if (last === today) return { ran: false, note: `already ran ${last}` };

  const db = env.DB;
  const { results: spaces } = await db
    .prepare("SELECT namespace FROM namespaces ORDER BY namespace")
    .all<{ namespace: string }>();
  const path = reportPath(now);
  const drops: string[] = [];
  const errors: string[] = [];
  let stored = 0;
  let archived = 0;
  for (const { namespace } of spaces ?? []) {
    try {
      const done = await handoffsToArchive(db, namespace, now);
      if (done.length) {
        await db.batch([
          ...done.flatMap(({ path: from, body }) => [
            requireBodyUnchanged(db, namespace, from, body),
            ...pathMutation(db, namespace, from, `archive/${from}`),
          ]),
          auditStatement(db, ACTOR, "lint", namespace, null, {
            consolidated: done.length,
            consumed: done.map((h) => h.path),
          }),
        ]);
        archived += done.length;
      }
      // Today's own report counts: a retry after another namespace threw must not store this one again.
      const { results: priors } = await db
        .prepare(
          `SELECT path, body FROM documents WHERE namespace = ?1 AND path LIKE ?2 AND path <= ?3
           ORDER BY path DESC LIMIT 2`,
        )
        .bind(namespace, `${REPORTS_PREFIX}lint-%`, path)
        .all<{ path: string; body: string }>();
      const latest = integrityOf(priors[0]?.body);
      const before = integrityOf(priors.find((p) => p.path !== path)?.body);
      // The stored report is read by whoever may read this namespace, so it counts only edges with both
      // ends here: a link to another namespace's path would show that path to readers who cannot read it.
      const report = await computeTruthReport(env, namespace, now, {
        edges: (rows) =>
          rows.filter((e) => String(e.from_ns) === namespace && String(e.to_ns) === namespace),
      });
      const integrity = report.integrity;
      if (before !== null && integrity !== null && integrity <= before - DROP_POINTS)
        drops.push(`${namespace} ${before} to ${integrity}`);
      if (priors.length > 0 && integrity === latest) continue;
      const exists = await db
        .prepare("SELECT 1 AS found FROM documents WHERE namespace = ?1 AND path = ?2")
        .bind(namespace, path)
        .first();
      const statements = [];
      if (exists) statements.push(snapshotLive(db, namespace, path));
      statements.push(
        documentUpsert(
          db,
          namespace,
          path,
          `Truth report - ${namespace} - ${dayKey(now, "UTC")}`,
          renderTruthReport(report),
          "reference",
          null,
          "published",
        ),
        auditStatement(db, ACTOR, "lint_report", namespace, path, {
          integrity: report.integrity,
          findings: report.findings.length,
        }),
      );
      await db.batch(statements);
      stored += 1;
    } catch (err) {
      errors.push(`${namespace}: ${errorMessage(err).slice(0, 80)}`);
    }
  }
  // A namespace that could not be read keeps the run open for today's retry on the next tick; a
  // finished run is the only one that sets the day.
  if (errors.length === 0) await env.APP_KV.put(LINT_WEEKLY_LAST_KEY, today);
  const parts = [`${spaces?.length ?? 0} namespace(s) read, ${stored} report(s) stored`];
  if (archived) parts.push(`${archived} finished handoff(s) archived`);
  if (drops.length) parts.push(`integrity fell: ${drops.join(", ")}`);
  if (errors.length) parts.push(`unread: ${errors.join("; ")}`);
  return { ran: true, note: parts.join("; "), failed: drops.length > 0 || errors.length > 0 };
}
