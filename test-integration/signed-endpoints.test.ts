import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_REPORT_BYTES } from "../src/signed-requests";
import { OFFACCOUNT_REPORT_KEY, OFFACCOUNT_REPORT_PATH, OFFACCOUNT_SITES } from "../src/offaccount";
import { env } from "cloudflare:test";
import { hmacSha256Hex } from "@dustinedwards/site-runtime/encoding";

// /backup/credential is a write path not behind OAuth. The real D1 proves SQLite accepts the replay cache's INSERT ... ON CONFLICT
// DO NOTHING RETURNING and that the conflict conflicts; the key is derived as the Worker derives it, so no stub verifies.

const ROOT = "integration-root-secret-not-a-real-one";

// A key derivation is a contract with other repos (scripts/derive-backup-key.mjs), so a changed context string fails here.
const backupKey = () => hmacSha256Hex(ROOT, "capsid-backup-credential:v1");
const otherKey = () => hmacSha256Hex(ROOT, "capsid-other-credential:v1");

// Reads X-Backup-Timestamp and X-Backup-Signature, not the X-Improve-* pair, so a captured improve request cannot
// be replayed at the backup mint.
async function backupPost(key: string, body: unknown, path = "/backup/credential") {
  const text = JSON.stringify(body);
  const ts = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const signature = await hmacSha256Hex(key, `${ts}.${path}.${text}`);
  return SELF.fetch(`https://capsid.test${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Backup-Timestamp": ts,
      "X-Backup-Signature": signature,
    },
    body: text,
  });
}

describe("/backup/credential", () => {
  it("refuses a body signed for the report endpoint when it is posted at the credential mint", async () => {
    const text = JSON.stringify({ jti: crypto.randomUUID() });
    const ts = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const signature = await hmacSha256Hex(
      await backupKey(),
      `${ts}.${OFFACCOUNT_REPORT_PATH}.${text}`,
    );
    const response = await SELF.fetch("https://capsid.test/backup/credential", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Backup-Timestamp": ts,
        "X-Backup-Signature": signature,
      },
      body: text,
    });
    expect(response.status).toBe(401);
  });

  it("refuses a request signed with another key derived from the same root", async () => {
    const response = await backupPost(await otherKey(), { jti: crypto.randomUUID() });
    expect(response.status).toBe(401);
  });

  it("accepts its own key and fails on configuration", async () => {
    const response = await backupPost(await backupKey(), { jti: crypto.randomUUID() });
    expect(response.status).not.toBe(401);
    expect(await response.text()).toMatch(/not configured|R2_TEMP_CRED/);
  });

  it("refuses an unknown site with 400 before it mints or spends the jti", async () => {
    const jti = crypto.randomUUID();
    const unknown = await backupPost(await backupKey(), { jti, site: "sample" });
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toMatch(/names no known site/);
    // The jti was not claimed: the same jti with a pinned site gets past the replay
    // cache to the configuration failure.
    const known = await backupPost(await backupKey(), { jti, site: "foxing" });
    expect(known.status).not.toBe(401);
    expect(await known.text()).toMatch(/not configured|R2_TEMP_CRED/);
  });

  it("reads its OWN header names, so a request without them is a 400, not a 401", async () => {
    const text = JSON.stringify({ jti: crypto.randomUUID() });
    const ts = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const response = await SELF.fetch("https://capsid.test/backup/credential", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Improve-Timestamp": ts,
        "X-Improve-Signature": await hmacSha256Hex(await backupKey(), `${ts}.${text}`),
      },
      body: text,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/timestamp header/);
  });

  it("refuses an oversized streamed body as a request too large", async () => {
    // No Content-Length, so the size is only discovered by reading.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(MAX_REPORT_BYTES + 1)));
        controller.close();
      },
    });
    const response = await SELF.fetch("https://capsid.test/backup/credential", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(413);
    expect(await response.text()).toBe(`request too large: exceeds ${MAX_REPORT_BYTES} bytes`);
  });
});

// A refused report must leave the stored one alone.
describe("/backup/offaccount-report", () => {
  const sites = Object.fromEntries(
    OFFACCOUNT_SITES.map((s) => [
      s,
      {
        newest: "2026-11-05T09-00-48-001Z",
        bytes: 10,
        recent_bytes: [10],
        weekly: null,
        monthly: null,
      },
    ]),
  );
  it("stores a signed report once, and refuses another key and a replay", async () => {
    const jti = crypto.randomUUID();
    expect(
      (await backupPost(await otherKey(), { jti, sites }, OFFACCOUNT_REPORT_PATH)).status,
    ).toBe(401);
    expect(await env.APP_KV.get(OFFACCOUNT_REPORT_KEY)).toBeNull();
    expect(
      (await backupPost(await backupKey(), { jti, sites }, OFFACCOUNT_REPORT_PATH)).status,
    ).toBe(204);
    const stored = await env.APP_KV.get<{ received_at: string; sites: Record<string, unknown> }>(
      OFFACCOUNT_REPORT_KEY,
      "json",
    );
    expect(stored?.sites).toEqual(sites);
    expect(
      (await backupPost(await backupKey(), { jti, sites }, OFFACCOUNT_REPORT_PATH)).status,
    ).toBe(409);
  });
});
