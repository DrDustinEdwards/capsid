import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetCapsidDb } from "./reset-db";
import { buildServer } from "../src/server";
import { integrityOf } from "../src/truth-report";
import { capsidStatus } from "../src/status";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { grantAgent } from "../test/grant-agent";

// test/truth-report.test.ts proves which statements the handler issues; this proves
// the document lands in a real D1 and improve_status reads its number back. A fake
// that records SQL cannot tell whether SQLite accepts the upsert, whether the FTS
// triggers fire, or whether ORDER BY path DESC returns the newest date.

async function connect() {
  const server = buildServer(env as never, grantAgent("write", "test:integration"));
  const client = new Client({ name: "truth-report", version: "1.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

async function callLint(client: Client, args: Record<string, unknown>) {
  const result = (await client.callTool({ name: "capsid_lint_namespace", arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  return { isError: result.isError, text: result.content.map((c) => c.text).join("") };
}

// Today's report, for the cases that read or overwrite one.
async function seedReport(): Promise<void> {
  const client = await connect();
  try {
    const result = await callLint(client, { namespace: "capsid", mode: "report" });
    expect(result.isError, result.text).toBeFalsy();
  } finally {
    await client.close();
  }
}

describe("lint mode report", () => {
  beforeEach(async () => {
    await resetCapsidDb();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO namespaces (namespace, repos) VALUES ('capsid', '[]')",
    ).run();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO documents (namespace, path, title, body, type, status)
       VALUES ('capsid', 'a-spec.md', 'A spec', 'nothing points at this', 'spec', 'published')`,
    ).run();
  });

  it("stores a real document, and the FTS index picks it up", async () => {
    const client = await connect();
    try {
      const result = await callLint(client, { namespace: "capsid", mode: "report" });
      expect(result.isError, result.text).toBeFalsy();
      const payload = JSON.parse(result.text) as { stored: string; integrity: number | null };
      expect(payload.stored).toMatch(/^capsid\/reports\/lint-\d{4}-\d{2}-\d{2}\.md$/);

      const path = payload.stored.slice("capsid/".length);
      const stored = await env.DB.prepare(
        "SELECT body, type, status FROM documents WHERE namespace = 'capsid' AND path = ?1",
      )
        .bind(path)
        .first<{ body: string; type: string; status: string }>();
      expect(stored, "report mode returned a path and stored nothing there").toBeTruthy();
      expect(stored!.type).toBe("reference");
      expect(integrityOf(stored!.body)).toBe(payload.integrity);

      const indexed = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM documents_fts WHERE documents_fts MATCH 'integrity'",
      ).first<{ n: number }>();
      expect(indexed?.n).toBeGreaterThan(0);

      const audit = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'lint_report' AND namespace = 'capsid'",
      ).first<{ n: number }>();
      expect(audit?.n).toBe(1);
    } finally {
      await client.close();
    }
  });

  it("PLANT: a second run the same day snapshots the first rather than accumulating", async () => {
    await seedReport();
    const client = await connect();
    try {
      // An overwrite, confirmed as `write` confirms one: refused first, then taken with confirm: true.
      const unconfirmed = await callLint(client, { namespace: "capsid", mode: "report" });
      expect(unconfirmed.isError, "a report overwrote today's report without asking").toBe(true);
      expect(unconfirmed.text).toMatch(/confirmation required/);

      const first = await callLint(client, { namespace: "capsid", mode: "report", confirm: true });
      expect(first.isError).toBeFalsy();

      const reports = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM documents WHERE namespace = 'capsid' AND path LIKE 'reports/lint-%'",
      ).first<{ n: number }>();
      expect(reports?.n, "one document per namespace per day, not one per invocation").toBe(1);

      const versions = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM document_versions WHERE namespace = 'capsid' AND path LIKE 'reports/lint-%'",
      ).first<{ n: number }>();
      expect(
        versions?.n,
        "the prior report must be snapshotted before it is replaced",
      ).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it("improve_status surfaces the latest integrity number for the namespace", async () => {
    await seedReport();
    const status = await capsidStatus(env as never, "capsid");
    const capsid = status.namespaces.find((n) => n.namespace === "capsid");
    expect(capsid, "capsid is on the improve roster and must be in the status report").toBeTruthy();
    expect(
      capsid!.latest_report,
      "no report was surfaced, though one was just written",
    ).toBeTruthy();
    expect(capsid!.latest_report!.path).toMatch(/^capsid\/reports\/lint-\d{4}-\d{2}-\d{2}\.md$/);
    expect(typeof capsid!.latest_report!.integrity).toBe("number");
  });

  it("PLANT: a namespace with no report reports null, which is not an integrity of zero", async () => {
    const status = await capsidStatus(env as never, "germomics");
    const germomics = status.namespaces.find((n) => n.namespace === "germomics");
    expect(germomics!.latest_report).toBeNull();
  });

  it("the newest DATE wins, not the most recently rewritten document", async () => {
    // improve_status takes ORDER BY path DESC LIMIT 1 because the filename is
    // ISO-dated and sorts lexically. updated_at would give the most recently
    // rewritten report, which is not a newer measurement.
    await seedReport();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO documents (namespace, path, title, body, type, status, updated_at)
       VALUES ('capsid', 'reports/lint-2020-01-01.md', 'Old', 'integrity: 1%', 'reference', 'published', datetime('now'))`,
    ).run();
    const status = await capsidStatus(env as never, "capsid");
    const capsid = status.namespaces.find((n) => n.namespace === "capsid")!;
    expect(capsid.latest_report!.path).not.toContain("2020-01-01");
    expect(capsid.latest_report!.integrity).not.toBe(1);
  });
});
