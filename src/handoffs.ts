// Handoffs: the documents under handoff/ that threads leave for the next thread. Open means status
// is not closed and the handoff was written in the last 14 days, so old ones do not flood the start
// packet; writing to an old one opens it again. The weekly lint (lint-weekly.ts) moves closed and
// finished ones under archive/.
// capsid_start_session returns a namespace's open handoffs; the coordinator board
// (capsid_admin_whats_next) lists them across namespaces with their checklists and what waits on
// Dustin, so open work is counted without reading the prose.

import { externalFence } from "./provenance";

const SECTION_MAX = 1500;
const ITEMS_SHOWN = 20;

export interface Checklist {
  done: number;
  open: number;
  open_items: string[];
}

// A handoff ends with a markdown task list ("- [ ] step" / "- [x] step"), so a program can count
// what is done and what is not.
const ITEM = /^[ \t]*[-*][ \t]+\[([ xX])\][ \t]+(.+?)[ \t]*$/gm;

export function checklistOf(body: string | null): Checklist | null {
  const items = [...(body ?? "").matchAll(ITEM)];
  if (items.length === 0) return null;
  const open = items.filter((m) => m[1] === " ").map((m) => m[2]!);
  return {
    done: items.length - open.length,
    open: open.length,
    open_items: open.slice(0, ITEMS_SHOWN),
  };
}

const HEADING = /^#{1,6}[ \t]+(.*)$/;

// The section a handoff heads "Waiting on Dustin" (any heading level), up to the next heading of
// the same or a higher level.
function waitingOnDustin(body: string | null): string | null {
  const lines = (body ?? "").split("\n");
  const start = lines.findIndex((l) => {
    const m = l.match(HEADING);
    return m !== null && /waiting on dustin/i.test(m[1]!);
  });
  if (start < 0) return null;
  const level = lines[start]!.match(/^#+/)![0].length;
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const hashes = line.match(/^(#+)[ \t]/);
    if (hashes && hashes[1]!.length <= level) break;
    out.push(line);
  }
  const text = out.join("\n").trim();
  return text ? text.slice(0, SECTION_MAX) : null;
}

// Threads rarely head a section "Waiting on Dustin", so an open checklist line that names him
// ("On Dustin's yes: merge", "Dustin picks items") counts as waiting on him too.
const NAMES_DUSTIN = /\bDustin\b/i;

function waitingOf(body: string | null, list: Checklist | null): string | null {
  const asks = (list?.open_items ?? []).filter((t) => NAMES_DUSTIN.test(t));
  return waitingOnDustin(body) ?? (asks.length ? asks.map((t) => `- [ ] ${t}`).join("\n") : null);
}

// A handoff opens by saying full or partial (project instructions), after any heading.
const OPENS_FULL = /^(?:#{1,6}[ \t].*\n|[ \t]*\n)*[ \t]*\**full\b/i;

function finished(body: string | null, list: Checklist | null, waiting: string | null): boolean {
  if (waiting !== null || (list !== null && list.open > 0)) return false;
  return list !== null || OPENS_FULL.test(body ?? "");
}

/** A handoff with nothing open and nothing waiting on Dustin is finished work even if no one closed
 * it: every box ticked, or no boxes and it opens with FULL. The board and the start packet leave it
 * out. */
export function isFinished(body: string | null): boolean {
  const list = checklistOf(body);
  return finished(body, list, waitingOf(body, list));
}

/** A namespace's closed or finished handoffs, untouched for a day so no thread is still writing them.
 * One whose archive/ path is taken is left for the lint report to count. */
export async function handoffsToArchive(
  db: D1Database,
  namespace: string,
  now: Date,
): Promise<Array<{ path: string; body: string | null }>> {
  const { results } = await db
    .prepare(
      `SELECT path, status, body FROM documents d
       WHERE namespace = ?1 AND path LIKE 'handoff/%' AND type = 'episodic'
         AND updated_at < datetime(?2, '-1 day')
         AND NOT EXISTS (SELECT 1 FROM documents a WHERE a.namespace = ?1 AND a.path = 'archive/' || d.path)`,
    )
    .bind(namespace, now.toISOString())
    .all<{ path: string; status: string; body: string | null }>();
  return (results ?? []).filter((h) => h.status === "closed" || isFinished(h.body));
}

export interface BoardHandoff {
  namespace: string;
  path: string;
  title: string | null;
  updated_at: string;
  // open_items is the open lines as one fenced block.
  checklist: { done: number; open: number; open_items: string | null } | null;
  waiting_on_dustin: string | null;
}

/** Every open handoff in every namespace, newest first. Bodies are data another thread wrote. */
export async function openHandoffs(db: D1Database, limit: number): Promise<BoardHandoff[]> {
  const { results } = await db
    .prepare(
      "SELECT namespace, path, title, body, updated_at FROM documents WHERE path LIKE 'handoff/%' AND status != 'closed' AND updated_at >= datetime('now', '-14 days') ORDER BY updated_at DESC LIMIT ?1",
    )
    .bind(limit)
    .all<{
      namespace: string;
      path: string;
      title: string | null;
      body: string | null;
      updated_at: string;
    }>();
  return (results ?? []).flatMap((r) => {
    const id = `${r.namespace}/${r.path}`;
    const list = checklistOf(r.body);
    const waiting = waitingOf(r.body, list);
    if (finished(r.body, list, waiting)) return [];
    return [
      {
        namespace: r.namespace,
        path: r.path,
        title: r.title === null ? null : externalFence("handoff", id, r.title, 200),
        updated_at: r.updated_at,
        checklist: list && {
          done: list.done,
          open: list.open,
          open_items: list.open
            ? externalFence("handoff", id, list.open_items.map((t) => `- [ ] ${t}`).join("\n"))
            : null,
        },
        waiting_on_dustin: waiting === null ? null : externalFence("handoff", id, waiting),
      },
    ];
  });
}
