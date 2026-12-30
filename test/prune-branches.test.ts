import assert from "node:assert/strict";
import { test } from "node:test";
import { pruneMergedBranches, pruneVerdict } from "../src/github/prune.ts";
import { deletePruneCandidates, readPrunePlan } from "../src/github/prune.ts";
import { repoEnv, withFetch } from "./fakes.ts";

// A branch is pruned only when its latest pull request merged AND its tip is the commit it merged from;
// every keep is a planted case beside the one branch that must go.

const ONE_REPO = [{ repo: "o/r", label: "primary" }];
const REPO_META = { body: { default_branch: "main" } };

const makeEnv = () => repoEnv({ ns: ONE_REPO });

const SAME_REPO = { full_name: "o/r" };
const pr = (
  number: number,
  ref: string,
  sha: string,
  o: { state?: string; merged?: boolean; repo?: { full_name: string } | null } = {},
) => ({
  number,
  state: o.state ?? "closed",
  merged_at: o.merged === false || o.state === "open" ? null : "2026-10-01T00:00:00Z",
  head: { ref, sha, repo: o.repo === undefined ? SAME_REPO : o.repo },
});

const BRANCHES = [
  { name: "main", commit: { sha: "m1" } },
  { name: "feat/merged-clean", commit: { sha: "a1" } },
  { name: "feat/merged-then-more", commit: { sha: "a2-after" } },
  { name: "feat/open", commit: { sha: "o1" } },
  { name: "feat/closed-unmerged", commit: { sha: "c1" } },
  { name: "feat/reopened", commit: { sha: "r2" } },
  { name: "feat/forky", commit: { sha: "f1" } },
  { name: "release/1.0", commit: { sha: "x1" } },
  { name: "gh-pages", commit: { sha: "g1" } },
  { name: "stale/no-pr", commit: { sha: "n1" } },
  { name: "stable", commit: { sha: "s1" }, protected: true },
];
const OPEN = [
  pr(3, "feat/open", "o1", { state: "open" }),
  pr(6, "feat/reopened", "r2", { state: "open" }),
];
const CLOSED = [
  pr(1, "feat/merged-clean", "a1"),
  pr(2, "feat/merged-then-more", "a2"),
  pr(4, "feat/closed-unmerged", "c1", { merged: false }),
  pr(5, "feat/reopened", "r1"),
  pr(7, "feat/forky", "f1", { repo: { full_name: "fork/r" } }),
  pr(9, "stable", "s1"),
  pr(10, "release/1.0", "x1"),
];

function routes(tips: Record<string, string> = {}) {
  const r: Record<string, unknown> = {
    "GET /repos/o/r": REPO_META,
    "GET /repos/o/r/branches": { body: BRANCHES },
    "GET /repos/o/r/pulls": (_b: unknown, p: URLSearchParams) => ({
      body: p.get("state") === "open" ? OPEN : CLOSED,
    }),
  };
  for (const b of BRANCHES) {
    r[`GET /repos/o/r/git/ref/heads/${b.name}`] = {
      body: { object: { sha: tips[b.name] ?? b.commit.sha } },
    };
    r[`DELETE /repos/o/r/git/refs/heads/${b.name}`] = { status: 204, text: "" };
  }
  return r as never;
}

test("the preview lists the one merged-clean branch, keeps every other with its reason, and deletes nothing", async () => {
  await withFetch(routes(), async (calls) => {
    const out = await pruneMergedBranches(makeEnv(), "ns");
    assert.equal(out.mode, "preview");
    assert.deepEqual(
      out.prune.map((p) => p.branch),
      ["feat/merged-clean"],
    );
    assert.equal(out.would_prune, 1);
    const reasons = Object.fromEntries(out.kept.map((k) => [k.branch, k.reason]));
    assert.match(reasons["feat/merged-then-more"], /commits after pull request #2 merged/);
    assert.match(reasons["feat/open"], /open pull request #3/);
    assert.match(reasons["feat/closed-unmerged"], /closed without merging/);
    assert.match(
      reasons["feat/reopened"],
      /open pull request #6/,
      "the newest pull request decides, so a reopened branch is kept",
    );
    assert.match(
      reasons["feat/forky"],
      /no pull request/,
      "a fork's pull request of the same branch name is not this repo's",
    );
    assert.match(reasons["release/1.0"], /kept by name/);
    assert.match(reasons["gh-pages"], /kept by name/);
    assert.match(reasons["stale/no-pr"], /no pull request/);
    assert.match(reasons["stable"], /protected/);
    assert.match(reasons["main"], /default branch/);
    assert.equal(out.lists_complete, true);
    assert.equal(calls.filter((c) => c.method !== "GET").length, 0, "a preview must not write");
  });
});

test("keep leaves a named branch alone even though it would be pruned", async () => {
  await withFetch(routes(), async (calls) => {
    const out = await pruneMergedBranches(makeEnv(), "ns", {
      confirm: true,
      keep: ["feat/merged-clean"],
    });
    assert.deepEqual(out.prune, []);
    assert.deepEqual(out.deleted, []);
    assert.match(
      out.kept.find((k) => k.branch === "feat/merged-clean")?.reason ?? "",
      /kept by request/,
    );
    assert.equal(calls.filter((c) => c.method === "DELETE").length, 0);
  });
});

test("confirm deletes the listed branch only, and says nothing remains", async () => {
  await withFetch(routes(), async (calls) => {
    const out = await pruneMergedBranches(makeEnv(), "ns", { confirm: true });
    assert.equal(out.mode, "delete");
    assert.deepEqual(out.deleted, ["feat/merged-clean"]);
    assert.deepEqual(out.skipped, []);
    assert.equal(out.remaining, 0);
    assert.deepEqual(
      calls.filter((c) => c.method === "DELETE").map((c) => c.path),
      ["/repos/o/r/git/refs/heads/feat/merged-clean"],
    );
  });
});

test("a branch that gained a commit between the preview and the delete is skipped, not deleted", async () => {
  await withFetch(routes({ "feat/merged-clean": "a1-new-work" }), async (calls) => {
    const out = await pruneMergedBranches(makeEnv(), "ns", { confirm: true });
    assert.deepEqual(out.deleted, []);
    assert.equal(out.skipped.length, 1);
    assert.match(out.skipped[0].reason, /moved since the preview/);
    assert.equal(calls.filter((c) => c.method === "DELETE").length, 0);
  });
});

test("the sha is recorded before the delete: a record that fails deletes nothing, and says so", async () => {
  await withFetch(routes(), async (calls) => {
    const env = makeEnv();
    const plan = await readPrunePlan(env, "ns");
    const out = await deletePruneCandidates(env, plan, 10, async () => {
      throw new Error("audit write failed");
    });
    assert.deepEqual(out.deleted, []);
    assert.match(out.skipped[0].reason, /audit write failed.*was not deleted/);
    assert.equal(calls.filter((c) => c.method === "DELETE").length, 0);
  });
});

test("a delete GitHub never answers does not lose the ones already done", async () => {
  const r = {
    ...(routes() as Record<string, unknown>),
    "DELETE /repos/o/r/git/refs/heads/stale/no-pr": () => {
      throw new Error("reset");
    },
  };
  await withFetch(r as never, async () => {
    const env = makeEnv();
    const plan = await readPrunePlan(env, "ns");
    plan.prune = [
      { branch: "feat/merged-clean", sha: "a1", pr: 1 },
      { branch: "stale/no-pr", sha: "n1", pr: null },
    ];
    const out = await deletePruneCandidates(env, plan, 10);
    assert.deepEqual(
      out.deleted.map((c) => c.branch),
      ["feat/merged-clean"],
    );
    assert.equal(out.skipped.length, 1);
    assert.match(out.skipped[0].reason, /did not answer the delete .*so it may be gone/);
  });
});

test("PLANT: a branch that once merged is never an orphan, even when a later pull request from it closed unmerged", async () => {
  const branches = [
    { name: "main", commit: { sha: "m1" } },
    { name: "feat/moved", commit: { sha: "t2" } },
    { name: "feat/same", commit: { sha: "u1" } },
    { name: "feat/never", commit: { sha: "v1" } },
  ];
  const closed = [
    // GitHub lists the later one first or last; either order holds.
    pr(21, "feat/moved", "t2", { merged: false }),
    pr(20, "feat/moved", "t1"),
    pr(22, "feat/same", "u1"),
    pr(23, "feat/same", "u1", { merged: false }),
    pr(24, "feat/never", "v1", { merged: false }),
  ];
  const r = {
    "GET /repos/o/r": REPO_META,
    "GET /repos/o/r/branches": { body: branches },
    "GET /repos/o/r/pulls": (_b: unknown, p: URLSearchParams) => ({
      body: p.get("state") === "open" ? [] : closed,
    }),
  };
  await withFetch(r as never, async () => {
    const plan = await readPrunePlan(makeEnv(), "ns");
    assert.deepEqual(plan.prune, []);
    assert.deepEqual(
      plan.kept.slice(1).map((k) => [k.branch, k.orphan, k.afterMerge]),
      [
        ["feat/moved", false, 20],
        ["feat/same", false, undefined],
        ["feat/never", true, undefined],
      ],
    );
  });
});

test("pruneVerdict keeps anything it could not see in full, and prunes only a clean merged tip", () => {
  const b = { name: "feat/x", sha: "t1", protected: false };
  assert.deepEqual(
    pruneVerdict(b, "main", { number: 5, state: "closed", merged: true, headSha: "t1" }, true),
    { prune: true, pr: 5 },
  );
  assert.equal(
    pruneVerdict(b, "main", { number: 5, state: "closed", merged: true, headSha: "t0" }, true)
      .prune,
    false,
  );
  const unseen = pruneVerdict(b, "main", undefined, false);
  assert.equal(unseen.prune, false);
  assert.match((unseen as { reason: string }).reason, /part of the list that was read/);
  // A merged clean tip still waits when the list was cut short: a newer PR may be unread.
  assert.equal(
    pruneVerdict(b, "main", { number: 5, state: "closed", merged: true, headSha: "t1" }, false)
      .prune,
    false,
  );
});

test("an open pull request keeps its branch even when a newer one from it was merged", async () => {
  const branches = [
    { name: "main", commit: { sha: "m1" } },
    { name: "feat/two", commit: { sha: "t1" } },
  ];
  const r: Record<string, unknown> = {
    "GET /repos/o/r": REPO_META,
    "GET /repos/o/r/branches": { body: branches },
    "GET /repos/o/r/pulls": (_b: unknown, p: URLSearchParams) => ({
      body:
        p.get("state") === "open"
          ? [pr(12, "feat/two", "t1", { state: "open" })]
          : [pr(13, "feat/two", "t1")],
    }),
  };
  for (const b of branches)
    r[`GET /repos/o/r/git/ref/heads/${b.name}`] = { body: { object: { sha: b.commit.sha } } };
  await withFetch(r as never, async () => {
    const out = await pruneMergedBranches(makeEnv(), "ns");
    assert.deepEqual(out.prune, []);
    const kept = Object.fromEntries(out.kept.map((k) => [k.branch, k.reason]));
    assert.match(kept["feat/two"], /open pull request #12/);
  });
});
