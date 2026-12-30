import { kvCached } from "@dustinedwards/site-runtime/kv-cache";
import { githubJson } from "@dustinedwards/site-runtime/github";
import { remoteKeys, verifyJwt, type KeySource } from "@dustinedwards/site-runtime/access-login";
import {
  MODEL_IDS,
  structured,
  untrusted,
  UNTRUSTED_DATA_RULE,
} from "@dustinedwards/site-runtime/anthropic";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
import type { Env } from "./env";
import {
  MAX_FINDINGS,
  REPORT_SCHEMA,
  joinReports,
  parseVerdict,
  type Finding,
  type Verdict,
} from "./review-answer";
import { fetchRawFile, ghFetch } from "./github/client";
import { readPrFiles, type PrFileRow } from "./github/pr-files";
import { bearerToken } from "@dustinedwards/site-runtime/agent-keys";
import { textResponse } from "@dustinedwards/site-runtime/http";
import { auditStatement } from "./store-guards";

const ISSUER = "https://token.actions.githubusercontent.com";

// The key set's address comes from the issuer's discovery document, as OIDC defines,
// and must be on the issuer's own host.
let keys: KeySource | null = null;
async function issuerKeys(): Promise<KeySource> {
  if (keys) return keys;
  const resp = await fetch(`${ISSUER}/.well-known/openid-configuration`);
  if (!resp.ok) throw new Error(`the issuer's discovery document answered ${resp.status}`);
  const uri = new URL(String(((await resp.json()) as { jwks_uri?: unknown }).jwks_uri));
  if (uri.origin !== ISSUER) throw new Error("the issuer's key set is on another host");
  keys = remoteKeys(uri.href);
  return keys;
}

// The automatic PR reviewer: a model reads the diff, the description and CLAUDE.md at the base (so
// a pull request cannot rewrite its own rules) and says whether the change does what it claims.

export const REVIEW_RUN_PATH = "/review/run";
// Claude's fast role (Haiku 5.5), paid from the Anthropic credits and capped by its Console
// workspace's monthly spend limit.
const REVIEW_MODEL = MODEL_IDS.fast;
const REVIEW_ACTION = "pr-review";
const REVIEW_AUDIENCE = "capsid-review";
// The devkit workflow allowed to ask, at any ref, in any repository Dustin owns.
const REVIEW_WORKFLOW = "drdustinedwards/devkit/.github/workflows/pr.yml@";
// Dustin's GitHub account id. Owner ids never change; a login can be renamed and reused.
export const REVIEW_OWNER_ID = "204601333";
const RENOVATE = /^renovate(\[bot\])?$/i;
// One verdict per head commit, so a re-run of the same push asks the model nothing.
const CACHE_TTL_S = 14 * 24 * 3600;
// The diff one model call reads, at most: about 75,000 tokens, under a cent of input. A longer diff is read in parts of this
// size, all of them, and a pull request past MAX_PARTS of them is one nobody can review: it is refused as an error.
const MAX_DIFF_CHARS = 300_000;
const MAX_PARTS = 12;
const CUT = "\n[the rest of this file's diff is too long to show]\n";
const MAX_CONTEXT_CHARS = 20_000;
// The model's deadline. The workflow waits up to ten minutes; a run that runs out is recorded
// as an error and asked again next push.
const MODEL_TIMEOUT_MS = 6 * 60_000;
// Thinking and the answer together. The answer (a verdict, five findings at most) is about a
// thousand tokens; a 16,000 allowance once let a quarter of reviews reason until it ran out
// with no answer, so a run that cannot answer now stops early and cheaply.
const MAX_OUTPUT_TOKENS = 8_000;

export type ReviewResult =
  | {
      status: "reviewed";
      verdict: Verdict;
      summary: string;
      findings: Finding[];
      model: string;
      head_sha: string;
    }
  | { status: "skipped"; reasons: string[]; head_sha: string }
  | { status: "error"; error: string; head_sha: string };

// Never skipped: money by name (broad on purpose), migrations, CI, scripts, workers, deploy and
// install configuration and secrets files, even when the file is prose or a test.
const MONEY_PATH =
  /(^|\/)(billing|payments?|checkout|invoices?|pricing|subscriptions?|stripe|payouts?|refunds?)(\/|[-_.]|$)/i;
const ALWAYS_REVIEWED =
  /(^|\/)(migrations|scripts|workers|\.github|\.husky|\.aislop)\/|(^|\/)(wrangler\.(jsonc?|toml)(\.example)?|tsconfig[^/]*\.json|vitest\.config\.[cm]?[jt]s|\.npmrc|\.gitmodules|Dockerfile[^/]*|Makefile)$|(^|\/)(\.dev\.vars|\.env($|\.))/i;
const LOCKFILE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i;
const TEST_FILE =
  /(^|\/)(test|tests|test-integration|e2e|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;
const DOC_FILE = /\.(md|mdx|txt|png|jpe?g|gif|svg|webp)$/i;

/** Whether a changed path cannot go wrong quietly: prose, pictures, tests, a lockfile, a Portal stylesheet. A package.json is
 * reviewed: its scripts run in CI and on install, and a new dependency is code. */
export function skippable(path: string): boolean {
  if (MONEY_PATH.test(path) || ALWAYS_REVIEWED.test(path)) return false;
  return (
    LOCKFILE.test(path) ||
    TEST_FILE.test(path) ||
    /^dashboard\/.*\.css$/i.test(path) ||
    /^docs\//i.test(path) ||
    DOC_FILE.test(path)
  );
}

/** Whether a pull request's files are worth a review, and why. A rename is judged under both names. */
export function reviewScope(files: readonly PrFileRow[]): { review: boolean; reasons: string[] } {
  if (files.length === 0) return { review: false, reasons: ["no changed files were read"] };
  const reviewed = files
    .flatMap((f) => (f.previous_filename ? [f.previous_filename, f.filename] : [f.filename]))
    .filter((p) => !skippable(p));
  return reviewed.length === 0
    ? { review: false, reasons: ["only documents, images, tests or lockfiles changed"] }
    : { review: true, reasons: [`${reviewed.length} changed file(s) hold code or configuration`] };
}

export interface ReviewCaller {
  owner: string;
  repo: string;
  pr: number;
}

// Who a verified token's claims admit: devkit's pr.yml, on a pull request, in a repository
// Dustin owns. Anything else is refused with the reason.
export function reviewCaller(claims: Record<string, unknown>): ReviewCaller | { refusal: string } {
  const claim = (name: string) =>
    typeof claims[name] === "string" ? (claims[name] as string) : "";
  const [owner, repo] = claim("repository").split("/");
  const pr = /^refs\/pull\/(\d+)\/merge$/.exec(claim("ref"))?.[1];
  if (claim("repository_owner_id") !== REVIEW_OWNER_ID || !owner || !repo)
    return { refusal: "only a repository Dustin owns may ask for a review" };
  const workflow = claim("job_workflow_ref").toLowerCase();
  if (!workflow.startsWith(REVIEW_WORKFLOW))
    return { refusal: "only devkit's pr.yml may ask for a review" };
  if (claim("event_name") !== "pull_request" || !pr)
    return { refusal: "a review is asked for on a pull request only" };
  return { owner, repo, pr: Number(pr) };
}

async function caller(request: Request): Promise<ReviewCaller | Response> {
  const token = bearerToken(request.headers.get("Authorization"));
  if (!token) return textResponse("a GitHub Actions OIDC token is required", 401);
  try {
    const verdict = await verifyJwt(token, await issuerKeys(), {
      issuer: ISSUER,
      audience: REVIEW_AUDIENCE,
    });
    if (!verdict.ok) return textResponse("the OIDC token does not verify", 401);
    const who = reviewCaller(verdict.claims);
    return "refusal" in who ? textResponse(who.refusal, 403) : who;
  } catch {
    return textResponse("the OIDC token does not verify", 401);
  }
}

interface Pull {
  title: string;
  body: string;
  head: string;
  base: string;
  author: string;
}

async function readPull(env: Env, who: ReviewCaller): Promise<Pull> {
  const p = (await githubJson(
    (path) => ghFetch(env, who.owner, who.repo, path),
    `/repos/${who.owner}/${who.repo}/pulls/${who.pr}`,
  )) as {
    title?: string;
    body?: string | null;
    head?: { sha?: string };
    base?: { sha?: string };
    user?: { login?: string };
  };
  return {
    title: p.title ?? "",
    body: p.body ?? "",
    head: p.head?.sha ?? "",
    base: p.base?.sha ?? "",
    author: p.user?.login ?? "",
  };
}

// CLAUDE.md as it stands at the base. Missing (404) is not an error: not every repository has one. Any other
// failed read is one, or the model would be told the repository has no rules.
export async function readRules(
  env: Env,
  who: Pick<ReviewCaller, "owner" | "repo">,
  base: string,
): Promise<string> {
  const resp = await fetchRawFile(env, who.owner, who.repo, "CLAUDE.md", base);
  if (resp.ok) return (await resp.text()).slice(0, MAX_CONTEXT_CHARS);
  await resp.body?.cancel();
  if (resp.status === 404) return "";
  throw new Error(`CLAUDE.md could not be read: GitHub answered ${resp.status}`);
}

const fileDiffText = (f: PrFileRow): string =>
  LOCKFILE.test(f.filename)
    ? `--- ${f.filename} (${f.status ?? "modified"}; a lockfile, not shown)\n`
    : `--- ${f.filename} (${f.status ?? "modified"}${f.previous_filename ? `, was ${f.previous_filename}` : ""})\n${f.patch ?? "(no text diff: binary or too large)"}\n`;

/** The diff as the model reads it, in parts of whole files: each file's patch under its name, lockfiles left out. */
export function diffParts(files: readonly PrFileRow[], max = MAX_DIFF_CHARS): string[] {
  const parts = [""];
  for (const f of files) {
    const section = fileDiffText(f);
    if (parts[parts.length - 1] && parts[parts.length - 1].length + section.length > max)
      parts.push("");
    parts[parts.length - 1] +=
      section.length > max ? section.slice(0, max - CUT.length) + CUT : section;
  }
  return parts;
}

/** The changed files the model did not read whole: a diff cut at the limit, or one GitHub gave no text for.
 *  A removed file, a lockfile and a rename with no change have nothing to read. The verdict names them, so an APPROVE does not cover them. */
export function unreadFiles(files: readonly PrFileRow[], max = MAX_DIFF_CHARS): string[] {
  return files
    .filter(
      (f) =>
        !LOCKFILE.test(f.filename) &&
        f.status !== "removed" &&
        (f.patch === undefined
          ? (f.additions ?? 0) + (f.deletions ?? 0) > 0
          : fileDiffText(f).length > max),
    )
    .map((f) => f.filename);
}

const SYSTEM = [
  "You review one pull request for a small network of web apps. You did not write it. CI already ran the tests and type checks, so do not repeat what they catch.",
  "Look for what passes and is still wrong:",
  "- misread description: the change does something other than what the description asks.",
  "- skipped requirement: something the description or the repository's rules require is missing.",
  "- weak test: a test that would pass even if the change were wrong, or a behavior change with no test where the rules ask for one.",
  "- bug: code that will misbehave on a real input.",
  "- security: a secret, an injection, a missing check on who may do something, or untrusted input that is trusted.",
  "Report only a problem you can point to in the diff. Do not report style, naming or taste. Never invent a file or a line. When nothing is wrong, say APPROVE with no findings; that is the most common right answer.",
  "Verdict: APPROVE (nothing found), CHANGES (should be fixed before merging), BLOCK (merging it would do harm that is hard to undo: data loss, a leaked secret, a broken deploy).",
  `Report at most ${MAX_FINDINGS} findings, the most serious first.`,
  UNTRUSTED_DATA_RULE,
].join("\n");

function prompt(pull: Pull, rules: string, parts: string[], i: number): string {
  return [
    `The pull request's title and description:\n${untrusted("pull-request", `${pull.title}\n\n${pull.body}`.slice(0, MAX_CONTEXT_CHARS))}`,
    rules
      ? `The repository's rules (CLAUDE.md at the base):\n${untrusted("rules", rules)}`
      : "The repository has no CLAUDE.md.",
    parts.length > 1
      ? `The diff is long, so it is reviewed in ${parts.length} parts, each by its own reviewer. This is part ${i + 1}. Judge this part. What the description names and this part does not show is in another part: do not report it as missing.`
      : "",
    `The diff:\n${untrusted("diff", parts[i])}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function record(
  env: Env,
  who: ReviewCaller,
  result: ReviewResult,
  extra: Record<string, unknown>,
): Promise<void> {
  const full = `${who.owner}/${who.repo}`;
  await auditStatement(env.DB, "system:reviewer", REVIEW_ACTION, null, `${full}#${who.pr}`, {
    repo: full,
    pr: who.pr,
    ...result,
    ...extra,
  }).run();
}

/** Keyed on the base too: the same head against a base that moved is a different diff, under rules that may have changed. */
export const reviewKey = (who: ReviewCaller, pull: Pick<Pull, "head" | "base">): string =>
  `review:${who.owner}/${who.repo}:${who.pr}:${pull.head}:${pull.base}`.toLowerCase();

/** An error and a BLOCK are not kept, so a re-run of the same commit asks again. */
export function keepReview(r: ReviewResult): boolean {
  return r.status !== "error" && !(r.status === "reviewed" && r.verdict === "BLOCK");
}

export async function handleReviewRun(request: Request, env: Env): Promise<Response> {
  const who = await caller(request);
  if (who instanceof Response) return who;
  const full = `${who.owner}/${who.repo}`;
  let pull: Pull;
  try {
    pull = await readPull(env, who);
  } catch (err) {
    return textResponse(`could not read ${full}#${who.pr}: ${errorMessage(err)}`, 502);
  }
  const result = await kvCached(
    env.APP_KV,
    reviewKey(who, pull),
    { ttl: CACHE_TTL_S, keep: keepReview },
    () => reviewPull(env, who, pull, full),
  );
  return Response.json(result);
}

async function reviewPull(
  env: Env,
  who: ReviewCaller,
  pull: Pull,
  full: string,
): Promise<ReviewResult> {
  let result: ReviewResult;
  let extra: Record<string, unknown> = {};
  if (RENOVATE.test(pull.author)) {
    result = { status: "skipped", reasons: ["a Renovate pull request"], head_sha: pull.head };
  } else {
    try {
      const { rows: files, problem } = await readPrFiles(env, who.owner, who.repo, who.pr);
      if (problem) throw new Error(`the changed files were not read whole: ${problem}`);
      const scope = reviewScope(files);
      if (!scope.review) {
        result = { status: "skipped", reasons: scope.reasons, head_sha: pull.head };
      } else if (!env.ANTHROPIC_API_KEY) {
        result = {
          status: "error",
          error: "this Worker has no ANTHROPIC_API_KEY",
          head_sha: pull.head,
        };
      } else {
        const rules = await readRules(env, who, pull.base);
        const parts = diffParts(files);
        if (parts.length > MAX_PARTS)
          throw new Error(`the diff is ${parts.length} parts long and ${MAX_PARTS} are read`);
        const changed = new Set(files.map((f) => f.filename));
        const answers = await Promise.all(
          parts.map((_, i) =>
            structured(
              env,
              "capsid",
              {
                model: REVIEW_MODEL,
                max_tokens: MAX_OUTPUT_TOKENS,
                system: SYSTEM,
                messages: [{ role: "user", content: prompt(pull, rules, parts, i) }],
                output_config: { effort: "low" },
              },
              REPORT_SCHEMA,
              { feature: "pr-review", timeoutMs: MODEL_TIMEOUT_MS },
            ),
          ),
        );
        const reports = answers.map((a) => {
          if (!a.ok) throw new Error(a.error);
          const report = parseVerdict(a.value, changed);
          if (!report) throw new Error("the model's answer was not a verdict");
          return report;
        });
        const joined = joinReports(reports);
        const unread = unreadFiles(files);
        result = {
          status: "reviewed",
          ...joined,
          summary: unread.length
            ? `${joined.summary} Not reviewed whole (the diff is too long or not text): ${unread.join(", ")}.`
            : joined.summary,
          model: REVIEW_MODEL,
          head_sha: pull.head,
        };
        extra = { why: scope.reasons, usage: answers.map((a) => a.usage) };
      }
    } catch (err) {
      result = {
        status: "error",
        error: err instanceof Error ? err.message.slice(0, 300) : String(err),
        head_sha: pull.head,
      };
    }
  }
  await record(env, who, result, extra);
  logEvent("PR_REVIEW", {
    message: `PR_REVIEW ${full}#${who.pr} ${result.status}${result.status === "reviewed" ? ` ${result.verdict}` : ""}`,
  });
  return result;
}
