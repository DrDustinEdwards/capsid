import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { LINT_WEEKLY_LAST_KEY, lintWeeklyTick } from "../src/lint-weekly.ts";
import { integrityOf } from "../src/truth-report.ts";
import { fakeEnv, fakeKv } from "./fakes.ts";
import { d1, migratedDb } from "./sqlite-d1.ts";

// The weekly truth report runs the real migrations in Node's SQLite. The namespace maps no repo, so
// the report reads no GitHub tree.

const MONDAY = new Date("2026-12-07T08:00:00Z");
const NEXT_MONDAY = new Date("2026-12-14T08:00:00Z");

function fresh() {
  const raw: DatabaseSync = migratedDb();
  raw.prepare("INSERT INTO namespaces (namespace, repos) VALUES ('alpha', NULL)").run();
  raw
    .prepare(
      "INSERT INTO documents (namespace, path, title, type, body, updated_at) VALUES ('alpha', 'core.md', 'alpha core', 'core', 'alpha core', '2026-12-01 10:00:00')",
    )
    .run();
  const kv = fakeKv();
  return { raw, kv, env: fakeEnv({ DB: d1(raw), APP_KV: kv.kv }) };
}

const reports = (raw: DatabaseSync) =>
  raw
    .prepare(
      "SELECT path, body FROM documents WHERE namespace = 'alpha' AND path LIKE 'reports/%' ORDER BY path",
    )
    .all() as Array<{ path: string; body: string }>;

test("it waits for a Monday after 07:00 UTC", async () => {
  const { env } = fresh();
  assert.deepEqual(await lintWeeklyTick(env, new Date("2026-12-09T08:00:00Z")), {
    ran: false,
    note: "not a Monday",
  });
  const early = await lintWeeklyTick(env, new Date("2026-12-07T06:00:00Z"));
  assert.equal(early.ran, false);
});

test("the first run stores a report and marks the day, a second run the same day does nothing", async () => {
  const { raw, kv, env } = fresh();
  const first = await lintWeeklyTick(env, MONDAY);
  assert.equal(first.ran, true);
  assert.equal(reports(raw).length, 1);
  assert.equal(reports(raw)[0]?.path, "reports/lint-2026-12-07.md");
  assert.equal(kv.store.get(LINT_WEEKLY_LAST_KEY), "2026-12-07");
  const again = await lintWeeklyTick(env, MONDAY);
  assert.deepEqual(again, { ran: false, note: "already ran 2026-12-07" });
});

test("a week with the same integrity stores nothing and does not refuse", async () => {
  const { raw, env } = fresh();
  await lintWeeklyTick(env, MONDAY);
  const second = await lintWeeklyTick(env, NEXT_MONDAY);
  assert.equal(second.ran, true);
  assert.equal(second.ran && second.failed, false);
  assert.equal(reports(raw).length, 1);
});

test("a fall of two points or more is refused and the new report is stored", async () => {
  const { raw, env } = fresh();
  await lintWeeklyTick(env, MONDAY);
  const stored = reports(raw)[0]!;
  const now = integrityOf(stored.body);
  assert.notEqual(now, null);
  // The previous report said a higher number, so this week's number is a fall.
  raw
    .prepare("UPDATE documents SET body = ?1 WHERE namespace = 'alpha' AND path = ?2")
    .run(stored.body.replace(/^integrity:.*$/m, `integrity: ${(now ?? 0) + 5}%`), stored.path);
  const second = await lintWeeklyTick(env, NEXT_MONDAY);
  assert.equal(second.ran, true);
  assert.equal(second.ran && second.failed, true);
  assert.match(second.note, /integrity fell: alpha/);
  assert.equal(reports(raw).length, 2);
});

test("a link to another namespace's path never reaches the stored report", async () => {
  const { raw, env } = fresh();
  raw
    .prepare(
      "INSERT INTO documents (namespace, path, title, type, body, updated_at) VALUES ('beta', 'secret-plan.md', 'beta secret', 'concept', 'beta', '2026-12-01 10:00:00')",
    )
    .run();
  raw
    .prepare(
      "INSERT INTO document_links (from_ns, from_path, type, to_ns, to_path) VALUES ('alpha', 'core.md', 'references', 'beta', 'secret-plan.md')",
    )
    .run();
  raw
    .prepare(
      "INSERT INTO document_links (from_ns, from_path, type, to_ns, to_path) VALUES ('alpha', 'core.md', 'references', 'beta', 'deleted-plan.md')",
    )
    .run();
  raw
    .prepare(
      "INSERT INTO document_links (from_ns, from_path, type, to_ns, to_path) VALUES ('alpha', 'core.md', 'references', 'alpha', 'alpha-missing.md')",
    )
    .run();
  await lintWeeklyTick(env, MONDAY);
  assert.equal(reports(raw).length, 1);
  const body = reports(raw)[0]!.body;
  // A link inside the namespace is still counted, so the filter is not dropping every edge.
  assert.match(body, /alpha-missing/);
  assert.doesNotMatch(body, /secret-plan|deleted-plan/);
});

test("a finished handoff is archived before the report; an open, live or fresh one stays", async () => {
  const { raw, env } = fresh();
  const add = raw.prepare(
    "INSERT INTO documents (namespace, path, title, type, status, body, updated_at) VALUES ('alpha', ?1, ?1, ?2, ?3, ?4, ?5)",
  );
  const old = "2026-12-05 10:00:00";
  add.run("handoff/full.md", "episodic", "published", "FULL. All merged.", old);
  add.run("handoff/ticked.md", "episodic", "published", "Partial.\n- [x] merge", old);
  add.run("handoff/closed.md", "episodic", "closed", "Partial.\n- [ ] dropped", old);
  add.run("handoff/open.md", "episodic", "published", "FULL.\n- [ ] merge", old);
  add.run("handoff/live.md", "episodic", "published", "LIVE since 2026-12-01.", old);
  add.run("handoff/note.md", "reference", "published", "FULL. A running note.", old);
  add.run("handoff/fresh.md", "episodic", "published", "FULL.", "2026-12-07 07:00:00");
  // A name already used in the archive is left where it is, and the run goes on.
  add.run("handoff/again.md", "episodic", "published", "FULL. Second.", old);
  add.run("archive/handoff/again.md", "episodic", "published", "FULL. First.", old);

  const run = await lintWeeklyTick(env, MONDAY);
  assert.equal(run.ran && run.failed, false);
  assert.match(run.note, /3 finished handoff\(s\) archived/);
  const paths = raw
    .prepare("SELECT path FROM documents WHERE path LIKE '%handoff/%' ORDER BY path")
    .all()
    .map((r) => r.path);
  assert.deepEqual(paths, [
    "archive/handoff/again.md",
    "archive/handoff/closed.md",
    "archive/handoff/full.md",
    "archive/handoff/ticked.md",
    "handoff/again.md",
    "handoff/fresh.md",
    "handoff/live.md",
    "handoff/note.md",
    "handoff/open.md",
  ]);
  assert.match(reports(raw)[0]!.body, /unconsolidated: 4/);
});

test("while one namespace cannot be read, a retry the same day does not store a changed one again, and still says it fell", async () => {
  const { raw, kv, env } = fresh();
  await lintWeeklyTick(env, MONDAY);
  const stored = reports(raw)[0]!;
  raw
    .prepare("UPDATE documents SET body = ?1 WHERE namespace = 'alpha' AND path = ?2")
    .run(stored.body.replace(/^integrity:.*$/m, "integrity: 200%"), stored.path);
  raw.prepare("INSERT INTO namespaces (namespace, repos) VALUES ('zeta', NULL)").run();
  raw.exec(
    "CREATE TRIGGER zeta_fails BEFORE INSERT ON documents WHEN NEW.namespace = 'zeta' BEGIN SELECT RAISE(ABORT, 'zeta down'); END",
  );
  const writes = () =>
    raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'lint_report'").get();
  const first = await lintWeeklyTick(env, NEXT_MONDAY);
  assert.match(first.note, /unread: zeta/);
  assert.equal(kv.store.get(LINT_WEEKLY_LAST_KEY), "2026-12-07", "the day stays open");
  const after = writes();
  const retry = await lintWeeklyTick(env, new Date(NEXT_MONDAY.getTime() + 5 * 60_000));
  assert.deepEqual(writes(), after, "a retry stored alpha's report again");
  assert.match(retry.note, /integrity fell: alpha/);
});
