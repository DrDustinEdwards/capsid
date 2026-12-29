import { errorMessage } from "@dustinedwards/site-runtime/log";
import type { Env } from "./env";
import { readPortalPrs } from "./portal-board";
import { externalFence } from "./provenance";

// How long a start packet waits for the pull request read. The read is the Portal's, kept in KV
// for 15 minutes, so it is instant but for the first caller after it expires; a slow GitHub must
// not hold up every thread's start.
const WAIT_MS = 5000;

export interface PullRequestsHere {
  as_of: string | null;
  // Open pull requests in this namespace's repos, so a thread sees a sibling mid-change.
  open: Array<{
    repo: string;
    number: number;
    url: string;
    title: string;
    author: string | null;
    draft: boolean;
    created_at: string;
    ci: string | null;
    conflict: boolean | null;
  }>;
  // Pairs of them that change the same files, the older first.
  overlaps: Array<{ repo: string; pr: number; other: number; files: string[] }>;
  not_checked: string[];
}

// The namespace's slice of the coordinator board (whats_next), for capsid_start_session. It knows
// what is open, not whether a thread is still working on it: the board sees a thread start, not stop.
export async function pullRequestsHere(
  env: Env,
  namespace: string,
  // Whether the caller's repos axis reaches a repo: a namespace can map one the caller is not scoped to.
  mayRead: (repo: string) => boolean = () => true,
  now: Date = new Date(),
  waitMs: number = WAIT_MS,
): Promise<PullRequestsHere> {
  const empty = (why: string): PullRequestsHere => ({
    as_of: null,
    open: [],
    overlaps: [],
    not_checked: [why],
  });
  // Without the KV copy the read would go to GitHub on every start.
  if (!env.APP_KV) return empty("pull requests: no cache bound, not read");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = await Promise.race([
      readPortalPrs(env, now),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
      }),
    ]);
    if (!read) return empty("pull requests: the read was slow and was skipped; ask whats_next");
    const mine = read.prs.filter((p) => p.namespace === namespace && mayRead(p.repo));
    const repos = new Set(mine.map((p) => p.repo));
    return {
      as_of: read.as_of,
      open: mine.map((p) => ({
        repo: p.repo,
        number: p.number,
        url: p.url,
        // The author wrote the title: relayed fenced, as data (src/provenance.ts).
        title: externalFence("github-pr", `${p.repo}#${p.number}`, p.title, 200),
        author: p.author,
        draft: p.draft,
        created_at: p.created_at,
        ci: p.ci,
        conflict: p.conflict,
      })),
      overlaps: read.overlaps.filter((o) => repos.has(o.repo)),
      not_checked: read.not_checked.filter((n) => [...repos].some((r) => n.startsWith(r))),
    };
  } catch (err) {
    return empty(`pull requests: ${errorMessage(err)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
