import assert from "node:assert/strict";
import { test } from "node:test";
import {
  gatherPrItems,
  githubPrReaders,
  redTooLong,
  type OpenPr,
  type PrCheck,
  type PrReaders,
} from "../src/maintenance-prs.ts";
import {
  BRANCH_KEEP_KEY,
  BRANCH_SEEN_KEY,
  gatherBranchItems,
  githubBranchReaders,
  PRUNE_AUDIT_ACTION,
  PRUNE_CAP,
  PRUNE_SWITCH_KEY,
  type BranchReaders,
} from "../src/maintenance-branches.ts";
import type { Env } from "../src/env.ts";
import { fakeD1, fakeEnv, fakeKv, repoEnv, withFetch } from "./fakes.ts";

const NOW = new Date("2026-10-08T12:00:00.000Z");
const check = (over: Partial<PrCheck> = {}): PrCheck => ({
  id: 1,
  name: "test",
  status: "completed",
  conclusion: "success",
  completed_at: "2026-10-08T10:00:00.000Z",
  actions: true,
  ...over,
});
const pr = (number: number, over: Partial<OpenPr> = {}): OpenPr => ({
  number,
  url: `https://github.com/example-org/sample/pull/${number}`,
  draft: false,
  created_at: "2026-10-05T12:00:00.000Z",
  checks: [check()],
  ...over,
});
const readers = (
  prs: OpenPr[],
  step: { step: string | null; problem: string | null } = { step: "Run unit tests", problem: null },
): PrReaders => ({
  openPrs: async () => ({ repo: "example-org/sample", prs, problem: null }),
  failingStep: async () => step,
});

test("a pull request red for more than 48 hours is listed from its first failure, and a newer red one is not", () => {
  const old = pr(7, {
    checks: [
      check({ name: "lint", conclusion: "failure", completed_at: "2026-10-06T08:00:00.000Z" }),
      check({ name: "test", conclusion: "failure", completed_at: "2026-10-05T08:00:00.000Z" }),
    ],
  });
  const fresh = pr(8, {
    checks: [check({ conclusion: "failure", completed_at: "2026-10-07T08:00:00.000Z" })],
  });
  const green = pr(9);
  const red = redTooLong([old, fresh, green], NOW);
  assert.deepEqual(
    red.map((r) => r.pr.number),
    [7],
  );
  assert.equal(red[0].check.name, "test", "the earliest failure is when it went red");
  assert.equal(red[0].since, "2026-10-05T08:00:00.000Z");
  assert.deepEqual(redTooLong([fresh, green], NOW), []);
});

test("the gathered list names the failing step, counts what it read, and stays quiet on a clean repo", async () => {
  const red = pr(7, {
    checks: [check({ conclusion: "failure", completed_at: "2026-10-05T08:00:00.000Z" })],
  });
  const got = await gatherPrItems(["sample"], readers([red, pr(9)]), NOW);
  assert.deepEqual(got.items.map((i) => i.rule).sort(), ["pr-red"]);
  assert.match(
    got.items.find((i) => i.rule === "pr-red")!.line,
    /red for 3\.2 days: "test" failed at step "Run unit tests"/,
  );
  assert.deepEqual(got.read, { sample: 2 });

  const clean = await gatherPrItems(["sample"], readers([pr(9, { draft: true })]), NOW);
  assert.deepEqual(clean.items, []);
  assert.deepEqual(
    clean.read,
    { sample: 1 },
    "quiet with one pull request read, not quiet on nothing read",
  );

  const unread = await gatherPrItems(
    ["sample"],
    readers([red], { step: null, problem: "the job read returned 404" }),
    NOW,
  );
  assert.match(unread.items[0].line, /its step was not read \(the job read returned 404\)/);
});

test("a GitHub read that fails is listed as not checked, never read as clean", async () => {
  const throwing: PrReaders = {
    openPrs: async () => {
      throw new Error("GitHub answered 502");
    },
    failingStep: async () => ({ step: null, problem: null }),
  };
  const failed = await gatherPrItems(["sample"], throwing, NOW);
  assert.deepEqual(
    failed.items.map((i) => i.rule),
    ["prs-not-checked"],
  );
  assert.match(failed.items[0].line, /GitHub answered 502/);
  assert.deepEqual(failed.read, {}, "a namespace not read has no count");

  const partial: PrReaders = {
    openPrs: async () => ({
      repo: "example-org/sample",
      prs: [],
      problem: "#3 check runs: page 1 returned 500",
    }),
    failingStep: async () => ({ step: null, problem: null }),
  };
  const part = await gatherPrItems(["sample"], partial, NOW);
  assert.deepEqual(
    part.items.map((i) => i.rule),
    ["prs-not-checked"],
  );
  assert.match(part.items[0].line, /#3 check runs/);
});

const ONE_REPO = [{ repo: "o/r", label: "primary" }];
const SAME_REPO = { full_name: "o/r" };
const ghPr = (number: number, ref: string, sha: string, state = "closed", merged = true) => ({
  number,
  state,
  merged_at: state === "closed" && merged ? "2026-09-01T00:00:00Z" : null,
  head: { ref, sha, repo: SAME_REPO },
});
const BRANCHES = [
  { name: "main", commit: { sha: "m1" } },
  { name: "feat/merged-clean", commit: { sha: "a1" } },
  { name: "review/grok", commit: { sha: "k1" } },
  { name: "review/color-audit", commit: { sha: "k2" } },
  { name: "feat/reopened", commit: { sha: "z1" } },
  { name: "feat/open-old", commit: { sha: "o1" } },
  { name: "feat/old-orphan", commit: { sha: "n1" } },
  { name: "feat/new-orphan", commit: { sha: "n2" } },
  { name: "feat/more-after", commit: { sha: "q2" } },
];
// feat/reopened merged as #3 and was opened again as #4 from the same tip: its newest pull
// request is open, so it is not pruned even though a merged one names its tip.
const OPEN = [ghPr(4, "feat/reopened", "z1", "open"), ghPr(5, "feat/open-old", "o1", "open")];
const CLOSED = [
  ghPr(1, "feat/merged-clean", "a1"),
  ghPr(2, "review/grok", "k1"),
  ghPr(3, "feat/reopened", "z1"),
  ghPr(6, "feat/more-after", "q1"),
];
const COMMITTED: Record<string, string> = {
  m1: "2026-10-08T00:00:00Z",
  a1: "2026-08-01T00:00:00Z",
  k1: "2026-08-01T00:00:00Z",
  k2: "2026-08-01T00:00:00Z",
  z1: "2026-08-01T00:00:00Z",
  o1: "2026-08-01T00:00:00Z",
  n1: "2026-08-30T12:00:00Z",
  n2: "2026-10-01T00:00:00Z",
  q2: "2026-08-01T00:00:00Z",
};
const LONG_AGO = "2026-08-15T00:00:00Z";
const SEEN = JSON.stringify({
  "o/r": {
    "feat/old-orphan n1": LONG_AGO,
    "feat/new-orphan n2": LONG_AGO,
    "old-shots s2": LONG_AGO,
    "shots/in-use s1": LONG_AGO,
    "feat/fresh f1": LONG_AGO,
  },
});
const KEEP = JSON.stringify({ sample: ["review/grok", "review/color-audit"] });

function branchRoutes(branches = BRANCHES) {
  const r: Record<string, unknown> = {
    "GET /repos/o/r": { body: { default_branch: "main" } },
    "GET /repos/o/r/branches": { body: branches },
    "GET /repos/o/r/pulls": (_b: unknown, p: URLSearchParams) => ({
      body: p.get("state") === "open" ? OPEN : CLOSED,
    }),
  };
  for (const b of branches) {
    r[`GET /repos/o/r/git/ref/heads/${b.name}`] = { body: { object: { sha: b.commit.sha } } };
    r[`DELETE /repos/o/r/git/refs/heads/${b.name}`] = { status: 204, text: "" };
    r[`GET /repos/o/r/commits/${b.commit.sha}`] = {
      body: { commit: { committer: { date: COMMITTED[b.commit.sha] } } },
    };
  }
  return r as never;
}

function branchEnv(seed: Record<string, string>) {
  const d1 = fakeD1({ namespaces: [{ namespace: "sample", repos: JSON.stringify(ONE_REPO) }] });
  const env = fakeEnv({ DB: d1.db, APP_KV: fakeKv({ seedToken: true, seed }).kv }) as Env;
  return { env, audits: () => d1.rows("audit_log") };
}

const deletes = (calls: Array<{ method: string; path: string }>) =>
  calls
    .filter((c) => c.method === "DELETE")
    .map((c) => c.path.replace("/repos/o/r/git/refs/heads/", ""));
const lines = (items: Array<{ rule: string; line: string }>, rule: string) =>
  items.filter((i) => i.rule === rule).map((i) => i.line);

test("with the auto-prune set off, a merged branch is listed with a count and nothing is deleted", async () => {
  await withFetch(branchRoutes(), async (calls) => {
    const { env, audits } = branchEnv({ [PRUNE_SWITCH_KEY]: "off", [BRANCH_KEEP_KEY]: KEEP });
    const got = await gatherBranchItems(env, ["sample"], githubBranchReaders(env), NOW);
    assert.deepEqual(deletes(calls), [], "the switch is off: nothing is deleted");
    assert.equal(audits().length, 0);
    const merged = lines(got.items, "branch-merged");
    assert.equal(merged.length, 3);
    assert.match(merged[0], /branch feat\/more-after has commits after pull request #6 merged/);
    assert.match(merged[1], /branch feat\/merged-clean is merged \(pull request #1, tip a1\)/);
    assert.match(
      merged[2],
      /^1 merged branch in o\/r would be pruned; the auto-prune, on by default, is turned off/,
    );
    // Old, with no open pull request, not merged by the rule: listed with its age. A
    // keep-listed, open, merged or recent branch is not.
    const stale = lines(got.items, "branch-stale");
    assert.equal(stale.length, 1);
    assert.match(
      stale[0],
      /branch feat\/old-orphan has had no commit for 39 days \(no pull request\)/,
    );
    assert.deepEqual(got.read, { sample: 9 });
    assert.equal(got.items.length, 4);
  });
});

test("with no switch set the auto-prune is on: a merged branch and an unmerged one 14 days quiet are deleted and audit-logged, and nothing else", async () => {
  await withFetch(branchRoutes(), async (calls) => {
    const { env, audits } = branchEnv({ [BRANCH_KEEP_KEY]: KEEP, [BRANCH_SEEN_KEY]: SEEN });
    const got = await gatherBranchItems(env, ["sample"], githubBranchReaders(env), NOW);
    assert.deepEqual(
      deletes(calls),
      ["feat/merged-clean", "feat/old-orphan"],
      "never the default, a keep-listed branch, an open one, one 7 days quiet, or one with commits after its merge",
    );
    assert.equal(got.pruned, 2);
    assert.equal(audits().length, 2);
    assert.equal(audits()[0].action, PRUNE_AUDIT_ACTION);
    assert.deepEqual(JSON.parse(audits()[1].params as string), {
      repo: "o/r",
      branch: "feat/old-orphan",
      sha: "n1",
      pr: null,
      restore: "git push origin n1:refs/heads/feat/old-orphan",
    });
    const pruned = lines(got.items, "branch-pruned");
    assert.match(pruned[0], /git push origin a1:refs\/heads\/feat\/merged-clean/);
    assert.match(
      pruned[1],
      /branch feat\/old-orphan was deleted: no open pull request and no commit for 39 days \(no pull request\)\. Put it back with git push origin n1:refs\/heads\/feat\/old-orphan/,
    );
    assert.equal(lines(got.items, "branch-merged").length, 1, "the branch with later commits");
    assert.deepEqual(
      lines(got.items, "branch-stale"),
      [],
      "with the prune on, an old branch is deleted, not listed",
    );
  });
});

test("PLANT: with the auto-prune on, a branch under 14 days old and a screenshot branch an open pull request shows are kept", async () => {
  const branches = [
    { name: "main", commit: { sha: "m1" } },
    { name: "feat/fresh", commit: { sha: "f1" } },
    { name: "shots/in-use", commit: { sha: "s1" } },
    { name: "old-shots", commit: { sha: "s2" } },
  ];
  COMMITTED.f1 = "2026-10-06T13:00:00Z";
  COMMITTED.s1 = "2026-09-01T00:00:00Z";
  COMMITTED.s2 = "2026-09-01T00:00:00Z";
  const open = [
    {
      ...ghPr(9, "feat/redesign", "r1", "open"),
      body: "![after](https://raw.githubusercontent.com/o/r/s1/after.png)",
    },
  ];
  const routes = {
    ...(branchRoutes(branches) as Record<string, unknown>),
    "GET /repos/o/r/pulls": (_b: unknown, p: URLSearchParams) => ({
      body: p.get("state") === "open" ? open : [],
    }),
  };
  await withFetch(routes as never, async (calls) => {
    const { env } = branchEnv({ [PRUNE_SWITCH_KEY]: "on", [BRANCH_SEEN_KEY]: SEEN });
    const got = await gatherBranchItems(env, ["sample"], githubBranchReaders(env), NOW);
    assert.deepEqual(
      deletes(calls),
      ["old-shots"],
      "a fresh branch, or screenshots an open pull request shows, was deleted",
    );
    assert.equal(got.pruned, 1);
  });
});

test("PLANT: an old commit pushed today is not deleted until its tip has been seen for 14 days, and a new tip starts again", async () => {
  await withFetch(branchRoutes([BRANCHES[0], BRANCHES[6]]), async (calls) => {
    const { env } = branchEnv({});
    const pass = (days: number) =>
      gatherBranchItems(
        env,
        ["sample"],
        githubBranchReaders(env),
        new Date(NOW.getTime() + days * 86_400_000),
      );
    const seen = async () => JSON.parse((await env.APP_KV.get(BRANCH_SEEN_KEY)) ?? "null");
    await pass(0);
    assert.deepEqual(await seen(), { "o/r": { "feat/old-orphan n1": NOW.toISOString() } });
    await pass(13);
    assert.deepEqual(deletes(calls), [], "a branch first seen 13 days ago was deleted");
    await pass(14);
    assert.deepEqual(deletes(calls), ["feat/old-orphan"]);
    await env.APP_KV.put(
      BRANCH_SEEN_KEY,
      JSON.stringify({ "o/r": { "feat/old-orphan n0": LONG_AGO } }),
    );
    await pass(15);
    assert.equal(deletes(calls).length, 1, "an earlier tip's age counted for a new tip");
    await env.APP_KV.put(BRANCH_SEEN_KEY, "{not json");
    const unread = await pass(40);
    assert.equal(deletes(calls).length, 1, "a delete ran without the first-seen times");
    assert.equal(unread.items[0]?.rule, "branches-not-checked");
  });
});

test("an orphan is not deleted when a pull request list was not read in full", async () => {
  const plan = {
    owner: "o",
    name: "r",
    repo: "o/r",
    defaultBranch: "main",
    branchesRead: 2,
    listsComplete: false,
    openComplete: true,
    prune: [],
    kept: [{ branch: "feat/x", reason: "no pull request", sha: "x1", orphan: true }],
  };
  let asked = 0;
  const fake: BranchReaders = {
    plan: async () => plan,
    committedAt: async () => "2026-09-01T00:00:00Z",
    prune: async (p) => {
      asked += p.prune.length;
      return { deleted: [], skipped: [], remaining: 0 };
    },
  };
  const { env } = branchEnv({ [PRUNE_SWITCH_KEY]: "on" });
  const got = await gatherBranchItems(env, ["sample"], fake, NOW);
  assert.equal(asked, 0, "an orphan was offered for deletion from an incomplete list");
  assert.match(lines(got.items, "branch-stale")[0], /branch feat\/x has had no commit for 37 days/);
});

test("the pass deletes at most 25 merged branches per repo per run and says how many wait", async () => {
  const caps: number[] = [];
  const many = Array.from({ length: 30 }, (_, i) => ({
    branch: `feat/m${i}`,
    sha: `s${i}`,
    pr: i + 1,
  }));
  const plan = {
    owner: "o",
    name: "r",
    repo: "o/r",
    defaultBranch: "main",
    branchesRead: 31,
    listsComplete: true,
    openComplete: true,
    prune: many,
    kept: [],
  };
  const fake: BranchReaders = {
    plan: async () => plan,
    committedAt: async () => "2026-10-08T00:00:00Z",
    prune: async (p, cap, record) => {
      caps.push(cap);
      for (const c of p.prune.slice(0, cap)) await record(c);
      return { deleted: p.prune.slice(0, cap), skipped: [], remaining: p.prune.length - cap };
    },
  };
  const { env, audits } = branchEnv({ [PRUNE_SWITCH_KEY]: "on" });
  const got = await gatherBranchItems(env, ["sample"], fake, NOW);
  assert.deepEqual(caps, [PRUNE_CAP]);
  assert.equal(audits().length, 25, "one audit row per delete");
  assert.match(
    lines(got.items, "branch-merged")[0],
    /^5 more merged branches in o\/r wait for the next run/,
  );
});

test("a failed branch read or an unreadable keep list is listed as not checked, and a clean repo stays quiet", async () => {
  await withFetch(
    { "GET /repos/o/r": { status: 502, text: "bad gateway" } } as never,
    async (calls) => {
      const { env } = branchEnv({ [PRUNE_SWITCH_KEY]: "on" });
      const got = await gatherBranchItems(env, ["sample"], githubBranchReaders(env), NOW);
      assert.deepEqual(
        got.items.map((i) => i.rule),
        ["branches-not-checked"],
      );
      assert.deepEqual(got.read, {}, "a namespace not read has no count");
      assert.deepEqual(deletes(calls), []);
    },
  );

  await withFetch(branchRoutes(), async (calls) => {
    const { env } = branchEnv({ [PRUNE_SWITCH_KEY]: "on", [BRANCH_KEEP_KEY]: '["review/grok"]' });
    const got = await gatherBranchItems(env, ["sample"], githubBranchReaders(env), NOW);
    assert.deepEqual(
      got.items.map((i) => i.rule),
      ["branches-not-checked"],
    );
    assert.match(got.items[0].line, /branch-keep is not a JSON object/);
    assert.deepEqual(deletes(calls), [], "no prune without a keep list that was read");
  });

  await withFetch(branchRoutes([BRANCHES[0], BRANCHES[7]]), async () => {
    const { env } = branchEnv({ [PRUNE_SWITCH_KEY]: "off" });
    const got = await gatherBranchItems(env, ["sample"], githubBranchReaders(env), NOW);
    assert.deepEqual(got.items, []);
    assert.deepEqual(
      got.read,
      { sample: 2 },
      "quiet with two branches read, not quiet on nothing read",
    );
  });
});

test("a check-runs read that throws drops that pull request only", async () => {
  const open = [1, 2].map((number) => ({
    number,
    html_url: `https://github.com/o/r/pull/${number}`,
    created_at: "2026-10-05T12:00:00Z",
    head: { sha: `sha${number}` },
  }));
  await withFetch(
    {
      "GET /repos/o/r/pulls": { body: open },
      "GET /repos/o/r/commits/sha2/check-runs": { body: { check_runs: [] } },
    },
    async () => {
      const fake = globalThis.fetch;
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes("/sha1/")
          ? Promise.reject(new Error("sample network failure"))
          : fake(input, init)) as typeof fetch;
      const got = await githubPrReaders(repoEnv({ sample: ONE_REPO })).openPrs("sample");
      assert.deepEqual(
        got.prs.map((p) => p.number),
        [2],
      );
      assert.match(got.problem ?? "", /#1 check runs: sample network failure/);
    },
  );
});
