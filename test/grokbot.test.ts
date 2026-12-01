import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { adminAgentForEmail, type Agent } from "../src/agents.ts";
import { defaultScopes } from "../src/agents-schema.ts";
import { buildAdminServer, buildServer } from "../src/server.ts";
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
  after?: (d1: ReturnType<typeof fakeD1>, logged: string[]) => Promise<void>,
) {
  const d1 = fakeD1();
  const logged: string[] = [];
  env = { TOOL_CALL_LOG: logTo(logged), ...env };
  const server = buildAdminServer(
    fakeEnv({ DB: d1.db, ...env }),
    adminAgentForEmail("admin@example.com"),
  );
  const client = new Client({ name: "grokbot", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const sent: Sent[] = [];
  sentBodies = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const entry = {
      url,
      auth: new Headers(init.headers).get("authorization"),
      body: JSON.parse(init.body as string),
    };
    sent.push(entry);
    sentBodies.push(entry.body);
    return answer();
  }) as typeof fetch;
  try {
    const result = (await client.callTool({
      name: "capsid_message_grokbot",
      arguments: { message: "check 4821", thread: "Sample thread", ...args },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    await after?.(d1, logged);
    return {
      result,
      text: result.content[0].text,
      sent,
      logged,
      audit: d1.rows("audit_log"),
    };
  } finally {
    globalThis.fetch = original;
    await client.close();
    await server.close();
  }
}

// The Grok Bot's own key: write, and this one tool only.
function grokbotAgent(): Agent {
  const scopes = defaultScopes(["capsid"]);
  scopes.tools = ["capsid_reply_grokbot"];
  scopes.grants = ["write"];
  return {
    id: "agent_0123456789ab",
    name: "grokbot",
    kind: "driver",
    actor: "agent:grokbot",
    scopes,
    admin: false,
    row: null,
  };
}

let sentBodies: Array<Record<string, unknown>> = [];

const logTo = (log: string[]) => ({
  idFromName: (name: string) => name,
  get: () => ({
    fetch: async (_url: string, init: RequestInit) => {
      log.push(String(init.body));
      return new Response(null, { status: 204 });
    },
  }),
});

async function connect(server: ReturnType<typeof buildServer>) {
  const client = new Client({ name: "grokbot-peer", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return {
    call: (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args }) as Promise<{
        isError?: boolean;
        content: Array<{ text: string }>;
      }>,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

const SECRETS = {
  GROKBOT_WEBHOOK_URL: URL_SECRET,
  GROKBOT_WEBHOOK_KEY: KEY_SECRET,
};

test("sends with the bearer key and a one-time reply token, takes the bot's answer once, and logs no secret", async () => {
  let token = "";
  const replies: string[] = [];
  const { result, text, sent, audit, logged } = await run(
    SECRETS,
    { thread_id: "t1" },
    () => new Response(null, { status: 200 }),
    async (d1, log) => {
      const body = sentBodies.at(-1) as { message_id: string; reply: { token: string } };
      token = body.reply.token;
      const bot = await connect(
        buildServer(fakeEnv({ DB: d1.db, TOOL_CALL_LOG: logTo(log) }), grokbotAgent()),
      );
      const answer = (t: string) =>
        bot.call("capsid_reply_grokbot", {
          message_id: body.message_id,
          token: t,
          message: "check 4821 received",
        });
      replies.push((await answer("wrong-token")).isError ? "refused" : "stored");
      replies.push((await answer(token)).isError ? "refused" : "stored");
      replies.push((await answer(token)).isError ? "refused" : "stored");
      await bot.close();
      const admin = await connect(
        buildAdminServer(fakeEnv({ DB: d1.db }), adminAgentForEmail("admin@example.com")),
      );
      const read = (await admin.call("capsid_message_grokbot", {
        action: "read_reply",
        message_id: body.message_id,
      })) as { content: Array<{ text: string }> };
      assert.match(read.content[0].text, /<data label="grokbot">/);
      replies.push(/"reply": "([^"]*)"/.exec(read.content[0].text)?.[1] ?? "");
      await admin.close();
    },
  );
  assert.deepEqual(replies, ["refused", "stored", "refused", "check 4821 received"]);
  assert.match(token, /^[0-9a-f-]{72}$/);
  assert.doesNotMatch(logged.join("\n") + JSON.stringify(audit), new RegExp(token));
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
      reply: {
        tool: "capsid_reply_grokbot",
        message_id: sent[0].body.message_id,
        token,
      },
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

test("REFUSES past the per-thread, hourly and daily caps, sending nothing", async () => {
  for (const spent of [
    { "grokbot:thread:t1": 10 },
    { "grokbot:hour": 30 },
    { "grokbot:day": 40 },
  ] as Array<Record<string, number>>) {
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
  let slots = -1;
  const refused = await run(
    SECRETS,
    {},
    () => new Response("bad key", { status: 401 }),
    async (d1) => {
      slots = d1.rows("grokbot_replies").length;
    },
  );
  assert.equal(slots, 0, "a refused send leaves no reply slot");
  assert.equal(refused.result.isError, true);
  assert.match(refused.text, /answered 401/);
  const dropped = await run(SECRETS, {}, () => {
    throw new Error(`fetch to ${URL_SECRET} failed`);
  });
  assert.equal(dropped.result.isError, true);
  assert.equal(dropped.sent.length, 1);
  assert.doesNotMatch(refused.text + dropped.text, new RegExp(`${KEY_SECRET}|${URL_SECRET}`));
});
