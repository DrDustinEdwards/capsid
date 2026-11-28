import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../src/server.ts";
import { defaultScopes } from "../src/agents-schema.ts";
import { adminAgentForEmail, type Agent } from "../src/agents.ts";
import { fakeD1, fakeEnv, fakeKv, withFetch, type FetchCall } from "./fakes.ts";

// capsid_lint_namespace may not read outside the caller's namespace except capsid/conventions.md, or a
// scoped caller learns through dangling edges whether other namespaces' documents exist.

const OWN_REPO = "example/sample-repo";

// Edges touching "sample": one inside it, one into "other", which this caller is not
// scoped to. Both dangle, so each answers a different question about existence.
const EDGES = [
  {
    from_ns: "sample",
    from_path: "spec.md",
    type: "implements",
    to_ns: "sample",
    to_path: "gone.md",
  },
  {
    from_ns: "sample",
    from_path: "spec.md",
    type: "cites",
    to_ns: "other",
    to_path: "private-plan.md",
  },
];
const RULES = [
  { namespace: "capsid", path: "conventions.md", title: "Conventions", body: "lorem ipsum rules" },
];

function scopedTo(namespaces: string[], repos: string[] | "*"): Agent {
  const scopes = defaultScopes(namespaces);
  scopes.grants = ["read", "write"];
  scopes.repos = repos;
  return {
    id: "agent_lintscope1",
    name: "lintscope",
    kind: "session",
    actor: "agent:lintscope",
    scopes,
    admin: false,
    row: null,
  };
}

async function connect(
  agent: Agent,
  documents: Array<Record<string, unknown>> = [
    { namespace: "sample", path: "core.md", type: "core", body: "lorem" },
  ],
) {
  const base = fakeD1({
    documents: [...RULES, { namespace: "sample", path: "spec.md" }, ...documents] as never,
    namespaces: [
      { namespace: "sample", repos: JSON.stringify([{ repo: OWN_REPO, label: "primary" }]) },
    ],
    links: EDGES,
  });
  const env = fakeEnv({ DB: base.db, APP_KV: fakeKv({ seedToken: true }).kv });
  const server = buildServer(env, agent);
  const client = new Client({ name: "lint-scope", version: "1.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  const asked = () => base.reads.map((r) => r.sql.replace(/\s+/g, " "));
  return { client, asked, recorded: base.recorded, close: () => client.close() };
}

const call = async (client: Client, args: Record<string, unknown>) =>
  (await client.callTool({ name: "capsid_lint_namespace", arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
const text = (result: { content: Array<{ text: string }> }) =>
  result.content.map((c) => c.text).join("");

const treeRoutes = {
  [`GET /repos/${OWN_REPO}`]: { body: { default_branch: "main" } },
  [`GET /repos/${OWN_REPO}/git/trees/main`]: {
    body: { truncated: false, tree: [{ path: "README.md", type: "blob" }] },
  },
};
const treeReads = (calls: FetchCall[]) =>
  calls.filter((c) => c.path.includes("/git/trees/")).length;

test("PLANT: gather for a caller scoped to one namespace gets the capsid rules and nothing else outside it", async () => {
  const { client, asked, close } = await connect(scopedTo(["sample"], "*"));
  try {
    const result = await call(client, { namespace: "sample" });
    assert.ok(!result.isError, text(result));
    const packet = JSON.parse(text(result));
    assert.deepEqual(
      packet.rules,
      RULES,
      "the capsid rules were withheld from a caller not scoped to capsid",
    );
    assert.equal(packet.rules_withheld, undefined);
    // The exemption is that one path only: no other capsid document is read.
    const capsidReads = asked().filter((sql) => /namespace = 'capsid'/.test(sql));
    assert.equal(capsidReads.length, 1);
    assert.match(capsidReads[0], /path IN \('conventions\.md'\)/);
    assert.deepEqual(
      packet.dangling_edges.map((e: { to_ns: string }) => e.to_ns),
      ["sample"],
      "a dangling edge into an out-of-scope namespace was returned",
    );
  } finally {
    await close();
  }
});

test("PLANT: report for a caller scoped to one namespace persists nothing about another, and skips a repo off its axis", async () => {
  const { client, recorded, close } = await connect(scopedTo(["sample"], ["example/unrelated"]));
  try {
    await withFetch(treeRoutes, async (calls) => {
      const result = await call(client, { namespace: "sample", mode: "report" });
      assert.ok(!result.isError, text(result));
      assert.equal(
        treeReads(calls),
        0,
        "the repo tree was read although the repo is outside the caller's repos axis",
      );
    });
    const written = recorded.flatMap((r) => r.params.map(String)).join("\n");
    assert.ok(
      written.includes("sample/gone.md"),
      "the in-scope dangling edge is missing from the stored report; the test is not looking at the report",
    );
    assert.ok(
      !written.includes("other/private-plan.md"),
      "the stored report names a document in a namespace the caller is not scoped to",
    );
  } finally {
    await close();
  }
});

test("THE INNOCENT DIRECTION: an unrestricted caller still gets the rules, every edge and the repo tree", async () => {
  const { client, recorded, close } = await connect(adminAgentForEmail("admin@example.com"));
  try {
    const gathered = JSON.parse(text(await call(client, { namespace: "sample" })));
    assert.equal(gathered.rules.length, 1);
    assert.equal(gathered.rules_withheld, undefined);
    assert.equal(gathered.dangling_edges.length, 2);
    await withFetch(treeRoutes, async (calls) => {
      const result = await call(client, { namespace: "sample", mode: "report" });
      assert.ok(!result.isError, text(result));
      assert.equal(
        treeReads(calls),
        1,
        "the repo tree was not read for a caller whose repos axis is *",
      );
    });
    const written = recorded.flatMap((r) => r.params.map(String)).join("\n");
    assert.ok(
      written.includes("other/private-plan.md"),
      "an unrestricted caller lost a cross-namespace edge",
    );
  } finally {
    await close();
  }
});

test("PLANT: finalize archives no canon a writer typed as episodic, and no write lands", async () => {
  const guarded = ["core.md", "decisions.md"];
  const { client, recorded, close } = await connect(
    scopedTo(["sample"], "*"),
    guarded.map((path) => ({ namespace: "sample", path, type: "episodic", body: "lorem" })),
  );
  try {
    for (const path of guarded) {
      const result = await call(client, {
        namespace: "sample",
        mode: "finalize",
        consumed: [path],
        confirm: true,
      });
      assert.equal(result.isError, true, `${path} was archived by a non-seat caller`);
    }
    assert.equal(recorded.length, 0, "a statement was issued for a refused finalize");
  } finally {
    await close();
  }
});
