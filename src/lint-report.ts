import type { Env } from "./env";
import { scanCountClaims } from "./counts";
import { resolveRepo } from "./github/client";
import { repoBlobPaths } from "./github/contents";
import {
  buildTruthReport,
  isUnscanned,
  type ReportDoc,
  type ReportEdge,
  type TruthReport,
} from "./truth-report";

/**
 * How a caller's reach narrows the report. The tool passes its scope checks; the weekly run is the
 * system and passes nothing, so it sees every edge and reads the repo tree.
 */
export interface ReportReach {
  /** Drop the edges whose other end the caller may not read. */
  edges?: <T extends { from_ns: unknown; to_ns: unknown }>(rows: T[]) => T[];
  /** Whether the caller may read this namespace's repo tree; false leaves the paths undefined. */
  repo?: (full: string) => boolean;
}

/**
 * One namespace's truth report, built from its documents, edges, count claims and repo tree.
 * Shared by the lint tool's mode `report` and the weekly run, so the two cannot disagree.
 */
export async function computeTruthReport(
  env: Env,
  namespace: string,
  now: Date,
  reach: ReportReach = {},
): Promise<TruthReport> {
  const db = env.DB;
  const keep = reach.edges ?? (<T>(rows: T[]) => rows);
  const docs = await db
    .prepare(
      `SELECT path, type, status, title, body, updated_at FROM documents
       WHERE namespace = ?1 ORDER BY path`,
    )
    .bind(namespace)
    .all<ReportDoc>();
  const edges = await db
    .prepare(
      `SELECT from_ns, from_path, type, to_ns, to_path FROM document_links
       WHERE from_ns = ?1 OR to_ns = ?1`,
    )
    .bind(namespace)
    .all<ReportEdge>();
  const dangling = await db
    .prepare(
      `SELECT l.from_ns, l.from_path, l.type, l.to_ns, l.to_path,
              CASE WHEN f.id IS NULL THEN 1 ELSE 0 END AS source_missing,
              CASE WHEN t.id IS NULL THEN 1 ELSE 0 END AS target_missing
       FROM document_links l
       LEFT JOIN documents f ON f.namespace = l.from_ns AND f.path = l.from_path
       LEFT JOIN documents t ON t.namespace = l.to_ns AND t.path = l.to_path
       WHERE (f.id IS NULL OR t.id IS NULL)
         AND (l.from_ns = ?1 OR l.to_ns = ?1)`,
    )
    .bind(namespace)
    .all<ReportEdge>();
  // `isUnscanned` is the one statement of which prefixes are standing, so the scanner and
  // report cannot disagree.
  const claims = scanCountClaims(
    docs.results
      .filter((d) => !isUnscanned(d.path))
      .map((d) => ({ path: d.path, type: d.type, body: d.body })),
    namespace,
  );
  // Undefined, not an empty set, when the tree is unreadable or out of scope: an empty set
  // would report every canon path as drift.
  let repoPaths: Set<string> | undefined;
  try {
    const { full } = await resolveRepo(env, namespace);
    if (reach.repo === undefined || reach.repo(full)) {
      repoPaths = (await repoBlobPaths(env, namespace, full)) ?? undefined;
    }
  } catch {
    repoPaths = undefined;
  }
  return buildTruthReport({
    namespace,
    now,
    docs: docs.results,
    // Both lists drop an edge whose other end is out of reach, so broken_links counts subjects
    // and findings over the same edges.
    edges: keep(edges.results),
    danglingEdges: keep(dangling.results),
    countClaims: claims.map((c) => ({
      path: c.path,
      noun: c.noun,
      states: c.states,
      authoritative: c.authoritative,
      quote: c.quote,
    })),
    repoPaths,
  });
}
