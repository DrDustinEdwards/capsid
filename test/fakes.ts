import { gunzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import type { OpsFeedData } from "../src/ops-feed.ts";
import {
  REOPEN_QUIET_MS,
  appendEvidence,
  type FindingMemory,
  type FindingRow,
} from "../src/watcher-findings.ts";
import { d1, migratedDb } from "./sqlite-d1.ts";

interface FakeKvOptions {
  seed?: Record<string, string>;
  // Any gh:token: read answers a canned token.
  seedToken?: boolean;
  failGet?: boolean;
  failPut?: boolean;
  corrupt?: string;
}

export interface FakeKv {
  store: Map<string, string>;
  puts: Array<{ key: string; value: string; ttl?: number }>;
  deleted: string[];
  keysUnder: (prefix: string) => string[];
  kv: KVNamespace;
}

export function fakeKv(opts: FakeKvOptions = {}): FakeKv {
  const { seedToken = false } = opts;
  const store = new Map<string, string>(Object.entries(opts.seed ?? {}));
  const puts: Array<{ key: string; value: string; ttl?: number }> = [];
  const deleted: string[] = [];
  const kv = {
    get: async (key: string, type?: string) => {
      if (opts.failGet) throw new Error("KV get exploded");
      if (opts.corrupt !== undefined) return opts.corrupt;
      const raw =
        store.get(key) ?? (seedToken && key.startsWith("gh:token:") ? "test-token" : undefined);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    put: async (key: string, value: string, o?: { expirationTtl?: number }) => {
      if (opts.failPut) throw new Error("KV put exploded");
      puts.push({ key, value, ttl: o?.expirationTtl });
      store.set(key, value);
    },
    delete: async (key: string) => {
      deleted.push(key);
      store.delete(key);
    },
    list: async ({ prefix }: { prefix?: string }) => {
      const all = [...store.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      return { keys: all.map((name) => ({ name })), list_complete: true as const };
    },
  } as unknown as KVNamespace;
  return {
    store,
    puts,
    deleted,
    keysUnder: (prefix) => [...store.keys()].filter((k) => k.startsWith(prefix)),
    kv,
  };
}

/** The JSON a dump table holds, read the way d1-dump writes it: gzip when the key ends in .gz. */
export function dumpJson<
  T = { exported_at: string; table: string; rows: Array<Record<string, unknown>> },
>(r2: { objects: Map<string, string | Uint8Array> }, key: string): T {
  const value = r2.objects.get(key);
  if (value === undefined) throw new Error(`no object ${key}`);
  if (typeof value === "string") return JSON.parse(value) as T;
  const bytes = key.endsWith(".gz") ? gunzipSync(value) : value;
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

interface FakeR2 {
  objects: Map<string, string | Uint8Array>;
  // One entry per delete call.
  deleted: string[][];
  multipart: Array<{ key: string; parts: number[]; aborted: boolean }>;
  bucket: R2Bucket;
}

export function fakeR2(seed: Record<string, string> = {}): FakeR2 {
  const objects = new Map<string, string | Uint8Array>(Object.entries(seed));
  const deleted: string[][] = [];
  const multipart: FakeR2["multipart"] = [];
  const bucket = {
    put: async (key: string, value: string | Uint8Array) => {
      objects.set(key, value);
      return {};
    },
    get: async (key: string) => {
      const value = objects.get(key);
      if (value === undefined) return null;
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
      return {
        key,
        text: async () => (typeof value === "string" ? value : new TextDecoder().decode(value)),
        arrayBuffer: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    },
    list: async ({ prefix }: { prefix?: string }) => {
      const all = [...objects.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      return { objects: all.map((key) => ({ key })), truncated: false };
    },
    delete: async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      deleted.push(list);
      for (const key of list) objects.delete(key);
    },
    // complete() enforces R2's rules: parts numbered 1..n, every part but the last equal and at least 5MiB.
    createMultipartUpload: async (key: string) => {
      const uploaded = new Map<number, Uint8Array>();
      multipart.push({ key, parts: [], aborted: false });
      const record = multipart[multipart.length - 1];
      return {
        uploadPart: async (partNumber: number, value: Uint8Array) => {
          uploaded.set(partNumber, value.slice());
          record.parts.push(value.length);
          return { partNumber, etag: `etag-${partNumber}` };
        },
        complete: async (parts: Array<{ partNumber: number }>) => {
          const numbers = parts.map((p) => p.partNumber);
          if (numbers.some((n, i) => n !== i + 1))
            throw new Error(`parts out of order: ${numbers.join(",")}`);
          const sizes = numbers.map((n) => uploaded.get(n)?.length ?? -1);
          const head = sizes.slice(0, -1);
          if (head.some((s) => s !== head[0] || s < 5 * 1024 * 1024)) {
            throw new Error(`non-final parts must be equal and at least 5MiB: ${sizes.join(",")}`);
          }
          const all = new Uint8Array(sizes.reduce((a, b) => a + b, 0));
          let at = 0;
          for (const n of numbers) {
            all.set(uploaded.get(n) as Uint8Array, at);
            at += (uploaded.get(n) as Uint8Array).length;
          }
          // Bytes, not text: a gzip table is not valid UTF-8.
          objects.set(key, key.endsWith(".gz") ? all : new TextDecoder().decode(all));
          return {};
        },
        abort: async () => {
          record.aborted = true;
        },
      };
    },
  } as unknown as R2Bucket;
  return { objects, deleted, multipart, bucket };
}

export interface Recorded {
  sql: string;
  params: unknown[];
  via: "batch" | "direct";
}

export interface DocRow {
  namespace: string;
  path: string;
  id?: number;
  title?: string | null;
  body?: string | null;
  type?: string | null;
  status?: string | null;
  tags?: string | null;
  updated_at?: string;
  created_at?: string;
}

type Row = Record<string, unknown>;

export interface FakeD1Options {
  documents?: DocRow[];
  versions?: Row[];
  namespaces?: Array<{ namespace: string; repos?: string }>;
  links?: Row[];
  auditLog?: Row[];
  agents?: Row[];
  // A concurrent writer, run once after the handler's first read of a documents row
  // (not the commit-time `SELECT updated_at`) and before its batch.
  raceAfterPreRead?: (sql: DatabaseSync, target: { namespace: string; path: string }) => void;
  failBatchMatching?: RegExp;
}

export interface FakeD1 {
  sql: DatabaseSync;
  rows: (table: string) => Row[];
  // What was read, apart from `recorded` (what was committed), so "nothing recorded after a refusal" holds.
  reads: Recorded[];
  recorded: Recorded[];
  batches: string[][];
  db: D1Database;
}

export function insertRows(sql: DatabaseSync, table: string, rows: Row[]): void {
  for (const row of rows) {
    const cols = Object.keys(row).filter((c) => row[c] !== undefined);
    sql
      .prepare(
        `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      )
      .run(...(cols.map((c) => row[c]) as Array<string | number | null>));
  }
}

export function fakeD1(opts: FakeD1Options = {}): FakeD1 {
  const sql = migratedDb();
  insertRows(sql, "documents", (opts.documents ?? []) as unknown as Row[]);
  insertRows(sql, "document_versions", opts.versions ?? []);
  insertRows(
    sql,
    "namespaces",
    opts.namespaces ?? [
      { namespace: "capsid", repos: JSON.stringify([{ repo: "owner/repo", label: "primary" }]) },
    ],
  );
  insertRows(sql, "document_links", opts.links ?? []);
  insertRows(sql, "audit_log", opts.auditLog ?? []);
  insertRows(sql, "agents", opts.agents ?? []);

  const inner = d1(sql);
  const reads: Recorded[] = [];
  const recorded: Recorded[] = [];
  const batches: string[][] = [];
  let raced = false;
  const isWrite = (q: string) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q);
  const log = (q: string, params: unknown[]) =>
    (isWrite(q) ? recorded : reads).push({ sql: q, params, via: "direct" });

  const stmt = (q: string, params: unknown[] = []) => {
    const real = inner.prepare(q).bind(...params);
    return {
      sql: q,
      params,
      real,
      bind: (...bound: unknown[]) => stmt(q, bound),
      first: async () => {
        const row = await real.first();
        log(q, params);
        if (
          opts.raceAfterPreRead &&
          !raced &&
          /^\s*SELECT (?!updated_at)[\s\S]+FROM documents\b/i.test(q)
        ) {
          raced = true;
          opts.raceAfterPreRead(sql, { namespace: String(params[0]), path: String(params[1]) });
        }
        return row;
      },
      all: async () => {
        const out = await real.all();
        log(q, params);
        return out;
      },
      run: async () => {
        const out = await real.run();
        log(q, params);
        return out;
      },
    };
  };

  const db = {
    prepare: (q: string) => stmt(q),
    batch: async (list: Array<ReturnType<typeof stmt>>) => {
      batches.push(list.map((s) => s.sql.replace(/\s+/g, " ").trim()));
      if (list.some((s) => opts.failBatchMatching?.test(s.sql)))
        throw new Error("D1_ERROR: database is locked");
      const out = await inner.batch(list.map((s) => s.real));
      for (const s of list) recorded.push({ sql: s.sql, params: s.params, via: "batch" });
      return out;
    },
  } as unknown as D1Database;
  const rows = (table: string) =>
    sql
      .prepare(`SELECT * FROM ${table} ORDER BY rowid`)
      .all()
      .map((r) => ({ ...r }));
  return { sql, rows, reads, recorded, batches, db };
}

type RouteSpec = {
  status?: number;
  body?: unknown;
  text?: string;
  contentType?: string;
  headers?: Record<string, string>;
};
// A function route also gets the query, which routing ignores.
export type Route = RouteSpec | ((requestBody: unknown, search: URLSearchParams) => RouteSpec);

export interface FetchCall {
  method: string;
  path: string;
  body: unknown;
  search: string;
}

// Routes calls by "METHOD pathname" to a canned response and records every call.
export async function withFetch(
  routes: Record<string, Route>,
  fn: (calls: FetchCall[]) => Promise<void> | void,
): Promise<void> {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const parsed = new URL(url);
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, path: parsed.pathname, body, search: parsed.search });
    const route = routes[`${method} ${parsed.pathname}`];
    if (!route) return new Response(`no route for ${method} ${parsed.pathname}`, { status: 500 });
    const spec = typeof route === "function" ? route(body, parsed.searchParams) : route;
    const payload =
      spec.text !== undefined
        ? spec.text
        : spec.body === undefined
          ? ""
          : JSON.stringify(spec.body);
    const typeHeader = spec.contentType
      ? { "Content-Type": spec.contentType }
      : spec.text !== undefined || spec.body === undefined
        ? undefined
        : { "Content-Type": "application/json" };
    const headers = spec.headers ? { ...typeHeader, ...spec.headers } : typeHeader;
    // The Response constructor throws on a 204/205/304 with a body.
    const status = spec.status ?? 200;
    const bodyless = status === 204 || status === 205 || status === 304;
    return new Response(bodyless ? null : payload, { status, headers });
  }) as typeof fetch;
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

// An Env with only the given bindings plus site-runtime's two Durable Objects (src/index.ts).
export function fakeEnv(parts: Record<string, unknown>): never {
  return { RATE_LIMITER: fakeRateLimiter(), TOOL_CALL_LOG: fakeToolCallLog(), ...parts } as never;
}

// Each namespace mapped to its repos, with a GitHub token cached.
export function repoEnv(
  map: Record<string, unknown[]>,
  parts: Record<string, unknown> = {},
): never {
  const namespaces = Object.entries(map).map(([namespace, repos]) => ({
    namespace,
    repos: JSON.stringify(repos),
  }));
  return fakeEnv({
    DB: fakeD1({ namespaces }).db,
    APP_KV: fakeKv({ seedToken: true }).kv,
    ...parts,
  });
}

// A GitHub contents API file.
export const fileBody = (content: string, sha = "file-sha") => ({
  type: "file",
  encoding: "base64",
  content: Buffer.from(content, "utf8").toString("base64"),
  size: content.length,
  sha,
});

// Counts each key against its first rule; `spent` starts keys at a count.
export function fakeRateLimiter(
  options: { spent?: Record<string, number>; failing?: boolean } = {},
) {
  const used = new Map(Object.entries(options.spent ?? {}));
  return {
    idFromName: (name: string) => name,
    get: (key: string) => ({
      peek: async (rules: Array<{ limit: number; windowSeconds: number }>) => {
        if (options.failing) throw new Error("the rate limiter is unreachable");
        const [rule] = rules;
        const count = used.get(key) ?? 0;
        return {
          ok: count < rule.limit,
          used: count,
          limit: rule.limit,
          retryAfterSeconds: count < rule.limit ? 0 : rule.windowSeconds,
          window: rule.windowSeconds,
        };
      },
      hit: async (rules: Array<{ limit: number; windowSeconds: number }>) => {
        if (options.failing) throw new Error("the rate limiter is unreachable");
        const [rule] = rules;
        const count = used.get(key) ?? 0;
        if (count >= rule.limit)
          return {
            ok: false,
            used: count,
            limit: rule.limit,
            retryAfterSeconds: rule.windowSeconds,
            window: rule.windowSeconds,
          };
        used.set(key, count + 1);
        return {
          ok: true,
          used: count + 1,
          limit: rule.limit,
          retryAfterSeconds: 0,
          window: rule.windowSeconds,
        };
      },
    }),
  };
}

const fakeToolCallLog = () => ({
  idFromName: (name: string) => name,
  get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
});

// An in-memory FindingMemory: each write is guarded on the state it was read in, as the D1 statements are.
interface FakeFindingMemory {
  memory: FindingMemory;
  rows: Map<string, FindingRow>;
  writes: string[];
}

export function fakeFindingMemory(seed: FindingRow[] = []): FakeFindingMemory {
  const rows = new Map(seed.map((r) => [r.fingerprint, { ...r }]));
  const writes: string[] = [];
  const guarded = (row: FindingRow) => {
    const cur = rows.get(row.fingerprint);
    return cur && cur.state === row.state ? cur : null;
  };
  const memory: FindingMemory = {
    async load(fingerprints) {
      const out = new Map<string, FindingRow>();
      for (const fp of fingerprints) {
        const row = rows.get(fp);
        if (row) out.set(fp, { ...row });
      }
      for (const row of rows.values())
        if (row.state !== "cleared") out.set(row.fingerprint, { ...row });
      return out;
    },
    async insert(f, now) {
      if (rows.has(f.fingerprint)) return false;
      const iso = now.toISOString();
      rows.set(f.fingerprint, {
        fingerprint: f.fingerprint,
        namespace: f.namespace,
        title: f.title,
        state: "open",
        first_seen_at: iso,
        last_seen_at: iso,
        seen_count: 1,
        cleared_at: null,
        reopen_after: null,
        evidence: appendEvidence(f.fingerprint, null, f, now),
        updated_at: iso,
      });
      writes.push(`insert:${f.fingerprint}`);
      return true;
    },
    async sight(row, f, now) {
      const cur = guarded(row);
      if (!cur) return false;
      Object.assign(cur, {
        title: f.title,
        seen_count: cur.seen_count + 1,
        last_seen_at: now.toISOString(),
        evidence: appendEvidence(row.fingerprint, row.evidence, f, now),
        updated_at: now.toISOString(),
      });
      writes.push(`sight:${row.fingerprint}`);
      return true;
    },
    async open(row, f, now) {
      const cur = guarded(row);
      if (!cur) return false;
      Object.assign(cur, {
        state: "open",
        title: f.title,
        namespace: f.namespace,
        cleared_at: null,
        reopen_after: null,
        seen_count: cur.seen_count + 1,
        last_seen_at: now.toISOString(),
        evidence: appendEvidence(row.fingerprint, row.evidence, f, now),
        updated_at: now.toISOString(),
      });
      writes.push(`open:${row.fingerprint}`);
      return true;
    },
    async clear(row, now) {
      const cur = guarded(row);
      if (!cur) return false;
      Object.assign(cur, {
        state: "cleared",
        cleared_at: now.toISOString(),
        reopen_after: new Date(now.getTime() + REOPEN_QUIET_MS).toISOString(),
        updated_at: now.toISOString(),
      });
      writes.push(`clear:${row.fingerprint}`);
      return true;
    },
  };
  return { memory, rows, writes };
}

/** Runs `run` with console.error captured; the lines logged are returned beside its result. */
export async function captureErrors<T>(
  run: () => T | Promise<T>,
): Promise<{ result: T; errors: string[] }> {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
  try {
    return { result: await run(), errors };
  } finally {
    console.error = original;
  }
}

/** The feed a handler returns in place of the live read. */
export const FEED: OpsFeedData = {
  snapshot: null,
  scheduled: { tasks: [], error: null },
  live: {
    generated: "2026-09-28T12:00:00.000Z",
    store: { size_bytes: null, cap_bytes: 10 * 1024 ** 3 },
    inbox: { generated: "2026-09-28T12:00:00.000Z", count: 0, severity: "none", apps: [] },
    findings: [],
    agents: [],
    sites: [],
    packages: [],
    namespaces: [{ name: "sample" }],
  },
  refresh_allowed_at: null,
  cloudflare_configured: false,
};
