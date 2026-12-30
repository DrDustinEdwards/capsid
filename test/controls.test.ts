import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { adminAgentForEmail, type Agent } from "../src/agents.ts";
import { changes } from "./portal-actions-fixtures.ts";
import { performControl, previewControl } from "../src/controls.ts";
import { PORTAL_ACTIONS } from "../src/ops-types/portal.ts";
import { buildAdminServer } from "../src/server.ts";
import { fakeD1, fakeEnv, fakeKv, insertRows } from "./fakes.ts";

const EMAIL = "admin@example.com";
const ACTOR = `access:${EMAIL}`;

interface ToolResult {
  isError?: boolean;
  content: Array<{ text: string }>;
}

function world() {
  const d1 = fakeD1({
    agents: [
      {
        id: "agent_driver000001",
        name: "sample-driver",
        kind: "driver",
        key_hash: "f".repeat(64),
        scopes: JSON.stringify({
          namespaces: ["sample"],
          repos: "*",
          tools: "*",
          grants: ["read"],
          flags: {},
        }),
        created_by: "github:sample",
        created_at: "2026-09-01 00:00:00",
        revoked_at: null,
        last_seen: null,
      },
      {
        id: "agent_driver000000",
        name: "sample-old",
        kind: "driver",
        key_hash: "e".repeat(64),
        scopes: "{}",
        created_by: "github:sample",
        created_at: "2026-08-01 00:00:00",
        revoked_at: "2026-08-02 00:00:00",
        archived_at: "2026-08-09 00:00:00",
        last_seen: null,
      },
    ],
  });
  const kv = fakeKv({});
  const env = fakeEnv({
    DB: d1.db,
    APP_KV: kv.kv,
    COOKIE_ENCRYPTION_KEY: "test-cookie-key",
    IMPROVE_SCORE_SECRET: "s",
  });
  return { d1, kv, env };
}

async function connect(env: never, caller: Agent) {
  const server = buildAdminServer(env, caller);
  const client = new Client({ name: "controls-tool", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    call: (args: Record<string, unknown>) =>
      client.callTool({
        name: "capsid_admin_run_controls",
        arguments: args,
      }) as Promise<ToolResult>,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

const parse = (r: ToolResult) => JSON.parse(r.content[0].text) as Record<string, unknown>;
const admin = (email = EMAIL) => adminAgentForEmail(email);
const auditRows = (d1: ReturnType<typeof fakeD1>) =>
  d1.recorded
    .filter((r) => /INSERT INTO audit_log/.test(r.sql))
    .map((r) => ({
      actor: r.params[0] as string,
      action: r.params[1] as string,
      params: JSON.parse(String(r.params[4])) as Record<string, unknown>,
    }));

const REVOKE = { control: "revoke_agent", params: { name: "sample-driver" } };

test("the tool's list names every Portal action, and only those", async () => {
  const { env } = world();
  const { call, close } = await connect(env, admin());
  try {
    const listed = parse(await call({ action: "list" })).controls as Array<{
      control: string;
      params: string[];
    }>;
    assert.deepEqual(listed.map((c) => c.control).sort(), [...PORTAL_ACTIONS].sort());
    assert.deepEqual(listed.find((c) => c.control === "pr_close")?.params, [
      "namespace",
      "repo",
      "number",
      "reason",
    ]);
  } finally {
    await close();
  }
});

test("preview writes nothing and describes the change; perform runs exactly it, once, and names the admin and the surface", async () => {
  const { env, d1, kv } = world();
  const { call, close } = await connect(env, admin());
  try {
    const previewed = await call({ action: "preview", ...REVOKE });
    assert.equal(previewed.isError, undefined, previewed.content[0].text);
    const plan = parse(previewed) as {
      token: string;
      changes: string[];
      audit: string[];
      expires_at: string;
    };
    assert.ok(plan.token.length > 40 && plan.changes.length > 0);
    assert.ok(
      plan.audit.some((line) => line.startsWith("control-revoke_agent by ")),
      `the plan names ${plan.audit.join(" | ")}, not the chat row`,
    );
    assert.deepEqual(d1.recorded, [], "a preview wrote to D1");
    assert.deepEqual(kv.puts, [], "a preview wrote to KV");

    const done = await call({ action: "perform", token: plan.token });
    assert.equal(done.isError, undefined, done.content[0].text);
    assert.equal(parse(done).action, "revoke_agent");
    assert.ok(d1.rows("agents")[0].revoked_at, "the agent was not revoked");

    const rows = auditRows(d1);
    assert.ok(
      rows.some((r) => r.action === "agent-revoked" && r.actor === ACTOR),
      JSON.stringify(rows.map((r) => [r.action, r.actor])),
    );
    const click = rows.find((r) => r.action === "control-revoke_agent");
    assert.equal(click?.actor, ACTOR);
    assert.equal(click?.params.surface, "chat");
  } finally {
    await close();
  }
});

test("PLANT: a confirmation is spent by its first perform, whichever surface runs it, and a second is refused and writes nothing", async () => {
  const { env, d1, kv } = world();
  const { call, close } = await connect(env, admin());
  try {
    const { token } = parse(await call({ action: "preview", ...REVOKE })) as { token: string };
    assert.equal((await call({ action: "perform", token })).isError, undefined);
    const rowsAfterFirst = changes(d1).length;
    const again = await call({ action: "perform", token });
    assert.equal(again.isError, true);
    assert.match(again.content[0].text, /already used/);
    assert.equal(changes(d1).length, rowsAfterFirst, "a replayed confirmation wrote a row");

    // A fresh agent to revoke, so the second preview has something to do.
    d1.sql.exec("UPDATE agents SET revoked_at = NULL");
    const portal = await previewControl(
      env,
      EMAIL,
      "revoke_agent",
      REVOKE.params,
      new Date(),
      "portal",
    );
    assert.equal(portal.ok, true);
    if (!portal.ok) return;
    const viaChat = await call({ action: "perform", token: portal.preview.token });
    assert.equal(viaChat.isError, undefined, viaChat.content[0].text);
    const viaPortal = await performControl(
      env,
      EMAIL,
      portal.preview.token,
      "203.0.113.9",
      new Date(),
      "portal",
    );
    assert.deepEqual([viaPortal.ok, viaPortal.ok ? 0 : viaPortal.status], [false, 409]);

    // Two performs at once, with KV slow enough that both would read an unspent nonce there: D1's primary key lets one through.
    const get = kv.kv.get.bind(kv.kv) as (key: string) => Promise<string | null>;
    kv.kv.get = (async (key: string) => {
      const value = await get(key);
      await new Promise((r) => setTimeout(r, 50));
      return value;
    }) as never;
    d1.sql.exec("UPDATE agents SET revoked_at = NULL");
    const { token: raced } = parse(await call({ action: "preview", ...REVOKE })) as {
      token: string;
    };
    const both = await Promise.all(
      (["portal", "chat"] as const).map((surface) =>
        performControl(env, EMAIL, raced, null, new Date(), surface),
      ),
    );
    // Either may win.
    assert.deepEqual(both.map((r) => (r.ok ? 200 : r.status)).sort(), [200, 409]);
  } finally {
    await close();
  }
});

test("a token is for the administrator it was issued to, and expires", async () => {
  const { env } = world();
  const a = await connect(env, admin(EMAIL));
  const b = await connect(env, admin("other-admin@example.com"));
  try {
    const { token } = parse(await a.call({ action: "preview", ...REVOKE })) as { token: string };
    const other = await b.call({ action: "perform", token });
    assert.equal(other.isError, true);
    assert.match(other.content[0].text, /issued for another email/);

    const stale = await performControl(
      env,
      EMAIL,
      token,
      null,
      new Date(Date.now() + 6 * 60_000 + 1000),
      "chat",
    );
    assert.deepEqual([stale.ok, stale.ok ? 0 : stale.status], [false, 410]);
  } finally {
    await a.close();
    await b.close();
  }
});

test("a close without a reason, or a Portal-only control from chat, is refused at preview, with the reason", async () => {
  const { env, d1, kv } = world();
  const { call, close } = await connect(env, admin());
  try {
    const res = await call({
      action: "preview",
      control: "pr_close",
      params: { namespace: "sample", number: "41" },
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /needs a reason/);
    assert.deepEqual([d1.recorded, kv.puts], [[], []]);
    const stray = await call({
      action: "preview",
      control: "revoke_agent",
      params: { name: "sample-driver", site: "y" },
    });
    assert.equal(stray.isError, true, "a param the control does not take was carried");
    const archived = await call({
      action: "preview",
      control: "revoke_agent",
      params: { name: "sample-old" },
    });
    assert.match(archived.content[0].text, /revoked at 2026-08-02 00:00:00 and archived at/);
    // Chat cannot set a site key or activate an agent: both take a Portal click.
    for (const [control, params] of [
      ["site_key_rotate", { namespace: "sample" }],
      ["activate_agent", { name: "sample-driver" }],
    ] as const) {
      const chat = await call({ action: "preview", control, params });
      assert.equal(chat.isError, true, `${control} was previewed from chat`);
      assert.match(chat.content[0].text, /runs only from a click in the Portal/);
    }
    // Nor can it say where a site's operator token is sent: a new row or an edit takes operator only from the Portal.
    const operator = JSON.stringify({ path: "/api/operator", auth_var: "SAMPLE_OPERATOR_TOKEN" });
    for (const [control, params] of [
      ["site_add", { namespace: "sample-two", origin: "https://elsewhere.example", operator }],
      [
        "site_edit",
        { namespace: "sample", origin: "https://sample.example", revision: "1", operator },
      ],
    ] as const) {
      const chat = await call({ action: "preview", control, params });
      assert.equal(chat.isError, true, `${control} set an operator from chat`);
      assert.match(chat.content[0].text, /operator configuration only from the Portal/);
    }
    // Nor point such a site's health at another host: that answer picks which repairs run. A path on its own
    // origin, the stored URL unchanged, and the Portal all pass.
    insertRows(d1.sql, "ops_sites", [
      {
        namespace: "sample",
        name: "Sample",
        origin: "https://sample.example",
        health_path: "https://status.sample.example/health",
        platform: "cloudflare",
        operator: JSON.stringify({ path: "/api/operator", auth_var: "SAMPLE_OPERATOR_TOKEN" }),
        revision: 1,
      },
    ]);
    const edit = (over: Record<string, string>) => ({
      namespace: "sample",
      name: "Sample",
      origin: "https://sample.example",
      platform: "cloudflare",
      revision: "1",
      ...over,
    });
    const elsewhere = edit({ health_path: "https://elsewhere.example/health" });
    const pointed = await call({ action: "preview", control: "site_edit", params: elsewhere });
    assert.equal(pointed.isError, true, "chat pointed an operator site's health at another host");
    assert.match(
      pointed.content[0].text,
      /health path on another host is set only from the Portal/,
    );
    for (const params of [
      edit({ health_path: "/health" }),
      edit({ name: "Renamed", health_path: "https://status.sample.example/health" }),
      { ...elsewhere, operator: "none" },
    ]) {
      const ok = await call({ action: "preview", control: "site_edit", params });
      assert.equal(ok.isError, undefined, ok.content[0].text);
    }
    const clicked = await previewControl(env, EMAIL, "site_edit", elsewhere, new Date(), "portal");
    assert.equal(clicked.ok, true);
    assert.deepEqual([d1.recorded, kv.puts], [[], []]);
  } finally {
    await close();
  }
});

// A driver is refused every admin tool in test/admin-only.test.ts. An operator key is refused here too,
// though it is the admin: a control needs the administrator signed in through Access.
test("PLANT: an operator key is refused every control action, and changes nothing", async () => {
  const { env, d1, kv } = world();
  const { call, close } = await connect(env, { ...admin(), actor: "opkey:0123456789ab" });
  try {
    for (const args of [
      { action: "list" },
      { action: "preview", ...REVOKE },
      { action: "perform", token: "x.y" },
    ]) {
      const res = await call(args);
      assert.equal(res.isError, true, `an operator key ran ${args.action}: ${res.content[0].text}`);
    }
  } finally {
    await close();
  }
  assert.deepEqual([d1.recorded, kv.puts], [[], []], "a refused caller changed something");
});
