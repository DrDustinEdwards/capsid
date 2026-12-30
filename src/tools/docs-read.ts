import { action } from "./tool";
import { z } from "zod";
import {
  bounded,
  BRIEF_BUDGET,
  HISTORY_ROWS,
  MAX_GLOB,
  MAX_QUERY,
  MAX_ROWS,
  nsName,
  SEARCH_ROWS,
  docPath,
} from "../limits";
import { ok, fail, type ToolCtx } from "./docs";
import { isConventionsDoc, recordConventionsRead } from "../conventions-read";
import {
  describePortfolioDocs,
  isPortfolioRecord,
  isPortfolioPath,
  PORTFOLIO_DOCS,
  portfolioDocuments,
} from "../portfolio-docs";
import { portfolioOnly } from "../scope";
import { documentEdges, readDocument, searchDocuments } from "../doc-reads";
import { hybridSearch } from "../doc-index";
import { DOC_STATUS_LIST, DOC_TYPE_LIST } from "../doc-meta";
import { checklistOf, isFinished } from "../handoffs";
import { readThreadRows } from "../board";
import { pullRequestsHere } from "../board-slice";
import { externalFence } from "../provenance";

import { errorMessage } from "@dustinedwards/site-runtime/log";

type StartDoc = {
  namespace: string;
  path: string;
  title: string | null;
  type: string | null;
  body: string | null;
  updated_at: string;
};

function boundedRows<T>(rows: T[], limit: number, advice: string) {
  const truncated = rows.length > limit;
  const kept = truncated ? rows.slice(0, limit) : rows;
  return {
    count: kept.length,
    limit,
    truncated,
    ...(truncated ? { note: `Returned the first ${limit} rows; there are more. ${advice}` } : {}),
    documents: kept,
  };
}

export function listDocs(ctx: ToolCtx) {
  const { db, agent } = ctx;

  return action(
    {
      namespace: nsName.optional(),
      type: z.enum(DOC_TYPE_LIST).optional(),
      status: z.enum(DOC_STATUS_LIST).optional(),
    },
    async ({ namespace, type, status }) => {
      // A caller outside capsid sees only the portfolio documents (src/portfolio-docs.ts); the set is small, so read whole and filtered here.
      if (portfolioOnly(agent, namespace)) {
        const rows = (await portfolioDocuments(db)).filter(
          (r) => (type == null || r.type === type) && (status == null || r.status === status),
        );
        return ok(boundedRows(rows, MAX_ROWS, "Narrow with type or status."));
      }
      const { results } = await db
        .prepare(
          `SELECT id, namespace, path, title, type, status, tags, created_at, updated_at
           FROM documents
           WHERE (?1 IS NULL OR namespace = ?1) AND (?2 IS NULL OR type = ?2) AND (?3 IS NULL OR status = ?3)
           ORDER BY namespace, path
           LIMIT ?4`,
        )
        .bind(namespace ?? null, type ?? null, status ?? null, MAX_ROWS + 1)
        .all();
      return ok(
        boundedRows(
          results,
          MAX_ROWS,
          namespace
            ? "Narrow with type or status, or use capsid_find_docs action glob with a path glob."
            : "Narrow with namespace (the usual case), type or status, or use capsid_find_docs action glob with a path glob.",
        ),
      );
    },
  );
}

export function readDoc(ctx: ToolCtx) {
  const { db, actor, lastWrite } = ctx;

  return action({ namespace: nsName, path: docPath }, async ({ namespace, path }) => {
    const row = await readDocument(db, namespace, path);
    if (!row) return fail(`not found: ${namespace}/${path}`);
    const last = await lastWrite(namespace, path);
    if (isConventionsDoc(namespace, path))
      await recordConventionsRead(db, actor, "read", namespace);
    return ok({ ...row, last_actor: last.actor, last_client: last.client });
  });
}

export function startSession(ctx: ToolCtx) {
  const { db, actor, env } = ctx;

  // One-call session start so a session cannot skip part of the read ritual; size-bounded, and says when trimmed.
  return action(
    {
      namespace: nsName,
      thread: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .optional()
        .describe(
          "Optional name of the thread or session calling, such as its title. Every project thread acts as one login, so this is the only way the audit row can tell threads apart. A name, never a secret.",
        ),
    },
    async ({ namespace, thread }, at) => {
      const doc = (ns: string, path: string) =>
        db
          .prepare(
            "SELECT namespace, path, title, type, body, updated_at FROM documents WHERE namespace = ?1 AND path = ?2",
          )
          .bind(ns, path)
          .first<StartDoc>();
      const [conventions, core, portfolio] = await Promise.all([
        doc("capsid", "conventions.md"),
        doc(namespace, "core.md"),
        portfolioDocuments(db),
      ]);
      // Status records editorial state, not task completion, so only 'closed' and archive/ are excluded. The four remaining reads run together.
      const [openTasksResult, handoffsResult, coreOutResult, coreInResult] = await Promise.all([
        db
          .prepare(
            // status is NOT NULL, so this filter cannot swallow a row via NULL.
            "SELECT namespace, path, title, type, body, updated_at FROM documents WHERE namespace = ?1 AND type = 'task' AND status != 'closed' AND path NOT LIKE 'archive/%' ORDER BY updated_at DESC",
          )
          .bind(namespace)
          .all<StartDoc>(),
        db
          .prepare(
            // Every open handoff: a thread picks up any area's.
            "SELECT namespace, path, title, type, body, updated_at FROM documents WHERE namespace = ?1 AND path LIKE 'handoff/%' AND status != 'closed' AND updated_at >= datetime('now', '-14 days') ORDER BY updated_at DESC",
          )
          .bind(namespace)
          .all<StartDoc>(),
        db
          .prepare(
            "SELECT type, to_ns, to_path FROM document_links WHERE from_ns = ?1 AND from_path = 'core.md' ORDER BY type, to_ns, to_path",
          )
          .bind(namespace)
          .all(),
        db
          .prepare(
            "SELECT type, from_ns, from_path FROM document_links WHERE to_ns = ?1 AND to_path = 'core.md' ORDER BY type, from_ns, from_path",
          )
          .bind(namespace)
          .all(),
      ]);
      // Other threads that started here in the last day, so a thread sees a sibling mid-change.
      const workingHere = (await readThreadRows(db, 1, 60))
        .filter((t) => t.namespace === namespace && t.thread !== thread)
        .map((t) => ({
          thread: externalFence("thread-name", namespace, t.thread, 120),
          first_seen: t.first_seen,
          last_seen: t.last_seen,
        }));
      if (conventions) await recordConventionsRead(db, actor, "brief", namespace, thread);
      const openTasks = openTasksResult.results;
      const handoffs = handoffsResult.results.filter((h) => !isFinished(h.body));
      const coreOut = coreOutResult.results;
      // An incoming edge names a document in another namespace, kept only when the caller may read it (as docLinks).
      const coreIn = coreInResult.results.filter(
        (e) =>
          ctx.scope({
            ...at,
            grant: "read",
            namespace: String(e.from_ns),
            path: String(e.from_path),
          }) === null,
      );

      // Provenance on every packet document: a poisoned task or core.md is instructions at turn 0, and last_actor shows whose writing it is. One query,
      // pairs as one JSON parameter because D1 caps a statement at 100 bound parameters.
      type Keyed = { namespace: string; path: string };
      type Actored<T> = T & { last_actor: string | null; last_client: string | null };
      const present = [conventions, core, ...openTasks, ...handoffs].filter(
        (r): r is NonNullable<typeof r> => r !== null,
      );
      const actors = new Map<string, { actor: string | null; client: string | null }>();
      if (present.length) {
        const { results } = await db
          .prepare(
            `SELECT json_extract(w.value, '$[0]') AS ns, json_extract(w.value, '$[1]') AS path,
               (SELECT actor FROM audit_log
                WHERE namespace = json_extract(w.value, '$[0]') AND path = json_extract(w.value, '$[1]')
                ORDER BY id DESC LIMIT 1) AS actor,
               (SELECT client FROM audit_log
                WHERE namespace = json_extract(w.value, '$[0]') AND path = json_extract(w.value, '$[1]')
                ORDER BY id DESC LIMIT 1) AS client
             FROM json_each(?1) AS w`,
          )
          .bind(JSON.stringify(present.map((r) => [r.namespace, r.path])))
          .all<{ ns: string; path: string; actor: string | null; client: string | null }>();
        for (const row of results)
          actors.set(JSON.stringify([row.ns, row.path]), {
            actor: row.actor ?? null,
            client: row.client ?? null,
          });
      }
      const withActor = <T extends Keyed>(row: T | null): Actored<T> | null =>
        row
          ? {
              ...row,
              last_actor: actors.get(JSON.stringify([row.namespace, row.path]))?.actor ?? null,
              last_client: actors.get(JSON.stringify([row.namespace, row.path]))?.client ?? null,
            }
          : null;
      const withActors = <T extends Keyed>(rows: T[]): Actored<T>[] =>
        rows.map((r) => withActor(r) as Actored<T>);
      const conventionsA = withActor(conventions);
      const coreA = withActor(core);
      const openTasksA = withActors(openTasks);
      const handoffsA = withActors(handoffs);

      // Open tasks come back as stubs (the packet is re-read every turn; read one with capsid_read_doc). Handoffs stay whole, newest first, while the packet fits; the rest become stubs. floor_exceeds_budget reports when the never-trimmed docs alone exceed it.
      type Row = {
        namespace: string;
        path: string;
        title: string | null;
        body: string | null;
        updated_at: string;
        last_actor?: string | null;
        last_client?: string | null;
      };
      const toStub = (rows: Row[]) =>
        rows.map((r) => ({
          namespace: r.namespace,
          path: r.path,
          title: r.title,
          updated_at: r.updated_at,
          last_actor: r.last_actor ?? null,
          last_client: r.last_client ?? null,
          body: `(not in the packet: read it with capsid_read_doc, ${r.namespace}/${r.path})`,
        }));
      const sizes = {
        conventions: conventionsA?.body?.length ?? 0,
        core: coreA?.body?.length ?? 0,
      };
      const floorChars = sizes.conventions + sizes.core;
      const floorOver = floorChars > BRIEF_BUDGET;
      const trimmed: string[] = [];
      const tasksOut: unknown[] = toStub(openTasksA as Row[]);
      // A floor over budget trims nothing (no trim could help); otherwise each handoff that would push
      // the packet past the budget is a stub, and a smaller one after it may still fit whole.
      let total = floorChars;
      let cut = 0;
      const handoffsOut = (handoffsA as Row[]).map((r) => {
        const size = r.body?.length ?? 0;
        const checklist = checklistOf(r.body);
        if (floorOver || total + size <= BRIEF_BUDGET) {
          total += size;
          return { ...r, checklist };
        }
        cut += 1;
        return { ...toStub([r])[0], checklist };
      });
      if (cut > 0) trimmed.push(`${cut} handoff bodies`);

      return ok({
        namespace,
        conventions: conventionsA,
        core: coreA,
        open_tasks: tasksOut,
        open_handoffs: handoffsOut,
        core_links: { outgoing: coreOut, incoming: coreIn },
        working_here: workingHere,
        pull_requests_here: await pullRequestsHere(
          env,
          namespace,
          (repo) => ctx.scope({ ...at, grant: "read", namespace, repo }) === null,
        ),
        // Portfolio rules, by path, for every namespace; a session reads these first. Rulings are dated records, not rules, so not read first.
        portfolio_documents: {
          namespace: PORTFOLIO_DOCS.namespace,
          read_first: portfolio.filter((r) => !isPortfolioRecord(r.path)).map((r) => r.path),
          allowlist: describePortfolioDocs(),
          note: `Read each with capsid_read_doc(namespace: "${PORTFOLIO_DOCS.namespace}", path). Any namespace driver may read these, and nothing else in ${PORTFOLIO_DOCS.namespace}. Rulings are records of what Dustin decided, not rules: search them when a question needs one.`,
        },
        approx_chars: total,
        ...(coreA ? {} : { warning: `no core.md for namespace ${namespace}` }),
        ...(trimmed.length ? { trimmed } : {}),
        ...(floorOver
          ? { floor_exceeds_budget: { ...sizes, floor: floorChars, budget: BRIEF_BUDGET } }
          : {}),
      });
    },
  );
}

export function docVersions(ctx: ToolCtx) {
  const { db } = ctx;

  return action(
    {
      namespace: nsName,
      path: docPath,
      version_id: z.number().int().positive().optional(),
    },
    async ({ namespace, path, version_id }) => {
      if (version_id !== undefined) {
        const row = await db
          .prepare(
            "SELECT id, document_id, namespace, path, title, body, snapshot_at FROM document_versions WHERE id = ?1 AND namespace = ?2 AND path = ?3",
          )
          .bind(version_id, namespace, path)
          .first<{ id: number; body: string | null }>();
        // namespace and path are part of the lookup: an id alone would let a caller walk every snapshot by incrementing.
        if (!row) return fail(`no version ${version_id} for ${namespace}/${path}`);
        return ok({ ...row, bytes: new TextEncoder().encode(row.body ?? "").length });
      }
      const { results } = await db
        .prepare(
          // Bounded: retention is 90 days, so HISTORY_ROWS covers a snapshot a day.
          `SELECT id, snapshot_at, title, LENGTH(CAST(body AS BLOB)) AS bytes
           FROM document_versions
           WHERE namespace = ?1 AND path = ?2
           ORDER BY snapshot_at DESC, id DESC
           LIMIT ?3`,
        )
        .bind(namespace, path, HISTORY_ROWS)
        .all();
      const live = await db
        .prepare(
          "SELECT title, updated_at, LENGTH(CAST(body AS BLOB)) AS bytes FROM documents WHERE namespace = ?1 AND path = ?2",
        )
        .bind(namespace, path)
        .first();
      return ok({
        namespace,
        path,
        live: live ?? null,
        versions: results,
        ...(live
          ? {}
          : {
              note: "no live document at this path: these are the snapshots of a deleted or moved document",
            }),
      });
    },
  );
}

export function docLinks(ctx: ToolCtx) {
  const { db } = ctx;

  return action({ namespace: nsName, path: docPath }, async ({ namespace, path }, at) => {
    const { outgoing, incoming } = await documentEdges(db, namespace, path);
    // An incoming edge names a document in another namespace, kept only when checkScope lets the caller read it.
    const readable = incoming.filter(
      (e) =>
        ctx.scope({
          ...at,
          grant: "read",
          namespace: e.from_ns,
          path: e.from_path,
        }) === null,
    );
    return ok({ namespace, path, outgoing, incoming: readable });
  });
}

export function globDocs(ctx: ToolCtx) {
  const { db, agent } = ctx;

  return action(
    { namespace: nsName.optional(), glob: bounded(MAX_GLOB) },
    async ({ namespace, glob }) => {
      // Narrowed to the portfolio paths in the query, so the row limit is not spent on rows that
      // are dropped afterwards; every row is rechecked below.
      const restricted = portfolioOnly(agent, namespace);
      const allowed = restricted
        ? JSON.stringify((await portfolioDocuments(db)).map((r) => r.path))
        : null;
      const { results } = await db
        .prepare(
          `SELECT namespace, path, title, type, status, updated_at
           FROM documents
           WHERE path GLOB ?1 AND (?2 IS NULL OR namespace = ?2)
             AND (?4 IS NULL OR path IN (SELECT value FROM json_each(?4)))
           ORDER BY namespace, path
           LIMIT ?3`,
        )
        .bind(glob, namespace ?? null, MAX_ROWS + 1, allowed)
        .all<{ path: string }>();
      const kept = restricted ? results.filter((r) => isPortfolioPath(r.path)) : results;
      return ok(boundedRows(kept, MAX_ROWS, "Tighten the glob, or add a namespace filter."));
    },
  );
}

export function searchDocs(ctx: ToolCtx) {
  const { db, agent } = ctx;

  return action(
    {
      query: bounded(MAX_QUERY),
      namespace: nsName.optional(),
      type: z.enum(DOC_TYPE_LIST).optional(),
      mode: z.enum(["keyword", "hybrid"]).optional(),
      include_retired: z.boolean().optional(),
    },
    async ({ query, namespace, type, mode, include_retired }) => {
      // Outside capsid, narrowed to the portfolio paths so the page is not spent on rows dropped later; every row is rechecked below.
      const restricted = portfolioOnly(agent, namespace);
      const allowed = restricted
        ? JSON.stringify((await portfolioDocuments(db)).map((r) => r.path))
        : null;
      const bound = (rows: Array<{ path: string }>) =>
        boundedRows(
          restricted ? rows.filter((r) => isPortfolioPath(r.path)) : rows,
          SEARCH_ROWS,
          "Add a namespace or type filter, or make the query more specific.",
        );
      const filter = {
        namespace: namespace ?? null,
        type: type ?? null,
        allowed,
        includeRetired: include_retired === true,
      };
      let fallback: string | undefined;
      if (mode !== "keyword") {
        const hybrid = await hybridSearch(ctx.env, query, filter);
        if (typeof hybrid !== "string") return ok({ mode: "hybrid", ...bound(hybrid) });
        fallback = hybrid;
      }
      try {
        const rows = bound(await searchDocuments(db, query, filter));
        return ok(fallback === undefined ? rows : { mode: "keyword", fallback, ...rows });
      } catch (err) {
        return fail(`search failed (check FTS5 query syntax): ${errorMessage(err)}`);
      }
    },
  );
}
