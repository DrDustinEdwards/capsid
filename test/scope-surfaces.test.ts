import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../src/server.ts";
import { defaultScopes } from "../src/agents-schema.ts";
import { adminAgentForEmail, type Agent } from "../src/agents.ts";
import { fakeD1, fakeEnv, fakeKv } from "./fakes.ts";

const DOCS = [
  { namespace: "capsid", path: "core.md", title: "capsid core", body: "ours", type: "core" },
  { namespace: "foxhound", path: "core.md", title: "foxhound core", body: "SECRET", type: "core" },
  {
    namespace: "capsid",
    path: "prompts/ours.md",
    title: "ours",
    body: "hello {{name}}",
    type: "prompt",
  },
  {
    namespace: "foxhound",
    path: "prompts/theirs.md",
    title: "theirs",
    body: "secret {{name}}",
    type: "prompt",
  },
];

const NAMESPACES = [
  {
    namespace: "capsid",
    repos: JSON.stringify([{ repo: "DrDustinEdwards/capsid", label: "primary" }]),
  },
  {
    namespace: "foxhound",
    repos: JSON.stringify([{ repo: "DrDustinEdwards/foxhound", label: "primary" }]),
  },
];

async function connect(caller: Agent) {
  const d1 = fakeD1({ documents: DOCS, namespaces: NAMESPACES });
  const server = buildServer(
    fakeEnv({ DB: d1.db, APP_KV: fakeKv({ seedToken: true }).kv }),
    caller,
  );
  const client = new Client({ name: "scope-surfaces", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function driver(namespace = "capsid"): Agent {
  const scopes = defaultScopes([namespace]);
  scopes.grants = ["read", "write"];
  return {
    id: "agent_0123456789ab",
    name: `${namespace}-driver`,
    kind: "driver",
    actor: `agent:${namespace}-driver`,
    scopes,
    admin: false,
    row: null,
  };
}

const admin = () => adminAgentForEmail("admin@example.com");

async function tool(caller: Agent, name: string, args: Record<string, unknown>) {
  const { client, close } = await connect(caller);
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  await close();
  return result;
}

test("a driver reads its own namespace by resource URI and not another's", async () => {
  const { client, close } = await connect(driver());
  const own = (await client.readResource({ uri: "capsid://capsid/core.md" })) as {
    contents: Array<{ text: string }>;
  };
  assert.equal(own.contents[0].text, "ours");
  await assert.rejects(
    () => client.readResource({ uri: "capsid://foxhound/core.md" }),
    /not scoped to the 'foxhound' namespace/,
  );
  await close();
});

test("resources/list shows a scoped caller only its namespaces, and the admin every one", async () => {
  const uris = async (caller: Agent) => {
    const { client, close } = await connect(caller);
    const listed = (await client.listResources()) as { resources: Array<{ uri: string }> };
    await close();
    return listed.resources.map((r) => r.uri);
  };
  const scoped = await uris(driver());
  assert.ok(scoped.includes("capsid://capsid/core.md"));
  assert.deepEqual(
    scoped.filter((u) => u.includes("foxhound")),
    [],
  );
  assert.ok((await uris(admin())).includes("capsid://foxhound/core.md"));
});

test("a driver gets its own prompt and not another namespace's", async () => {
  const { client, close } = await connect(driver());
  const own = (await client.getPrompt({
    name: "capsid/prompts/ours",
    arguments: { name: "world" },
  })) as { messages: Array<{ content: { resource: { text: string } } }> };
  assert.match(own.messages[0].content.resource.text, /hello world/);
  await assert.rejects(
    () => client.getPrompt({ name: "foxhound/prompts/theirs", arguments: { name: "x" } }),
    /not scoped to the 'foxhound' namespace/,
  );
  await close();
});

test("prompts/list shows only the caller's namespaces", async () => {
  const { client, close } = await connect(driver());
  const listed = (await client.listPrompts()) as { prompts: Array<{ name: string }> };
  await close();
  const names = listed.prompts.map((p) => p.name);
  assert.ok(names.length > 0);
  assert.deepEqual(
    names.filter((n) => n.startsWith("foxhound/")),
    [],
  );
});

test("a caller narrowed away from capsid_read_doc lists no resources and no prompts", async () => {
  const narrowed = driver();
  narrowed.scopes.tools = ["capsid_read_status"];
  const { client, close } = await connect(narrowed);
  await assert.rejects(client.listResources(), /capsid_read_doc/);
  await assert.rejects(client.listPrompts(), /capsid_read_doc/);
  await close();
});

test("the namespaces action shows a scoped caller only its own row, and the admin the whole mapping", async () => {
  const namespaces = async (caller: Agent) => {
    const result = await tool(caller, "capsid_find_docs", { action: "namespaces" });
    return (JSON.parse(result.content[0].text) as Array<{ namespace: string }>)
      .map((r) => r.namespace)
      .sort();
  };
  assert.deepEqual(await namespaces(driver()), ["capsid"]);
  assert.deepEqual(await namespaces(admin()), ["capsid", "foxhound"]);
});

test("the status inventory of credentials goes to the admin and not to a scoped caller", async () => {
  const agents = async (caller: Agent, args: Record<string, unknown>) =>
    (
      JSON.parse(
        (await tool(caller, "capsid_read_status", { action: "status", ...args })).content[0].text,
      ) as {
        agents?: unknown[];
      }
    ).agents;
  assert.equal(await agents(driver(), { namespace: "capsid" }), undefined);
  assert.ok(Array.isArray(await agents(admin(), {})));
});

test("lint gather needs the read grant: a write-only agent is refused, a read agent gets the packet", async () => {
  const withGrants = (grants: Array<"read" | "write">) => {
    const caller = driver();
    caller.scopes.grants = grants;
    return caller;
  };
  const refused = await tool(withGrants(["write"]), "capsid_lint_namespace", {
    namespace: "capsid",
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /requires the read grant/);
  const allowed = await tool(withGrants(["read"]), "capsid_lint_namespace", {
    namespace: "capsid",
  });
  assert.notEqual(allowed.isError, true, allowed.content[0].text);
  const packet = JSON.parse(allowed.content[0].text) as { mode: string; core: { body: string } };
  assert.equal(packet.mode, "gather");
  assert.equal(packet.core.body, "ours");
});
