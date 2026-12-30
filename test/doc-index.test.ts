import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  HYBRID_MONTHLY_CAP,
  aiSearchUsage,
  INDEX_INSTANCE,
  INDEX_QUERY,
  docIndexTick,
  hybridSearch,
} from "../src/doc-index.ts";
import { fakeEnv, fakeKv } from "./fakes.ts";
import { d1, migratedDb } from "./sqlite-d1.ts";

// AI Search reads the meaning index's rows from D1 itself, so these run the real migrations
// (FTS triggers included) in Node's SQLite, with AI Search as an in-memory fake.

const DAY1 = new Date("2026-10-15T12:00:00Z");

function fresh(): { raw: DatabaseSync; db: D1Database } {
  const raw = migratedDb();
  return { raw, db: d1(raw) };
}

function put(
  raw: DatabaseSync,
  namespace: string,
  path: string,
  body: string,
  updated_at = "2026-10-15 10:00:00",
): number {
  raw
    .prepare(
      "INSERT INTO documents (namespace, path, title, body, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(namespace, path, path, body, updated_at);
  return Number(
    (
      raw
        .prepare("SELECT id FROM documents WHERE namespace = ? AND path = ?")
        .get(namespace, path) as { id: number }
    ).id,
  );
}

function fakeSearch(
  opts: {
    running?: boolean;
    cooldown?: boolean;
    job?: { ended_at?: string; end_reason?: string } | Error;
    search?: (request: AiSearchSearchRequest) => AiSearchSearchResponse["chunks"];
  } = {},
) {
  const updates: unknown[] = [];
  const jobs: string[] = [];
  const instance = {
    search: async (request: AiSearchSearchRequest) => {
      if (!opts.search) throw new Error("no search fake");
      return { search_query: request.query ?? "", chunks: opts.search(request) };
    },
    update: async (config: unknown) => {
      updates.push(config);
      return { id: INDEX_INSTANCE };
    },
    jobs: {
      get: () => ({
        info: async () => {
          if (opts.job instanceof Error) throw opts.job;
          return opts.job ?? {};
        },
      }),
      // A sync already running answers a new request with itself.
      create: async () => {
        if (opts.cooldown) throw new Error("AiSearchError: sync_in_cooldown");
        const at = opts.running ? new Date(Date.now() - 60_000) : new Date(Date.now() + 1000);
        jobs.push(`job-${jobs.length + 1}`);
        return {
          id: jobs.at(-1),
          source: "user",
          started_at: at.toISOString().slice(0, 19).replace("T", " "),
        };
      },
    },
  };
  const ns = {
    get: (name: string) => {
      assert.equal(name, INDEX_INSTANCE);
      return instance;
    },
  } as unknown as AiSearchNamespace;
  return { ns, updates, jobs };
}

test("the tick sends the query once and starts a sync only when the store changed", async () => {
  const { raw, db } = fresh();
  put(raw, "sample", "a.md", "one");
  const search = fakeSearch();
  const kv = fakeKv({});
  const env = fakeEnv({ DB: db, APP_KV: kv.kv, AI_SEARCH: search.ns });
  const first = await docIndexTick(env);
  assert.deepEqual(search.updates, [
    { source_params: { d1: { query: INDEX_QUERY, template: "content_only" } } },
  ]);
  assert.deepEqual([first.ran, first.failed, search.jobs.length], [true, 0, 1]);
  assert.equal((await docIndexTick(env)).note, "nothing changed");
  raw.prepare("DELETE FROM documents WHERE path = 'a.md'").run();
  assert.equal((await docIndexTick(env)).ran, true, "a delete starts a sync");
  assert.deepEqual([search.updates.length, search.jobs.length], [1, 2]);
});

test("an edit in the same second as the last one still starts a sync", async () => {
  const { raw, db } = fresh();
  const id = put(raw, "sample", "a.md", "one");
  const search = fakeSearch();
  const env = fakeEnv({ DB: db, APP_KV: fakeKv({}).kv, AI_SEARCH: search.ns });
  await docIndexTick(env);
  // What a write does: snapshot the live row, then change it, with updated_at in the same second.
  raw
    .prepare(
      "INSERT INTO document_versions (document_id, namespace, path, title, body) VALUES (?, 'sample', 'a.md', 'a.md', 'one')",
    )
    .run(id);
  raw.prepare("UPDATE documents SET body = 'two' WHERE id = ?").run(id);
  assert.equal((await docIndexTick(env)).ran, true);
  assert.equal(search.jobs.length, 2);
});

test("PLANT: a sync already running is not taken for one that saw the change", async () => {
  const { raw, db } = fresh();
  put(raw, "sample", "a.md", "one");
  const search = fakeSearch({ running: true });
  const env = fakeEnv({ DB: db, APP_KV: fakeKv({}).kv, AI_SEARCH: search.ns });
  assert.match((await docIndexTick(env)).note, /already running/);
  assert.match((await docIndexTick(env)).note, /already running/, "the next tick asks again");
  assert.equal(search.jobs.length, 2);
});

test("a sync that ends with a reason is reported and asked for again, and one that finished is not", async () => {
  const { raw, db } = fresh();
  put(raw, "sample", "a.md", "one");
  const opts: Parameters<typeof fakeSearch>[0] = {};
  const search = fakeSearch(opts);
  const env = fakeEnv({ DB: db, APP_KV: fakeKv({}).kv, AI_SEARCH: search.ns });
  await docIndexTick(env);
  assert.equal((await docIndexTick(env)).note, "nothing changed", "still running");
  opts.job = new Error("unreachable");
  assert.equal((await docIndexTick(env)).failed, 1);
  opts.job = { ended_at: "2026-12-30 10:22:45", end_reason: "out of memory" };
  const stopped = await docIndexTick(env);
  assert.deepEqual([stopped.failed, search.jobs.length], [1, 1]);
  assert.match(stopped.note, /job-1 stopped: out of memory/);
  assert.equal((await docIndexTick(env)).ran, true, "the next tick asks again");
  opts.job = { ended_at: "2026-12-30 10:30:00" };
  assert.equal((await docIndexTick(env)).note, "nothing changed");
  opts.job = new Error("a finished sync is not read again");
  assert.equal((await docIndexTick(env)).note, "nothing changed");
  assert.equal(search.jobs.length, 2);
});

test("a sync asked for inside the cooldown is not a failure and is asked again next tick", async () => {
  const { raw, db } = fresh();
  put(raw, "sample", "a.md", "one");
  const kv = fakeKv({});
  const limit = { cooldown: true };
  const search = fakeSearch(limit);
  const env = fakeEnv({ DB: db, APP_KV: kv.kv, AI_SEARCH: search.ns });
  const report = await docIndexTick(env);
  assert.deepEqual([report.ran, report.failed], [false, 0]);
  assert.match(report.note, /cooldown/);
  limit.cooldown = false;
  assert.equal((await docIndexTick(env)).ran, true, "the next tick asks again");
  assert.equal(search.jobs.length, 1);
});

test("the index query runs on the real schema, marks the canon and keeps AI Search's rules", () => {
  const { raw } = fresh();
  const paths: Array<[string, string, number]> = [
    ["capsid", "conventions.md", 1],
    ["capsid", "conventions-cloud.md", 1],
    ["capsid", "rulings/testing-2026-10-04.md", 1],
    ["sample", "core.md", 1],
    ["capsid", "decisions.md", 0],
    ["capsid", "notes/conventions.md", 0],
    ["sample", "rulings/x.md", 0],
    ["capsid", "handoffs/session.md", 0],
  ];
  for (const [ns, path] of paths) put(raw, ns, path, "body");
  const rows = raw.prepare(INDEX_QUERY).all() as Array<Record<string, unknown>>;
  const canon = new Map(rows.map((r) => [r.id, r.meta_canon]));
  for (const [ns, path, want] of paths) {
    const id = (
      raw.prepare("SELECT id FROM documents WHERE namespace = ? AND path = ?").get(ns, path) as {
        id: number;
      }
    ).id;
    assert.equal(canon.get(id), want, `${ns}/${path}`);
  }
  // https://developers.cloudflare.com/ai-search/configuration/data-source/d1/#query-requirements
  assert.doesNotMatch(INDEX_QUERY, /;|--|\/\*|\?|\bORDER BY\b|\bLIMIT\b|\breplace\(/i);
  assert.ok(INDEX_QUERY.length <= 10_000);
});

const chunk = (
  doc_id: number,
  text: string,
  score: number,
  ranks: { keyword_rank?: number; vector_rank?: number } = { vector_rank: 1 },
) => ({
  id: `c${doc_id}-${score}`,
  type: "text",
  score,
  text,
  item: { key: `${doc_id}.md`, metadata: { row_id: String(doc_id) } },
  scoring_details: ranks,
});
const READY = { "doc-index:instance": INDEX_QUERY };

test("hybrid search keeps the index's order and reads every hit back from D1 with the caller's filters", async () => {
  const { raw, db } = fresh();
  const a = put(raw, "sample", "a.md", "alpha body");
  const b = put(raw, "sample", "b.md", "beta body");
  const other = put(raw, "elsewhere", "c.md", "gamma body");
  const gone = put(raw, "sample", "gone.md", "deleted since indexing");
  raw.prepare("DELETE FROM documents WHERE id = ?").run(gone);
  const requests: AiSearchSearchRequest[] = [];
  const search = fakeSearch({
    search: (request) => {
      requests.push(request);
      return [
        chunk(b, "beta   best\nchunk", 0.9, { vector_rank: 1 }),
        chunk(gone, "stale", 0.8),
        chunk(other, "gamma", 0.7),
        chunk(a, "alpha", 0.6, { keyword_rank: 1 }),
        chunk(b, "beta second chunk", 0.5, { keyword_rank: 2 }),
      ];
    },
  });
  const kv = fakeKv({ seed: { ...READY } });
  const env = fakeEnv({ DB: db, APP_KV: kv.kv, AI_SEARCH: search.ns });

  const rows = await hybridSearch(
    env,
    "what about beta",
    { namespace: "sample", type: null, allowed: null },
    DAY1,
  );
  assert.ok(Array.isArray(rows));
  assert.deepEqual(
    rows.map((r) => r.path),
    ["b.md", "a.md"],
    "the deleted document and the other namespace's are dropped, the order kept",
  );
  assert.equal(rows[0].snippet, "beta best chunk", "the best chunk is the snippet");
  assert.deepEqual(
    rows.map((r) => r.match),
    ["both", "keyword"],
    "a document's chunks add up to how it matched",
  );
  const seen = requests.at(-1);
  const retrieval = seen?.ai_search_options?.retrieval;
  assert.equal(
    retrieval?.return_on_failure,
    false,
    "a failure throws, so the caller falls back instead of seeing nothing",
  );
  assert.deepEqual(retrieval?.filters?.namespace, { $eq: "sample" });
  assert.deepEqual(
    await aiSearchUsage(env, DAY1),
    { month: "2026-10", hybrid: 1, cap: HYBRID_MONTHLY_CAP },
    "and reported for /health",
  );

  const limited = await hybridSearch(
    env,
    "what about beta",
    { namespace: null, type: null, allowed: JSON.stringify(["a.md"]) },
    DAY1,
  );
  assert.deepEqual(
    Array.isArray(limited) && limited.map((r) => r.path),
    ["a.md"],
    "a path limit holds even when the index returns more",
  );
});

test("hybrid search says why instead of answering when the index cannot, so the caller falls back", async () => {
  const { db } = fresh();
  const failing = fakeSearch({
    search: () => {
      throw new Error("index unavailable");
    },
  });
  const filter = { namespace: null, type: null, allowed: null };
  assert.equal(
    await hybridSearch(
      fakeEnv({ DB: db, APP_KV: fakeKv({}).kv, AI_SEARCH: failing.ns }),
      "q",
      filter,
      DAY1,
    ),
    "the search index is not built yet",
  );
  const capped = fakeKv({
    seed: { ...READY, "doc-index:queries:2026-10": String(HYBRID_MONTHLY_CAP) },
  });
  assert.match(
    String(
      await hybridSearch(
        fakeEnv({ DB: db, APP_KV: capped.kv, AI_SEARCH: failing.ns }),
        "q",
        filter,
        DAY1,
      ),
    ),
    /hybrid queries are used/,
  );
  assert.match(
    String(
      await hybridSearch(
        fakeEnv({ DB: db, APP_KV: fakeKv({ seed: { ...READY } }).kv, AI_SEARCH: failing.ns }),
        "q",
        filter,
        DAY1,
      ),
    ),
    /^the search index did not answer$/,
  );
});

test("retired documents are hidden unless asked for, in the index's filter and again in D1", async () => {
  const { raw, db } = fresh();
  const live = put(raw, "sample", "live.md", "current");
  const old = put(raw, "sample", "old.md", "replaced");
  raw.prepare("UPDATE documents SET status = 'superseded' WHERE id = ?").run(old);
  const requests: AiSearchSearchRequest[] = [];
  // The fake ignores the filter, as a stale index entry would: the D1 read must still hold.
  const search = fakeSearch({
    search: (request) => {
      requests.push(request);
      return [chunk(old, "old", 0.9), chunk(live, "live", 0.8)];
    },
  });
  const env = fakeEnv({ DB: db, APP_KV: fakeKv({ seed: { ...READY } }).kv, AI_SEARCH: search.ns });
  const filter = { namespace: null, type: null, allowed: null };
  const hidden = await hybridSearch(env, "q", filter, DAY1);
  assert.deepEqual(Array.isArray(hidden) && hidden.map((r) => r.path), ["live.md"]);
  const shown = await hybridSearch(env, "q", { ...filter, includeRetired: true }, DAY1);
  assert.deepEqual(Array.isArray(shown) && shown.map((r) => r.path), ["old.md", "live.md"]);
  assert.equal(
    requests.at(-1)?.ai_search_options?.retrieval?.filters,
    undefined,
    "include_retired drops the status filter",
  );
});
