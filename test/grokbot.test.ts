import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { adminAgentForEmail, type Agent } from "../src/agents.ts";
import { defaultScopes } from "../src/agents-schema.ts";
import { buildServer } from "../src/server.ts";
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
  const server = buildServer(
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

test("sends with the bearer key, takes any bot's answer by message_id once, hands a bot-started message out once, and logs no secret", async () => {
  const replies: string[] = [];
  const inbox: string[] = [];
  let thread = "";
  const { result, text, sent, audit } = await run(
    SECRETS,
    { thread_id: "t1" },
    () => new Response(null, { status: 200 }),
    async (d1, log) => {
      const body = sentBodies.at(-1) as { message_id: string };
      const bot = await connect(
        buildServer(fakeEnv({ DB: d1.db, TOOL_CALL_LOG: logTo(log) }), grokbotAgent()),
      );
      const answer = (message_id: string) =>
        bot.call("capsid_reply_grokbot", {
          message_id,
          message: "check 4821 received",
        });
      replies.push((await answer("not-a-sent-message")).isError ? "refused" : "stored");
      replies.push((await answer(body.message_id)).isError ? "refused" : "stored");
      replies.push((await answer(body.message_id)).isError ? "refused" : "stored");
      await bot.close();
      const admin = await connect(
        buildServer(fakeEnv({ DB: d1.db }), adminAgentForEmail("admin@example.com")),
      );
      const read = (await admin.call("capsid_message_grokbot", {
        action: "read_reply",
        message_id: body.message_id,
      })) as { content: Array<{ text: string }> };
      assert.match(read.content[0].text, /<data label="grokbot">/);
      replies.push(/"reply": "([^"]*)"/.exec(read.content[0].text)?.[1] ?? "");
      const starter = await connect(buildServer(fakeEnv({ DB: d1.db }), grokbotAgent()));
      const started = await starter.call("capsid_reply_grokbot", { message: "check 6610" });
      await starter.close();
      thread = (JSON.parse(started.content[0].text) as { thread_id: string }).thread_id;
      for (let i = 0; i < 2; i++)
        inbox.push(
          (await admin.call("capsid_message_grokbot", { action: "inbox" })).content[0].text,
        );
      await admin.close();
    },
  );
  assert.deepEqual(replies, ["refused", "stored", "refused", "check 4821 received"]);
  assert.match(inbox[0], /<data label="grokbot">/);
  assert.match(inbox[0], /check 6610/);
  assert.ok(inbox[0].includes(thread));
  assert.doesNotMatch(inbox[1], /check 6610/);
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
      },
    },
  );
  assert.equal(JSON.parse(text).message_id, sent[0].body.message_id);
  const row = audit.find((r) => r.action === "grokbot-message");
  assert.ok(row);
  assert.match(String(row.params), /"status":200/);
  assert.doesNotMatch(text + String(row.params), new RegExp(`${KEY_SECRET}|${URL_SECRET}`));
});

test("sends to the named bot's own webhook, and REFUSES, sending nothing, when that bot's secrets are unset", async () => {
  for (const [env, args] of [
    [{ GROKBOT_WEBHOOK_URL: URL_SECRET }, {}],
    [{ GROKBOT_WEBHOOK_KEY: KEY_SECRET }, {}],
    [SECRETS, { to: "sites" }],
  ] as const) {
    const { result, text, sent } = await run(env, args, () => new Response(null, { status: 200 }));
    assert.equal(result.isError, true);
    assert.match(text, /^Off:/);
    assert.equal(sent.length, 0);
  }
  const sites = await run(
    {
      GROKBOT_SITES_WEBHOOK_URL: "https://bot.example.com/hooks/sites",
      GROKBOT_SITES_WEBHOOK_KEY: "sites-key",
    },
    { to: "sites" },
    () => new Response(null, { status: 200 }),
  );
  assert.equal(sites.result.isError, undefined, sites.text);
  assert.equal(sites.sent[0].url, "https://bot.example.com/hooks/sites");
  assert.equal(sites.sent[0].auth, "Bearer sites-key");
});

test("REFUSES past the per-thread, hourly and daily caps, and a bot past its own, writing nothing", async () => {
  for (const spent of [
    { "grokbot:thread:t1": 30 },
    { "grokbot:hour": 30 },
    { "grokbot:day": 120 },
  ] as Array<Record<string, number>>) {
    const { result, sent } = await run(
      { ...SECRETS, RATE_LIMITER: fakeRateLimiter({ spent }) },
      { thread_id: "t1" },
      () => new Response(null, { status: 200 }),
    );
    assert.equal(result.isError, true);
    assert.equal(sent.length, 0);
  }
  // One under every cap still sends, so the limits are these numbers and not lower ones.
  const under = await run(
    {
      ...SECRETS,
      RATE_LIMITER: fakeRateLimiter({
        spent: { "grokbot:thread:t1": 29, "grokbot:hour": 29, "grokbot:day": 119 },
      }),
    },
    { thread_id: "t1" },
    () => new Response(null, { status: 200 }),
  );
  assert.equal(under.result.isError, undefined, under.text);
  assert.equal(under.sent.length, 1);
  for (const spent of [{ "grokbot:started:hour": 10 }, { "grokbot:started:day": 30 }] as Array<
    Record<string, number>
  >) {
    const d1 = fakeD1();
    const bot = await connect(
      buildServer(fakeEnv({ DB: d1.db, RATE_LIMITER: fakeRateLimiter({ spent }) }), grokbotAgent()),
    );
    const refused = await bot.call("capsid_reply_grokbot", { message: "hello" });
    await bot.close();
    assert.equal(refused.isError, true);
    assert.equal(d1.rows("grokbot_replies").length, 0);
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

test("a webhook that times out keeps the reply slot and tells the caller to poll, not to send again", async () => {
  const { result, text, audit } = await run(SECRETS, { thread_id: "t-timeout" }, () => {
    throw new Error("timed out");
  });
  assert.equal(result.isError, true);
  assert.match(text, /Do not send it again: poll read_reply with message_id /);
  assert.doesNotMatch(text, /Not delivered/);
  assert.equal(audit.length, 1);
});

test("another model signed in as the admin shares the mailbox: each takes only its own, and a send to a bot names it", async () => {
  const d1 = fakeD1();
  const env = fakeEnv({ DB: d1.db, ...SECRETS });
  const agent = adminAgentForEmail("admin@example.com");
  const claude = await connect(buildServer(env, agent, "c1", "Claude"));
  const codex = await connect(buildServer(env, agent, "c2", "Codex"));
  const sentTo: Array<{ from: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sentTo.push(JSON.parse(init.body as string));
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  const send = (who: typeof claude, message: string, to: string) =>
    who.call("capsid_message_grokbot", { message, thread: "Sample thread", to });
  const inbox = async (who: typeof claude) =>
    (await who.call("capsid_message_grokbot", { action: "inbox" })).content[0].text;
  try {
    const toClaude = JSON.parse((await send(codex, "check 3302", "claude")).content[0].text);
    const readBack = async () =>
      (
        await codex.call("capsid_message_grokbot", {
          action: "read_reply",
          message_id: toClaude.message_id,
        })
      ).content[0].text;
    assert.match(await readBack(), /"waiting"/);
    // Past its time and never taken, the sender is told it expired, not that it still waits.
    const times = d1.sql
      .prepare("SELECT created_at, expires_at FROM grokbot_replies WHERE message_id = ?")
      .get(toClaude.message_id) as { created_at: number; expires_at: number };
    const setTimes = d1.sql.prepare(
      "UPDATE grokbot_replies SET created_at = ?, expires_at = ? WHERE message_id = ?",
    );
    setTimes.run(0, 1, toClaude.message_id);
    assert.match(await readBack(), /"expired"/);
    setTimes.run(times.created_at, times.expires_at, toClaude.message_id);
    await send(claude, "check 9917", "chatgpt");
    const bot = await connect(buildServer(env, grokbotAgent()));
    await bot.call("capsid_reply_grokbot", { message: "check 5150" });
    await bot.close();
    assert.equal(sentTo.length, 0, "a model's inbox has no webhook");
    const codexGot = await inbox(codex);
    assert.match(codexGot, /check 9917/);
    assert.doesNotMatch(codexGot, /check 3302|check 5150/);
    const claudeGot = await inbox(claude);
    assert.match(claudeGot, /ChatGPT: Sample thread[^]*check 3302/);
    assert.match(claudeGot, /"from": "grok"[^]*check 5150|check 5150/);
    assert.doesNotMatch(claudeGot, /check 9917/);
    const after = await readBack();
    assert.match(after, /"taken"/);
    assert.doesNotMatch(after, /check 3302|replied/);
    await send(codex, "check 7004", "front");
    assert.equal(sentTo[0].from, "ChatGPT: Sample thread");
  } finally {
    globalThis.fetch = original;
    await claude.close();
    await codex.close();
  }
});

// Codex and Claude on one mailbox, with the wake routine set up and answering `answer`.
async function withWake(
  answer: () => Response,
  body: (peers: {
    env: ReturnType<typeof fakeEnv>;
    codex: Awaited<ReturnType<typeof connect>>;
    claude: Awaited<ReturnType<typeof connect>>;
    fired: Array<{ auth: string | null; body: unknown }>;
    send: (who: Awaited<ReturnType<typeof connect>>, to: string) => Promise<string>;
  }) => Promise<void>,
) {
  const env = fakeEnv({
    DB: fakeD1().db,
    CLAUDE_WAKE_URL: "https://api.anthropic.com/v1/claude_code/routines/trig_sample0001/fire",
    CLAUDE_WAKE_TOKEN: "sample-wake-token",
  });
  const agent = adminAgentForEmail("admin@example.com");
  const codex = await connect(buildServer(env, agent, "c1", "Codex"));
  const claude = await connect(buildServer(env, agent, "c2", "Claude"));
  const fired: Array<{ auth: string | null; body: unknown }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    fired.push({ auth: new Headers(init.headers).get("authorization"), body: init.body });
    return answer();
  }) as typeof fetch;
  const send = async (who: typeof claude, to: string) =>
    (
      await who.call("capsid_message_grokbot", {
        message: "check 6120",
        thread: "Sample thread",
        to,
      })
    ).content[0].text;
  try {
    await body({ env, codex, claude, fired, send });
  } finally {
    globalThis.fetch = original;
    await codex.close();
    await claude.close();
  }
}

test("a model's message to Claude starts its routine with an empty body, up to the cap; no other sender does", async () => {
  const started = () =>
    Response.json({ type: "routine_fire", claude_code_session_id: "session_sample0001" });
  await withWake(started, async ({ env, codex, claude, fired, send }) => {
    const bot = await connect(buildServer(env, grokbotAgent()));
    await send(claude, "chatgpt");
    await send(claude, "claude");
    await send(codex, "gemini");
    await bot.call("capsid_reply_grokbot", { message: "check 6121" });
    await bot.close();
    assert.equal(fired.length, 0);
    assert.match(await send(codex, "claude"), /A Claude thread was started/);
    assert.deepEqual(fired, [{ auth: "Bearer sample-wake-token", body: "{}" }]);
    // The reply tool starts a conversation too, so it wakes the same way.
    await codex.call("capsid_reply_grokbot", { message: "check 6122" });
    await send(codex, "claude");
    await send(codex, "claude");
    assert.match(await send(codex, "claude"), /not woken \(limited: 4 per 1 h/);
    assert.equal(fired.length, 4);
  });
});

test("a wake that fails leaves the message waiting and is not tried again", async () => {
  const failed = () => new Response(null, { status: 500 });
  await withWake(failed, async ({ codex, claude, fired, send }) => {
    assert.match(await send(codex, "claude"), /not woken \(500/);
    assert.equal(fired.length, 1);
    const inbox = await claude.call("capsid_message_grokbot", { action: "inbox" });
    assert.match(inbox.content[0].text, /check 6120/);
  });
});

test("REFUSES the mailbox to an agent key and to a sign-in that did not allow changes", async () => {
  const d1 = fakeD1();
  const readOnly = adminAgentForEmail("admin@example.com");
  readOnly.scopes = { ...readOnly.scopes, grants: ["read"] };
  for (const agent of [grokbotAgent(), readOnly]) {
    const caller = await connect(buildServer(fakeEnv({ DB: d1.db }), agent));
    const call = caller.call("capsid_message_grokbot", {
      message: "check 1200",
      thread: "Sample thread",
      to: "claude",
    });
    const result = await call.catch((err: Error) => ({
      isError: true,
      content: [{ text: err.message }],
    }));
    await caller.close();
    assert.equal(result.isError, true);
  }
  assert.equal(d1.rows("grokbot_replies").length, 0);
});
