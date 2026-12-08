import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations");
let image: Uint8Array | undefined;

// Every migration runs once per process, with wrangler's d1_migrations ledger; each call gets a fresh copy.
export function migratedDb(): DatabaseSync {
  if (!image) {
    const built = new DatabaseSync(":memory:");
    built.exec(
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    );
    for (const name of readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      built.exec(readFileSync(join(MIGRATIONS, name), "utf8"));
      built.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
    }
    image = built.serialize();
  }
  const raw = new DatabaseSync(":memory:");
  raw.deserialize(image);
  return raw;
}

type Value = string | number | null | Uint8Array;
// D1 stores a boolean as 0 or 1; node:sqlite refuses one.
const bindable = (params: unknown[]) =>
  params.map((p) => (typeof p === "boolean" ? Number(p) : p)) as Value[];

export function d1(db: DatabaseSync): D1Database {
  const statement = (sql: string, params: unknown[] = []) => {
    const args = bindable(params);
    const returns = /\bRETURNING\b|^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql);
    return {
      bind: (...next: unknown[]) => statement(sql, next),
      first: async () => {
        const row = db.prepare(sql).get(...args);
        return row ? { ...row } : null;
      },
      all: async () => ({
        results: db
          .prepare(sql)
          .all(...args)
          .map((r) => ({ ...r })),
        meta: { changes: 0 },
      }),
      run: async () => exec(),
      exec: () => exec(),
    };
    function exec() {
      const s = db.prepare(sql);
      if (returns) {
        const results = s.all(...args).map((r) => ({ ...r }));
        return { results, meta: { changes: /^\s*SELECT/i.test(sql) ? 0 : results.length } };
      }
      return { results: [], meta: { changes: Number(s.run(...args).changes) } };
    }
  };
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (list: Array<{ exec: () => unknown }>) => {
      db.exec("BEGIN");
      try {
        const out = list.map((st) => st.exec());
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;
}
