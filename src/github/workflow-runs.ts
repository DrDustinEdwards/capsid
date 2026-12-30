import type { RepoEnv as Env } from "../env";
import { mapLimit } from "../map-limit";
import { forbiddenMessage, ghFetch, resolveRepo } from "./client";

const ACTIONS_READ_MISSING =
  "ci: the capsid-repo-access GitHub App lacks Actions: Read. Add that permission in the App settings and accept the installation prompt, then retry.";

interface CiRun {
  id: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  event: string;
  created_at: string;
  html_url: string;
  head_branch: string | null;
}

// One workflow's newest completed runs on the repo's default branch and on its v* release tags, newest first.
interface WorkflowRuns {
  name: string;
  path: string;
  runs: Array<{
    id: number;
    head_sha: string;
    status: string;
    conclusion: string | null;
    event: string;
    created_at: string;
    url: string;
  }>;
}

export interface DefaultBranchWorkflows {
  repo: string;
  branch: string;
  workflows: WorkflowRuns[];
}

// Enough that a workflow failing every few minutes still shows a red streak past CI_RED_HOURS.
const WORKFLOW_RUNS_READ = 30;
const WORKFLOW_READ_CONCURRENCY = 3;
// GitHub cannot filter runs to tags, so read the largest page: a workflow that tags and also runs on branch pushes keeps its tag run inside it far longer than 10.
const TAG_PUSH_RUNS_READ = 100;
const RELEASE_TAG = /^v\d/;

/**
 * Every active workflow of a repo with its newest completed runs on the default branch. Read per
 * workflow, never as one list of the repo's runs: a repo's busy workflows would push a daily or weekly
 * schedule out of any single page, and a red schedule would hide behind the newest green run of
 * another workflow. An archived repo runs nothing, so it has no workflows.
 */
export async function defaultBranchWorkflows(
  env: Env,
  namespace: string,
  repoSelector: string,
): Promise<DefaultBranchWorkflows> {
  const { owner, repo, full } = await resolveRepo(env, namespace, repoSelector);
  const info = await ghFetch(env, owner, repo, `/repos/${owner}/${repo}`);
  if (!info.ok) throw new Error(`repo lookup failed for ${full} (${info.status})`);
  const { default_branch: branch, archived } = (await info.json()) as {
    default_branch: string;
    archived?: boolean;
  };
  if (archived) return { repo: full, branch, workflows: [] };
  const listed = await ghFetch(
    env,
    owner,
    repo,
    `/repos/${owner}/${repo}/actions/workflows?per_page=100`,
  );
  if (listed.status === 403) throw new Error(forbiddenMessage(listed, ACTIONS_READ_MISSING));
  if (!listed.ok) throw new Error(`workflow list failed for ${full} (${listed.status})`);
  const { workflows } = (await listed.json()) as {
    workflows: Array<{ id: number; name: string; path: string; state: string }>;
  };
  // Dynamic workflows (Dependabot, Pages) have no file under .github/workflows and no run to fix there.
  const active = workflows.filter(
    (w) => w.state === "active" && w.path.startsWith(".github/workflows/"),
  );
  const read = await mapLimit(active, WORKFLOW_READ_CONCURRENCY, async (w) => {
    const base = `/repos/${owner}/${repo}/actions/workflows/${w.id}/runs?status=completed`;
    const [onBranch, pushes] = await Promise.all([
      ghFetch(
        env,
        owner,
        repo,
        `${base}&branch=${encodeURIComponent(branch)}&per_page=${WORKFLOW_RUNS_READ}`,
      ),
      ghFetch(env, owner, repo, `${base}&event=push&per_page=${TAG_PUSH_RUNS_READ}`),
    ]);
    if (!onBranch.ok) throw new Error(`runs of ${w.path} failed for ${full} (${onBranch.status})`);
    if (!pushes.ok) throw new Error(`runs of ${w.path} failed for ${full} (${pushes.status})`);
    const { workflow_runs } = (await onBranch.json()) as { workflow_runs: CiRun[] };
    const pushed = ((await pushes.json()) as { workflow_runs: CiRun[] }).workflow_runs;
    // A workflow started by a v* tag push (a release, bump-consumers) records the tag as its head
    // branch, so the default-branch read never sees it and its newest run there can be months old.
    const tagRuns = pushed.filter((r) => r.head_branch !== null && RELEASE_TAG.test(r.head_branch));
    const runs = [...workflow_runs, ...tagRuns]
      .filter((r, i, all) => all.findIndex((o) => o.id === r.id) === i)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, WORKFLOW_RUNS_READ);
    return {
      name: w.name,
      path: w.path,
      runs: runs.map((r) => ({
        id: r.id,
        head_sha: r.head_sha,
        status: r.status,
        conclusion: r.conclusion,
        event: r.event,
        created_at: r.created_at,
        url: r.html_url,
      })),
    };
  });
  return { repo: full, branch, workflows: read };
}
