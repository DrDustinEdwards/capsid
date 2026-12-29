import { isCanonPath } from "./canon";
import type { Env } from "./env";
import { isPolicyPath } from "./policy-docs";
import { auditStatement, snapshotLive } from "./store-guards";

// The daily supersede pass (capsid/research/design-hybrid-search.md 3.3). A document that a live
// document `supersedes` or `replaces` (src/links.ts) is marked superseded, so search hides it by
// default and the current answer is not shown beside the old one.

export const SUPERSEDE_ACTOR = "system:supersede-pass";
// Documents changed per pass, so a bad edge set changes a bounded number.
export const SUPERSEDE_MAX = 50;
// Rows read per pass. Canon and policy targets are read and skipped, and are never marked, so they
// would hold the window forever if it were only SUPERSEDE_MAX + 1 wide.
const SUPERSEDE_READ = SUPERSEDE_MAX * 4;

// A document in one of these states does not supersede anything.
const NON_LIVE_SOURCE = ["draft", "superseded", "closed"];

interface Target {
  namespace: string;
  path: string;
  status: string | null;
  from_ns: string;
  from_path: string;
  type: string;
}

export interface SupersedeReport {
  marked: Array<{ document: string; by: string }>;
  // Canon and policy targets an edge names, left as they are.
  skipped_canon: string[];
  more: boolean;
}

const STILL_LIVE = "COALESCE(status, 'published') NOT IN ('superseded', 'closed')";

export async function supersedePass(env: Env): Promise<SupersedeReport> {
  const { results } = await env.DB.prepare(
    `SELECT d.namespace, d.path, d.status, l.from_ns, l.from_path, l.type
     FROM document_links l
     JOIN documents s ON s.namespace = l.from_ns AND s.path = l.from_path
     JOIN documents d ON d.namespace = l.to_ns AND d.path = l.to_path
     WHERE l.type IN ('supersedes', 'replaces')
       AND NOT (l.from_ns = l.to_ns AND l.from_path = l.to_path)
       AND COALESCE(s.status, 'published') NOT IN (SELECT value FROM json_each(?1))
       AND COALESCE(d.status, 'published') NOT IN ('superseded', 'closed')
     ORDER BY d.namespace, d.path
     LIMIT ?2`,
  )
    .bind(JSON.stringify(NON_LIVE_SOURCE), SUPERSEDE_READ)
    .all<Target>();
  const skipped = new Set<string>();
  const targets = results.filter((t) => {
    if (!isCanonPath(t.namespace, t.path) && !isPolicyPath(t.namespace, t.path)) return true;
    skipped.add(`${t.namespace}/${t.path}`);
    return false;
  });
  const marked: SupersedeReport["marked"] = [];
  const seen = new Set<string>();
  for (const t of targets.slice(0, SUPERSEDE_MAX)) {
    const document = `${t.namespace}/${t.path}`;
    if (seen.has(document)) continue;
    seen.add(document);
    const by = `${t.from_ns}/${t.from_path}`;
    // Only a document still live is marked: one closed or superseded since the read gets no row.
    const [, , changed] = await env.DB.batch([
      auditStatement(
        env.DB,
        SUPERSEDE_ACTOR,
        "write",
        t.namespace,
        t.path,
        { status: "superseded", prior_status: t.status, superseded_by: by, link: t.type },
        undefined,
        `EXISTS (SELECT 1 FROM documents WHERE namespace = ?3 AND path = ?4 AND ${STILL_LIVE})`,
      ),
      snapshotLive(env.DB, t.namespace, t.path),
      env.DB.prepare(
        `UPDATE documents SET status = 'superseded', updated_at = datetime('now')
         WHERE namespace = ?1 AND path = ?2 AND ${STILL_LIVE} RETURNING id`,
      ).bind(t.namespace, t.path),
    ]);
    if ((changed?.results?.length ?? 0) > 0) marked.push({ document, by });
  }
  return {
    marked,
    skipped_canon: [...skipped],
    more: targets.length > SUPERSEDE_MAX || results.length === SUPERSEDE_READ,
  };
}
