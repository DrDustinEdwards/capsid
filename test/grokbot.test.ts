import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { adminAgentForEmail } from "../src/agents.ts";
import { buildAdminServer } from "../src/server.ts";
import { fakeD1, fakeEnv, fakeRateLimiter } from "./fakes.ts";

const URL_SECRET = "https://bot.example.com/hooks/sample-routine";
const KEY_SECRET = "sample-webhook-key";

interface Sent {
  url: string;
  auth: string | null;
  body: Record<string, unknown>;
}

async function run(
  env: Record<string, unknown>,
  args: Record<string, unknown>,
  answer: () => Response | Promise<Response>,
) {
  const d1 = fakeD1();
  const server = buildAdminServer(
    fakeEnv({ DB: d1.db, ...env }),
    adminAgentForEmail("admin@example.com"),
  );
  const client = new Client({ name: "grokbot", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const sent: Sent[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      auth: new Headers(init.headers).get("authorization"),
      body: JSON.parse(init.body as string),
    });
    return answer();
  }) as typeof fetch;
  try {
    const result = (await client.callTool({
      name: "capsid_message_grokbot",
      arguments: { message: "check 4821", thread: "Sample thread", ...args },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    return {
      result,
      text: result.content[0].text,
      sent,
      audit: d1.rows("audit_log"),
    };
  } finally {
    globalThis.fetch = original;
    await client.close();
    await server.close();
  }
}

const SECRETS = {
  GROKBOT_WEBHOOK_URL: URL_SECRET,
  GROKBOT_WEBHOOK_KEY: KEY_SECRET,
};

test("sends the message with the bearer key, returns the ids and audits it", async () => {
  const { result, text, sent, audit } = await run(
    SECRETS,
    { thread_id: "t1" },
    () => new Response(null, { status: 200 }),
  );
  assert.equal(result.isError, undefined, text);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, URL_SECRET);
  assert.equal(sent[0].auth, `Bearer ${KEY_SECRET}`);
  assert.deepEqual(
    { ...sent[0].body, message_id: "", sent_at: "" },
    {
      source: "capsid",
      from: "Claude: Sample thread",
      thread_id: "t1",
      message_id: "",
      sent_at: "",
      message: "check 4821",
    },
  );
  assert.equal(JSON.parse(text).message_id, sent[0].body.message_id);
  const row = audit.find((r) => r.action === "grokbot-message");
  assert.ok(row);
  assert.match(String(row.params), /"status":200/);
  assert.doesNotMatch(text + String(row.params), new RegExp(`${KEY_SECRET}|${URL_SECRET}`));
});

test("REFUSES and sends nothing when either secret is unset", async () => {
  for (const env of [{ GROKBOT_WEBHOOK_URL: URL_SECRET }, { GROKBOT_WEBHOOK_KEY: KEY_SECRET }]) {
    const { result, text, sent } = await run(env, {}, () => new Response(null, { status: 200 }));
    assert.equal(result.isError, true);
    assert.match(text, /^Off:/);
    assert.equal(sent.length, 0);
  }
});

test("REFUSES past the per-thread cap and the hourly cap, sending nothing", async () => {
  for (const spent of [{ "grokbot:thread:t1": 10 }, { "grokbot:hour": 30 }] as Array<
    Record<string, number>
  >) {
    const { result, sent } = await run(
      { ...SECRETS, RATE_LIMITER: fakeRateLimiter({ spent }) },
      { thread_id: "t1" },
      () => new Response(null, { status: 200 }),
    );
    assert.equal(result.isError, true);
    assert.equal(sent.length, 0);
  }
});

test("a refused webhook or a dropped connection is an error that never echoes the URL or key", async () => {
  const refused = await run(SECRETS, {}, () => new Response("bad key", { status: 401 }));
  assert.equal(refused.result.isError, true);
  assert.match(refused.text, /answered 401/);
  const dropped = await run(SECRETS, {}, () => {
    throw new Error(`fetch to ${URL_SECRET} failed`);
  });
  assert.equal(dropped.result.isError, true);
  assert.equal(dropped.sent.length, 1);
  assert.doesNotMatch(refused.text + dropped.text, new RegExp(`${KEY_SECRET}|${URL_SECRET}`));
});
