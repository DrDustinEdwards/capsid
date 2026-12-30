import assert from "node:assert/strict";
import { test } from "node:test";
import {
  diffParts,
  keepReview,
  readRules,
  reviewCaller,
  reviewKey,
  unreadFiles,
  reviewScope,
  skippable,
  REVIEW_OWNER_ID,
} from "../src/review.ts";
import { joinReports, parseVerdict } from "../src/review-answer.ts";
import { repoEnv, withFetch } from "./fakes.ts";

test("reviewCaller admits devkit's pr.yml on a pull request in Dustin's repository and nothing else", () => {
  const claims = {
    repository: "DrDustinEdwards/foxing",
    repository_owner_id: REVIEW_OWNER_ID,
    job_workflow_ref:
      "DrDustinEdwards/devkit/.github/workflows/pr.yml@0123456789abcdef0123456789abcdef01234567",
    event_name: "pull_request",
    ref: "refs/pull/42/merge",
  };
  assert.deepEqual(reviewCaller(claims), { owner: "DrDustinEdwards", repo: "foxing", pr: 42 });
  assert.ok(
    "refusal" in
      reviewCaller({
        ...claims,
        job_workflow_ref:
          "DrDustinEdwards/devkit/.github/workflows/review.yml@0123456789abcdef0123456789abcdef01234567",
      }),
    "devkit's retired review.yml",
  );
  assert.ok("refusal" in reviewCaller({ ...claims, repository_owner_id: "1" }), "another owner");
  assert.ok(
    "refusal" in
      reviewCaller({
        ...claims,
        job_workflow_ref: "DrDustinEdwards/foxing/.github/workflows/pr.yml@refs/heads/main",
      }),
    "a workflow of the repository's own",
  );
  assert.ok(
    "refusal" in
      reviewCaller({
        ...claims,
        job_workflow_ref: "Someone/devkit/.github/workflows/pr.yml@main",
      }),
    "a fork of devkit",
  );
  assert.ok(
    "refusal" in reviewCaller({ ...claims, event_name: "push", ref: "refs/heads/main" }),
    "a push",
  );
});

test("parseVerdict keeps a known verdict and only findings on changed files", () => {
  const changed = new Set(["src/a.ts"]);
  const args = {
    verdict: "changes",
    summary: "One bug.",
    findings: [
      { kind: "Bug", file: "b/src/a.ts", line: 12, note: "Off by one." },
      { kind: "bug", file: "src/invented.ts", line: 3, note: "Not in the diff." },
      { kind: "style", file: "src/a.ts", line: 4, note: "Not a kind we report." },
    ],
  };
  const expected = {
    verdict: "CHANGES",
    summary: "One bug.",
    findings: [{ kind: "bug", file: "src/a.ts", line: 12, note: "Off by one." }],
  };
  assert.deepEqual(parseVerdict(args, changed), expected);
  assert.equal(parseVerdict({ verdict: "MAYBE", findings: [] }, changed), null);
  assert.equal(parseVerdict(null, changed), null);
});

test("reviewScope skips documents, tests and lockfiles alone and reviews any code", () => {
  assert.equal(
    reviewScope([
      { filename: "README.md" },
      { filename: "test/a.test.ts" },
      { filename: "package-lock.json" },
      { filename: "dashboard/src/styles.css" },
    ]).review,
    false,
  );
  assert.equal(
    reviewScope([{ filename: "README.md" }, { filename: "apps/web/app/routes/home.tsx" }]).review,
    true,
  );
  assert.equal(
    reviewScope([{ filename: "docs/a.md", previous_filename: "src/a.ts" }]).review,
    true,
    "a rename is judged under both names",
  );
  assert.equal(reviewScope([]).review, false);
});

test("money, migrations, CI, scripts and deploy configuration are never skipped", () => {
  for (const path of [
    "app/billing/charge.md",
    "src/payments.ts",
    "test/stripe-client.test.ts",
    "routes/checkout/index.tsx",
    "docs/invoice-pdf.md",
    "migrations/0040_x.sql",
    "test/fixtures/migrations/0001.sql",
    ".github/workflows/ci.yml",
    "scripts/README.md",
    "workers/cron/test/a.test.ts",
    "wrangler.jsonc.example",
    "tsconfig.test.json",
    ".dev.vars.example",
    "package.json",
  ])
    assert.equal(skippable(path), false, path);
  for (const path of [
    "app/routes/billboards.md",
    "docs/repayment-history.md",
    "test/unsubscribe-token.test.ts",
    "dashboard/src/styles.css",
  ])
    assert.equal(skippable(path), true, path);
});

test("a verdict is kept per head and base commit, so a later push or a moved base is reviewed again", () => {
  const who = { owner: "Example", repo: "Sample", pr: 7 };
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  assert.notEqual(reviewKey(who, { head: a, base: a }), reviewKey(who, { head: b, base: a }));
  assert.notEqual(reviewKey(who, { head: a, base: a }), reviewKey(who, { head: a, base: b }));
});

test("keepReview keeps an approval and a skip, and never an error or a BLOCK, so a re-run asks again", () => {
  const reviewed = (verdict: "APPROVE" | "CHANGES" | "BLOCK") => ({
    status: "reviewed" as const,
    verdict,
    summary: "s",
    findings: [],
    model: "m",
    head_sha: "a".repeat(40),
  });
  assert.equal(keepReview(reviewed("APPROVE")), true);
  assert.equal(keepReview(reviewed("CHANGES")), true);
  assert.equal(
    keepReview({ status: "skipped", reasons: ["docs"], head_sha: "a".repeat(40) }),
    true,
  );
  assert.equal(keepReview({ status: "error", error: "no AI", head_sha: "a".repeat(40) }), false);
  assert.equal(
    keepReview(reviewed("BLOCK")),
    false,
    "a cached BLOCK would hold the pull request after a fix",
  );
});

test("a long diff is read whole, in parts of whole files", () => {
  const files = ["a", "b", "c", "d"].map((n) => ({ filename: `src/${n}.ts`, patch: n.repeat(60) }));
  assert.equal(diffParts(files).length, 1);
  const parts = diffParts([...files, { filename: "package-lock.json", patch: "x" }], 200);
  assert.ok(parts.length > 1);
  for (const f of files)
    assert.equal(parts.filter((p) => p.includes(f.filename) && p.includes(f.patch)).length, 1);
  assert.ok(parts.every((p) => p.length <= 200));
  assert.match(parts.join(""), /package-lock\.json \(modified; a lockfile, not shown\)/);
  // One file longer than a part says that it is cut, and the next file still has its own.
  const [long, next] = diffParts([{ filename: "big.ts", patch: "y".repeat(500) }, files[0]], 200);
  assert.match(long, /too long to show/);
  assert.equal(long.length, 200);
  assert.ok(next.includes("src/a.ts"));
  // What was not read whole is named: the cut file and one with changes and no text, never a lockfile,
  // a removed file or a bare rename.
  assert.deepEqual(
    unreadFiles(
      [
        { filename: "big.ts", patch: "y".repeat(500) },
        files[0],
        { filename: "blob.bin", additions: 3 },
        { filename: "moved.ts", status: "renamed" },
        { filename: "gone.ts", status: "removed", deletions: 9 },
        { filename: "package-lock.json", patch: "z".repeat(500) },
      ],
      200,
    ),
    ["big.ts", "blob.bin"],
  );
});

test("the parts' reports join into the worst verdict, its findings first", () => {
  const report = (verdict: "APPROVE" | "CHANGES" | "BLOCK", file?: string) => ({
    verdict,
    summary: verdict,
    findings: file ? [{ kind: "bug" as const, file, line: null, note: "n" }] : [],
  });
  const joined = joinReports([report("APPROVE"), report("CHANGES", "a"), report("BLOCK", "b")]);
  assert.equal(joined.verdict, "BLOCK");
  assert.equal(joined.summary, "BLOCK");
  assert.deepEqual(
    joined.findings.map((f) => f.file),
    ["b", "a"],
  );
  assert.equal(joinReports([report("APPROVE"), report("APPROVE")]).verdict, "APPROVE");
});

test("only a missing CLAUDE.md reads as no rules; any other failed read throws", async () => {
  const who = { owner: "o", repo: "r" };
  const read = (status: number, text: string) => {
    let rules: Promise<string> = Promise.resolve("");
    return withFetch(
      { "GET /repos/o/r/contents/CLAUDE.md": { status, text } } as never,
      async () => {
        rules = readRules(
          repoEnv({ ns: [{ repo: "o/r", label: "primary" }] }),
          who,
          "b".repeat(40),
        );
        await rules.catch(() => undefined);
      },
    ).then(() => rules);
  };
  assert.equal(await read(200, "# Rules"), "# Rules");
  assert.equal(await read(404, "not found"), "");
  await assert.rejects(
    read(403, "rate limited"),
    /CLAUDE\.md could not be read: GitHub answered 403/,
  );
});
