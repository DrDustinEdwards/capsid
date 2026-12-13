import {
  REOPEN_QUIET_MS,
  appendEvidence,
  type FindingMemory,
  type FindingRow,
} from "../src/watcher-findings.ts";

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
        first_seen_at: now.toISOString(),
        seen_count: 1,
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
