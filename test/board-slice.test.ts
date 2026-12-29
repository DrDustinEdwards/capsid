import assert from "node:assert/strict";
import { test } from "node:test";
import { pullRequestsHere } from "../src/board-slice";
import { fakeEnv } from "./fakes";

const pr = (repo: string, namespace: string, number: number) => ({
  repo,
  namespace,
  number,
  url: `https://github.com/${repo}/pull/${number}`,
  title: "Fix it",
  author: "x",
  draft: false,
  created_at: "2026-12-10T00:00:00Z",
  ci: "success",
  ci_note: "",
  conflict: false,
});

const cached = {
  as_of: "2026-12-10T00:00:00Z",
  prs: [pr("o/capsid", "capsid", 1), pr("o/capsid", "capsid", 2), pr("o/foxing", "foxing", 9)],
  overlaps: [
    { repo: "o/capsid", pr: 1, other: 2, files: ["src/a.ts"] },
    { repo: "o/foxing", pr: 9, other: 10, files: ["b.ts"] },
  ],
  repos_read: 2,
  not_checked: ["o/capsid#1 files: 404", "o/foxing#9 files: 404"],
};
const kv = (value: unknown) => ({ get: async () => value, put: async () => {} });

test("a thread's start packet carries its own namespace's open pull requests and overlaps only", async () => {
  const env = fakeEnv({ APP_KV: kv(cached) });
  const out = await pullRequestsHere(env, "capsid");
  assert.deepEqual(
    out.open.map((p) => p.number),
    [1, 2],
  );
  assert.deepEqual(out.overlaps, [{ repo: "o/capsid", pr: 1, other: 2, files: ["src/a.ts"] }]);
  assert.deepEqual(out.not_checked, ["o/capsid#1 files: 404"]);
  assert.match(out.open[0]!.title, /Fix it/);

  // A repo the caller's scope does not reach is left out, with its overlaps and notes.
  const scoped = await pullRequestsHere(env, "capsid", () => false);
  assert.deepEqual([scoped.open, scoped.overlaps, scoped.not_checked], [[], [], []]);
});

test("with no cache bound, or a read that is slow, the packet says so and lists nothing", async () => {
  const none = await pullRequestsHere(fakeEnv({}), "capsid");
  assert.equal(none.open.length, 0);
  assert.match(none.not_checked[0]!, /not read/);
  const slow = fakeEnv({ APP_KV: { get: () => new Promise(() => {}), put: async () => {} } });
  const out = await pullRequestsHere(slow, "capsid", undefined, new Date(), 20);
  assert.equal(out.open.length, 0);
  assert.match(out.not_checked[0]!, /slow/);
});
