import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SUPERSEDE_ACTOR, SUPERSEDE_MAX, supersedePass } from "../src/supersede.ts";
import { fakeEnv } from "./fakes.ts";
import { d1, migratedDb } from "./sqlite-d1.ts";

function fresh(): { raw: DatabaseSync; env: never } {
  const raw = migratedDb();
  return { raw, env: fakeEnv({ DB: d1(raw) }) };
}

function put(raw: DatabaseSync, path: string, status = "published"): void {
  raw
    .prepare(
      "INSERT INTO documents (namespace, path, title, body, status) VALUES ('sample', ?, ?, 'body of ' || ?, ?)",
    )
    .run(path, path, path, status);
}

function link(raw: DatabaseSync, from: string, type: string, to: string): void {
  raw
    .prepare(
      "INSERT INTO document_links (from_ns, from_path, type, to_ns, to_path) VALUES ('sample', ?, ?, 'sample', ?)",
    )
    .run(from, type, to);
}

const status = (raw: DatabaseSync, path: string) =>
  (raw.prepare("SELECT status FROM documents WHERE path = ?").get(path) as { status: string })
    .status;

test("a live document's supersedes or replaces edge marks its target superseded, with a snapshot and an audit row", async () => {
  const { raw, env } = fresh();
  for (const p of ["new.md", "old.md", "older.md", "cited.md"]) put(raw, p);
  link(raw, "new.md", "supersedes", "old.md");
  link(raw, "new.md", "replaces", "older.md");
  link(raw, "new.md", "references", "cited.md");

  const report = await supersedePass(env);
  assert.deepEqual(report.marked.map((m) => m.document).sort(), [
    "sample/old.md",
    "sample/older.md",
  ]);
  assert.equal(status(raw, "old.md"), "superseded");
  assert.equal(status(raw, "older.md"), "superseded");
  assert.equal(status(raw, "cited.md"), "published", "a references edge changes nothing");
  assert.equal(status(raw, "new.md"), "published");

  const versions = raw
    .prepare("SELECT path, body FROM document_versions ORDER BY path")
    .all() as Array<{ path: string; body: string }>;
  assert.deepEqual(
    versions.map((v) => v.path),
    ["old.md", "older.md"],
    "each change snapshots the live row first",
  );
  const audit = raw
    .prepare("SELECT actor, action, path, params FROM audit_log ORDER BY path")
    .all() as Array<{ actor: string; action: string; path: string; params: string }>;
  assert.equal(audit.length, 2);
  assert.equal(audit[0].actor, SUPERSEDE_ACTOR);
  assert.deepEqual(JSON.parse(audit[0].params), {
    status: "superseded",
    prior_status: "published",
    superseded_by: "sample/new.md",
    link: "supersedes",
  });

  assert.deepEqual((await supersedePass(env)).marked, [], "a second pass finds nothing left to do");
});

test("an edge from a draft, closed or superseded document changes nothing, and a closed target is left closed", async () => {
  const { raw, env } = fresh();
  put(raw, "draft.md", "draft");
  put(raw, "gone.md", "superseded");
  put(raw, "live.md");
  put(raw, "a.md");
  put(raw, "b.md");
  put(raw, "done.md", "closed");
  link(raw, "draft.md", "supersedes", "a.md");
  link(raw, "gone.md", "supersedes", "b.md");
  link(raw, "live.md", "supersedes", "done.md");
  assert.deepEqual((await supersedePass(env)).marked, []);
  assert.equal(status(raw, "a.md"), "published");
  assert.equal(status(raw, "b.md"), "published");
  assert.equal(status(raw, "done.md"), "closed");
});

test("one pass changes at most a bounded number and says there are more", async () => {
  const { raw, env } = fresh();
  put(raw, "new.md");
  for (let i = 0; i <= SUPERSEDE_MAX; i++) {
    put(raw, `old-${String(i).padStart(3, "0")}.md`);
    link(raw, "new.md", "supersedes", `old-${String(i).padStart(3, "0")}.md`);
  }
  const first = await supersedePass(env);
  assert.equal(first.marked.length, SUPERSEDE_MAX);
  assert.equal(first.more, true);
  const second = await supersedePass(env);
  assert.equal(second.marked.length, 1);
  assert.equal(second.more, false);
});

test("PLANT: an edge to a canon document never marks it superseded", async () => {
  // A driver may write edges in its own namespace but may not change its core.md or decisions.md,
  // so the pass must not change them for it.
  const { raw, env } = fresh();
  for (const p of ["new.md", "core.md", "decisions.md", "old.md"]) put(raw, p);
  link(raw, "new.md", "supersedes", "core.md");
  link(raw, "new.md", "replaces", "decisions.md");
  link(raw, "new.md", "supersedes", "old.md");
  const report = await supersedePass(env);
  assert.deepEqual(
    report.marked.map((m) => m.document),
    ["sample/old.md"],
  );
  assert.deepEqual(report.skipped_canon.sort(), ["sample/core.md", "sample/decisions.md"]);
  assert.equal(status(raw, "core.md"), "published");
  assert.equal(status(raw, "decisions.md"), "published");
  assert.equal(
    raw
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE path IN ('core.md', 'decisions.md')")
      .get()?.n,
    0,
  );
});

test("a document that names itself as superseded stays published", async () => {
  const { raw, env } = fresh();
  put(raw, "self.md");
  link(raw, "self.md", "supersedes", "self.md");
  assert.deepEqual((await supersedePass(env)).marked, []);
  assert.equal(status(raw, "self.md"), "published");
});

test("PLANT: an edge to a policy document never marks it superseded", async () => {
  // capsid/policy/live-checks.md superseded would stop every live check without a ruling.
  const { raw, env } = fresh();
  put(raw, "new.md");
  raw
    .prepare(
      "INSERT INTO documents (namespace, path, title, body, status) VALUES ('capsid', 'policy/live-checks.md', 'Live checks', 'body', 'published')",
    )
    .run();
  raw
    .prepare(
      "INSERT INTO document_links (from_ns, from_path, type, to_ns, to_path) VALUES ('sample', 'new.md', 'supersedes', 'capsid', 'policy/live-checks.md')",
    )
    .run();
  const report = await supersedePass(env);
  assert.deepEqual(report.marked, []);
  assert.deepEqual(report.skipped_canon, ["capsid/policy/live-checks.md"]);
  assert.equal(status(raw, "policy/live-checks.md"), "published");
});

test("a target closed after the pass read it is not marked, and gets no audit row", async () => {
  const raw = migratedDb();
  for (const p of ["new.md", "old.md"]) put(raw, p);
  link(raw, "new.md", "supersedes", "old.md");
  const db = d1(raw);
  const batch = db.batch.bind(db);
  db.batch = ((statements: Parameters<typeof batch>[0]) => {
    raw.prepare("UPDATE documents SET status = 'closed' WHERE path = 'old.md'").run();
    return batch(statements);
  }) as typeof db.batch;

  assert.deepEqual((await supersedePass(fakeEnv({ DB: db }))).marked, []);
  assert.equal(status(raw, "old.md"), "closed");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM audit_log").get()?.n, 0);
});
