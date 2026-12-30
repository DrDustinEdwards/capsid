import assert from "node:assert/strict";
import { test } from "node:test";
import { searchAllRepos, searchCode } from "../src/github/search.ts";
import { fakeEnv, fakeKv, withFetch, type FetchCall, type Route } from "./fakes.ts";

function makeEnv() {
  return fakeEnv({
    DB: {
      prepare: () => ({
        bind: () => ({
          first: async () => ({
            repos: JSON.stringify([{ repo: "owner/repo", label: "primary" }]),
          }),
        }),
      }),
    },
    APP_KV: fakeKv({ seedToken: true }).kv,
  });
}

const TREE_PATH = "/repos/owner/repo/git/trees/main";
const REPO_PATH = "/repos/owner/repo";

function tree(paths: string[]) {
  return {
    truncated: false,
    tree: paths.map((p, i) => ({ path: p, type: "blob", sha: `sha${i}`, size: 100 })),
  };
}

function blob(text: string) {
  return { encoding: "base64", content: Buffer.from(text, "utf8").toString("base64") };
}

const blobsOf = (calls: FetchCall[], paths: string[]) =>
  calls
    .filter((c) => c.path.includes("/git/blobs/sha"))
    .map((c) => paths[Number(c.path.split("/git/blobs/sha")[1])]);

async function withTree(
  opts: { paths: string[]; contents: Record<string, string>; blobStatus?: Record<string, number> },
  fn: (calls: FetchCall[]) => Promise<void>,
) {
  const routes: Record<string, Route> = {
    [`GET ${REPO_PATH}`]: { body: { default_branch: "main" } },
    [`GET ${TREE_PATH}`]: { body: tree(opts.paths) },
  };
  opts.paths.forEach((path, i) => {
    const status = opts.blobStatus?.[path];
    routes[`GET ${REPO_PATH}/git/blobs/sha${i}`] = status
      ? { status, body: { message: "boom" } }
      : { body: blob(opts.contents[path] ?? "") };
  });
  await withFetch(routes, fn);
}

test("a 403, 429 or 401 on a blob ABORTS the scan, never an empty result", async () => {
  for (const status of [403, 429, 401]) {
    await withTree(
      { paths: ["a.ts"], contents: { "a.ts": "x" }, blobStatus: { "a.ts": status } },
      async () => {
        await assert.rejects(
          () => searchCode(makeEnv(), "ns", "EMAIL_QUEUE"),
          (err: Error) => {
            assert.match(err.message, /aborted/i);
            assert.match(err.message, /NOT an empty result/i);
            assert.match(err.message, new RegExp(String(status)));
            return true;
          },
        );
      },
    );
  }
});

test("a path_prefix narrows a tree that is too large whole, and a tree GitHub truncated cannot be narrowed", async () => {
  const big = Array.from({ length: 5001 }, (_, i) => `vendor/f${i}.ts`);
  const paths = [...big, "src/a.ts"];
  await withTree({ paths, contents: { "src/a.ts": "needle" } }, async () => {
    await assert.rejects(
      () => searchCode(makeEnv(), "ns", "needle"),
      /too large to scan whole.*Narrow it with path_prefix/s,
    );
    await assert.rejects(
      () => searchCode(makeEnv(), "ns", "needle", { pathPrefix: "vendor/" }),
      /under vendor\/.*a deeper path_prefix/s,
    );
    const found = await searchCode(makeEnv(), "ns", "needle", { pathPrefix: "src/" });
    assert.equal(found.items.length, 1);
  });
  await withFetch(
    {
      [`GET ${REPO_PATH}`]: { body: { default_branch: "main" } },
      [`GET ${TREE_PATH}`]: { body: { truncated: true, tree: [] } },
    },
    async () => {
      await assert.rejects(
        () => searchCode(makeEnv(), "ns", "needle", { pathPrefix: "src/" }),
        /path_prefix cannot narrow it/,
      );
    },
  );
});

test("a survivable per-file error does NOT abort, but is reported", async () => {
  await withTree(
    {
      paths: ["gone.ts", "here.ts"],
      contents: { "here.ts": "const EMAIL_QUEUE = 1;" },
      blobStatus: { "gone.ts": 404 },
    },
    async () => {
      const r = (await searchCode(makeEnv(), "ns", "EMAIL_QUEUE")) as {
        total_results: number;
        unreadable_files?: number;
        unreadable_sample?: string[];
      };
      assert.equal(r.total_results, 1, "the readable file still matches");
      assert.equal(r.unreadable_files, 1, "the unreadable file is counted");
      assert.deepEqual(r.unreadable_sample, ["gone.ts"], "and named");
    },
  );
});

const THREE = ["a.ts", "b.ts", "c.ts"];
const CONTENTS = { "a.ts": "needle here", "b.ts": "needle again", "c.ts": "needle third" };

test("max_files 1 stops after ONE blob and reports where to resume", async () => {
  await withTree({ paths: THREE, contents: CONTENTS }, async (calls) => {
    const result = await searchCode(makeEnv(), "ns", "needle", { maxFiles: 1 });
    assert.deepEqual(
      blobsOf(calls, THREE),
      ["a.ts"],
      "the cap did not stop the scan: it fetched more than one blob",
    );
    assert.equal(result.candidates, 3);
    assert.equal(result.files_scanned, 1);
    assert.equal(result.truncated, true);
    assert.equal(result.next_start, 1, "next_start must name the first UNSEARCHED file");
    assert.match(result.note ?? "", /max_files cap \(1\)/);
    assert.match(result.note ?? "", /2 of 3 candidate files were not searched/);
  });
});

test("resuming at next_start scans the next file and nothing before it, and the last page is not truncated", async () => {
  await withTree({ paths: THREE, contents: CONTENTS }, async (calls) => {
    const middle = await searchCode(makeEnv(), "ns", "needle", { maxFiles: 1, start: 1 });
    assert.deepEqual(blobsOf(calls, THREE), ["b.ts"]);
    assert.equal(middle.start, 1);
    assert.equal(middle.files_scanned, 1);
    assert.equal(middle.next_start, 2);
    assert.equal(middle.items[0]?.path, "b.ts");
    const last = await searchCode(makeEnv(), "ns", "needle", { maxFiles: 1, start: 2 });
    assert.deepEqual(blobsOf(calls, THREE), ["b.ts", "c.ts"]);
    assert.equal(last.truncated, false);
    assert.equal(last.next_start, undefined);
    assert.equal(last.note, undefined);
  });
});

test("max_results stops the scan too, and says more may exist", async () => {
  await withTree({ paths: THREE, contents: CONTENTS }, async (calls) => {
    const result = await searchCode(makeEnv(), "ns", "needle", { maxResults: 1 });
    assert.equal(result.total_results, 1);
    assert.deepEqual(
      blobsOf(calls, THREE),
      ["a.ts"],
      "the result cap did not stop the scan fetching further blobs",
    );
    assert.equal(result.truncated, true);
    assert.match(result.note ?? "", /max_results cap/);
  });
});

test("max_results reached inside the last file still says more may exist", async () => {
  await withTree({ paths: ["a.ts"], contents: { "a.ts": "needle one\nneedle two" } }, async () => {
    const result = await searchCode(makeEnv(), "ns", "needle", { maxResults: 1 });
    assert.equal(result.total_results, 1);
    assert.equal(result.truncated, true);
    assert.match(result.note ?? "", /max_results cap\); more matches may exist/);
  });
  await withTree({ paths: ["a.ts"], contents: { "a.ts": "needle one\nno more" } }, async () => {
    const result = await searchCode(makeEnv(), "ns", "needle", { maxResults: 1 });
    assert.equal(result.truncated, false, "a cap met exactly, with nothing left, is not a cut");
  });
});

test("an uncapped scan of the same tree reads everything, so the caps are what stopped it", async () => {
  await withTree({ paths: THREE, contents: CONTENTS }, async (calls) => {
    const result = await searchCode(makeEnv(), "ns", "needle", {});
    assert.deepEqual(blobsOf(calls, THREE), THREE);
    assert.equal(result.files_scanned, 3);
    assert.equal(result.total_results, 3);
    assert.equal(result.truncated, false);
    assert.equal("unreadable_files" in result, false);
  });
});

test("all_repos searches every readable mapped repo against one file budget and names the rest", async () => {
  const mapped: Record<string, string> = {
    a: "owner/one",
    b: "owner/two",
    c: "owner/hidden",
  };
  const env = fakeEnv({
    DB: {
      prepare: () => ({
        bind: (ns: string) => ({
          first: async () => ({
            repos: JSON.stringify([{ repo: mapped[ns], label: "primary" }]),
          }),
        }),
        all: async () => ({
          results: Object.entries(mapped).map(([namespace, repo]) => ({
            namespace,
            repos: JSON.stringify([{ repo, label: "primary" }]),
          })),
        }),
      }),
    },
    APP_KV: fakeKv({ seedToken: true }).kv,
  });
  const routes: Record<string, Route> = {};
  for (const name of ["one", "two"]) {
    routes[`GET /repos/owner/${name}`] = { body: { default_branch: "main" } };
    routes[`GET /repos/owner/${name}/git/trees/main`] = {
      body: tree(["package.json"]),
    };
    routes[`GET /repos/owner/${name}/git/blobs/sha0`] = {
      body: blob('"left-pad": "1"'),
    };
  }
  await withFetch(routes, async () => {
    const r = await searchAllRepos(env, "left-pad", {
      maxFiles: 1,
      readable: (m) => m.namespace !== "c",
    });
    assert.deepEqual(
      r.items.map((i) => i.repo),
      ["owner/one"],
    );
    assert.equal(r.truncated, true);
    assert.deepEqual(r.not_searched, ["owner/two"]);
  });
});
