import type { Env } from "./env";
import { ghFetch, mappedRepos } from "./github/client";
import { ciVerdict, readAllPages, readCheckRuns } from "./github/pr-files";
import { readSnapshot } from "./ops-snapshot";
import { externalFence } from "./provenance";
import { board } from "./board";
import { mapLimit } from "./map-limit";
import type { PortalPr } from "./ops-types/board";

import { errorMessage } from "@dustinedwards/site-runtime/log";
// WHAT NEEDS ME (capsid/research/design-mcp-servers.md, section 3: "the ruling's 'what needs me'":
// all open PRs across repos with CI and conflicts).

const PRS_PER_REPO = 30;
const PRS_TOTAL = 120;
const REPOS_MAX = 60;
const LIST_MAX_PAGES = 1;
const CHECKS_MAX_PAGES = 5;
// GitHub reads wait on the network; with 40-odd open pull requests, one at a time ran past the
// client's 60 seconds.
const REPOS_AT_ONCE = 4;
const PRS_AT_ONCE = 4;

interface RawPr {
  number: number;
  html_url: string;
  title: string;
  draft?: boolean;
  created_at: string;
  user?: { login?: string } | null;
  head: { sha: string; ref: string };
}

async function openPrs(
  env: Env,
  namespace: string,
  full: string,
  notChecked: string[],
): Promise<PortalPr[]> {
  const [owner, repo] = full.split("/");
  const listed = await readAllPages<RawPr>(
    env,
    owner,
    repo,
    `/repos/${owner}/${repo}/pulls?state=open&per_page=${PRS_PER_REPO}`,
    (page) => page as RawPr[],
    LIST_MAX_PAGES,
  );
  if (listed.problem) notChecked.push(`${full} open pull requests: ${listed.problem}`);
  if (listed.items.length > PRS_PER_REPO)
    notChecked.push(
      `${full}: ${listed.items.length - PRS_PER_REPO} open pull requests beyond the first ${PRS_PER_REPO} were not read`,
    );
  return mapLimit(listed.items.slice(0, PRS_PER_REPO), PRS_AT_ONCE, async (pr) => {
    // A read that throws costs this pull request's checks or mergeability, never the repo's list.
    const checks = await readCheckRuns(env, owner, repo, pr.head.sha, CHECKS_MAX_PAGES).catch(
      (err: unknown) => ({ items: [], problem: errorMessage(err) }),
    );
    const verdict = checks.problem
      ? { conclusion: null, note: `check runs not read: ${checks.problem}` }
      : ciVerdict(checks.items);
    // The list does not carry mergeability; one read of the pull request does. GitHub
    // computes it lazily, so a null mergeable is "not known yet", never "no conflict".
    let conflict: boolean | null = null;
    try {
      const one = await ghFetch(env, owner, repo, `/repos/${owner}/${repo}/pulls/${pr.number}`);
      if (one.ok) {
        const detail = (await one.json()) as {
          mergeable?: boolean | null;
          mergeable_state?: string;
        };
        conflict =
          detail.mergeable_state === "dirty" ? true : detail.mergeable === true ? false : null;
      } else {
        await one.body?.cancel();
        notChecked.push(`${full}#${pr.number} mergeability: ${one.status}`);
      }
    } catch (err) {
      notChecked.push(`${full}#${pr.number} mergeability: ${errorMessage(err)}`);
    }
    return {
      repo: full,
      namespace,
      number: pr.number,
      url: pr.html_url,
      // The pull request's author wrote its title: relayed fenced, as data (src/provenance.ts).
      title: externalFence("github-pr", `${full}#${pr.number}`, pr.title, 200),
      author: pr.user?.login ?? null,
      draft: pr.draft === true,
      created_at: pr.created_at,
      ci: verdict.conclusion,
      ci_note: verdict.note,
      conflict,
    } satisfies PortalPr;
  });
}

export async function readOpenPrs(
  env: Env,
  notChecked: string[],
): Promise<{ prs: PortalPr[]; repos_read: number }> {
  let repos: Array<{ namespace: string; repo: string }> = [];
  try {
    repos = await mappedRepos(env.DB, notChecked);
  } catch (err) {
    notChecked.push(`the namespace mapping: ${errorMessage(err)}`);
  }
  if (repos.length > REPOS_MAX)
    notChecked.push(`${repos.length - REPOS_MAX} mapped repos were not read`);
  const lists = await mapLimit(repos.slice(0, REPOS_MAX), REPOS_AT_ONCE, ({ namespace, repo }) =>
    openPrs(env, namespace, repo, notChecked).catch((err: unknown) => {
      notChecked.push(`${repo}: ${errorMessage(err)}`);
      return [];
    }),
  );
  const all = lists.flat();
  if (all.length > PRS_TOTAL)
    notChecked.push(
      `${all.length - PRS_TOTAL} open pull requests past ${PRS_TOTAL} are not listed`,
    );
  const prs = all.slice(0, PRS_TOTAL);
  return { prs, repos_read: Math.min(repos.length, REPOS_MAX) };
}

export async function whatsNext(env: Env, now: Date = new Date()) {
  const notChecked: string[] = [];
  const { prs, repos_read } = await readOpenPrs(env, notChecked);

  let checks: Array<{ id: string; state: string; findings: string[] }> = [];
  let passAt: string | null = null;
  try {
    const snapshot = await readSnapshot(env);
    passAt = snapshot?.pass_at ?? null;
    checks = (snapshot?.checks ?? []).filter((c) => c.state !== "clear");
    if (!snapshot) notChecked.push("the watcher has written no pass yet");
  } catch (err) {
    notChecked.push(`the watcher's last pass: ${errorMessage(err)}`);
  }

  const coordinator = await board(env, prs, notChecked, now);

  return {
    as_of: now.toISOString(),
    ...coordinator,
    pull_requests: {
      all: prs,
      repos_read,
    },
    checks: { pass_at: passAt, failing: checks },
    not_checked: notChecked,
  };
}
