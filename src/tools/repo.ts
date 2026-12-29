import { action } from "./tool";
import { z } from "zod";
import { ciStatus } from "../github/actions";
import {
  listRepoTree,
  readRepoFile,
  readRepoFiles,
  REPO_BATCH_MAX_FILES,
} from "../github/contents";
import { REPO_HISTORY_DEFAULT_LIMIT, REPO_HISTORY_MAX_LIMIT, repoHistory } from "../github/history";
import { pruneMergedBranches } from "../github/prune";
import { deleteBranch, HeadMovedError, managePr, repoRefs, repoSettings } from "../github/refs";
import { searchAllRepos, searchCode } from "../github/search";
import {
  bounded,
  DEFAULT_SCAN_FILES,
  DEFAULT_SCAN_RESULTS,
  gitSha,
  MAX_CI_NAME,
  MAX_PATH,
  MAX_QUERY,
  MAX_REF,
  MAX_SCAN_CAP,
  nsName,
  repoSelector,
} from "../limits";
import { fail, type ToolCtx } from "./docs";
import { tagRelease } from "../github/releases";
import { repoGuards } from "./repo-guards";

// Rethrown, so the call reports it as a refusal.
function headMovedRefusal(number: number) {
  return (err: unknown): never => {
    if (err instanceof HeadMovedError) {
      throw new Error(
        `merge refused, nothing was merged: the head of pull request ${number} moved and is no longer ${err.expectedSha}. Read the pull request again, review the new head, and merge with its sha. Detail: ${err.message}`,
      );
    }
    throw err;
  };
}

export function repoActions(ctx: ToolCtx) {
  const { env } = ctx;
  const { guardedRead, guardedWrite } = repoGuards(ctx);

  const REPO_ARG =
    "A label of this namespace, or any repo a namespace maps by owner/name or name. Defaults to the primary repo.";

  return {
    list_repo_tree: action(
      {
        namespace: nsName,
        path: bounded(MAX_PATH).optional(),
        ref: bounded(MAX_REF).optional(),
        repo: repoSelector.optional().describe(REPO_ARG),
      },
      ({ namespace, path, ref, repo }, at) =>
        guardedRead(at, namespace, repo, () => listRepoTree(env, namespace, path ?? "", ref, repo)),
    ),

    read_repo_file: action(
      {
        namespace: nsName,
        path: bounded(MAX_PATH).optional(),
        paths: z
          .array(bounded(MAX_PATH))
          .max(REPO_BATCH_MAX_FILES)
          .optional()
          .describe(
            `Up to ${REPO_BATCH_MAX_FILES} paths, read independently. Alternative to path, not combinable with it.`,
          ),
        ref: bounded(MAX_REF).optional(),
        repo: repoSelector.optional().describe(REPO_ARG),
      },
      ({ namespace, path, paths, ref, repo }, at) =>
        guardedRead(at, namespace, repo, () => {
          // EXACTLY ONE OF THE TWO: accepting both and preferring one would make the ignored argument
          // invisible.
          if (path && paths)
            throw new Error(
              "read_repo_file: pass path for one file or paths for several, not both",
            );
          if (!path && !paths)
            throw new Error("read_repo_file: pass path for one file, or paths for several");
          return paths
            ? readRepoFiles(env, namespace, paths, ref, repo)
            : readRepoFile(env, namespace, path as string, ref, repo);
        }),
    ),

    search_code: action(
      {
        query: bounded(MAX_QUERY),
        namespace: nsName,
        path_prefix: bounded(MAX_PATH)
          .optional()
          .describe("Only scan files whose path starts with this prefix, e.g. 'app/lib/billing'."),
        ref: bounded(MAX_REF)
          .optional()
          .describe("Branch, tag, or sha to search. Defaults to the default branch."),
        max_results: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`Defaults to ${DEFAULT_SCAN_RESULTS}, at most ${MAX_SCAN_CAP}.`),
        max_files: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `Defaults to ${DEFAULT_SCAN_FILES}. Each file is one GitHub request; resume with start.`,
          ),
        start: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("The previous result's next_start, to resume a truncated scan."),
        repo: repoSelector.optional().describe(REPO_ARG),
        all_repos: z
          .boolean()
          .optional()
          .describe(
            "Search every mapped repo you may read. Not combinable with repo, ref or start.",
          ),
      },
      (
        { query, namespace, path_prefix, ref, max_results, max_files, start, repo, all_repos },
        at,
      ) =>
        guardedRead(at, namespace, repo, () => {
          if (!all_repos)
            return searchCode(env, namespace, query, {
              pathPrefix: path_prefix,
              ref,
              maxResults: max_results,
              maxFiles: max_files,
              start,
              repoSelector: repo,
            });
          if (repo || ref || start)
            throw new Error("search_code: all_repos takes no repo, ref or start");
          return searchAllRepos(env, query, {
            pathPrefix: path_prefix,
            maxResults: max_results,
            maxFiles: max_files,
            readable: (m) =>
              ctx.scope({
                ...at,
                namespace: m.namespace,
                repo: m.repo,
              }) === null,
          });
        }),
    ),

    merge: managePrAction("merge"),
    close: managePrAction("close"),

    ci_status: action(
      {
        namespace: nsName,
        repo: repoSelector.optional().describe(REPO_ARG),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("How many recent runs to return (default 10, max 20)."),
        ref: bounded(MAX_REF)
          .optional()
          .describe(
            "Narrow to one branch or head sha. A hex object name is filtered as a sha, anything else as a branch.",
          ),
        run_id: z.number().int().positive().optional().describe("Only this run."),
        jobs: z.boolean().optional().describe("With run_id: every job of the run, with its steps."),
        job: bounded(MAX_CI_NAME)
          .optional()
          .describe("With run_id: one job, by name or numeric id."),
        step: bounded(MAX_CI_NAME)
          .optional()
          .describe("With job: one step, by name or number, and its log for a write-grant caller."),
      },
      ({ namespace, repo, limit, ref, run_id, jobs, job, step }, at) =>
        // A build log carries whatever the workflow echoed, so a read-only caller gets none; asked of
        // checkScope, and the same answer gates the failed-run tail and a step's log.
        guardedRead(at, namespace, repo, (resolved) =>
          ciStatus(env, namespace, repo, {
            limit,
            logTail:
              ctx.scope({
                ...at,
                namespace: resolved.namespace,
                grant: "write",
              }) === null,
            ref,
            runId: run_id,
            jobs,
            job,
            step,
          }),
        ),
    ),

    repo_refs: action(
      { namespace: nsName, repo: repoSelector.optional().describe(REPO_ARG) },
      ({ namespace, repo }, at) =>
        guardedRead(at, namespace, repo, () => repoRefs(env, namespace, repo)),
    ),

    repo_settings: action(
      { namespace: nsName, repo: repoSelector.optional().describe(REPO_ARG) },
      ({ namespace, repo }, at) =>
        guardedRead(at, namespace, repo, () => repoSettings(env, namespace, repo)),
    ),

    repo_history: action(
      {
        namespace: nsName,
        ref: bounded(MAX_REF).optional().describe("Commits on this branch, tag or sha."),
        base: bounded(MAX_REF).optional().describe("Comparison base. Requires head."),
        head: bounded(MAX_REF).optional().describe("Comparison head. Requires base."),
        sha: gitSha.optional().describe("One commit, in full."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `How many commits (default ${REPO_HISTORY_DEFAULT_LIMIT}, max ${REPO_HISTORY_MAX_LIMIT}).`,
          ),
        patch: z.boolean().optional().describe("Include patch bodies, budgeted. Off by default."),
        repo: repoSelector.optional().describe(REPO_ARG),
      },
      ({ namespace, ref, base, head, sha, limit, patch, repo }, at) =>
        guardedRead(at, namespace, repo, () =>
          repoHistory(env, namespace, { ref, base, head, sha, limit, patch }, repo),
        ),
    ),

    delete_branch: action(
      {
        namespace: nsName,
        branch: bounded(MAX_REF)
          .optional()
          .describe("The branch to delete. Omit when merged is true."),
        force: z
          .boolean()
          .optional()
          .describe(
            "Lift the open-PR refusal. Requires the can_merge flag. Does NOT lift the default-branch refusal.",
          ),
        merged: z
          .boolean()
          .optional()
          .describe(
            "Prune the merged branches instead of deleting one: a preview unless confirm is true.",
          ),
        confirm: z
          .boolean()
          .optional()
          .describe(
            "With merged: actually delete the branches the preview lists. Without it nothing is deleted.",
          ),
        keep: z
          .array(bounded(MAX_REF))
          .max(100)
          .optional()
          .describe(
            "With merged: branch names to leave alone this call even if they would be pruned.",
          ),
        repo: repoSelector.optional().describe(REPO_ARG),
      },
      ({ namespace, branch, force, merged, confirm, keep, repo }, at) => {
        if (merged === true) {
          if (branch !== undefined)
            return Promise.resolve(fail("delete_branch takes branch or merged:true, not both."));
          if (force === true)
            return Promise.resolve(
              fail("delete_branch merged does not take force: it never lifts a refusal."),
            );
          return guardedWrite(
            at,
            "delete_branch",
            namespace,
            (checked) => pruneMergedBranches(env, namespace, { confirm, keep }, checked),
            { repo },
          );
        }
        if (confirm !== undefined || keep !== undefined)
          return Promise.resolve(fail("confirm and keep apply only with merged:true."));
        if (branch === undefined)
          return Promise.resolve(
            fail("delete_branch needs a branch, or merged:true to prune the merged ones."),
          );
        return guardedWrite(
          at,
          "delete_branch",
          namespace,
          (checked) => deleteBranch(env, namespace, branch, { force }, checked),
          { force, repo },
        );
      },
    ),

    tag: tagAction(false),
    release: tagAction(true),
  };

  // Strict: close refuses merge's sha and merge_method rather than dropping them.
  function managePrAction(kind: "merge" | "close") {
    const shape = {
      namespace: nsName,
      number: z.number().int().positive(),
      ...(kind === "merge"
        ? {
            merge_method: z.enum(["merge", "squash", "rebase"]).optional(),
            sha: gitSha
              .optional()
              .describe("The head sha you reviewed; the merge is refused if the head moved."),
          }
        : {}),
      repo: repoSelector.optional().describe(REPO_ARG),
    };
    return action(
      shape,
      (args, at) => {
        const { namespace, number, repo } = args;
        const { merge_method, sha } = args as {
          merge_method?: "merge" | "squash" | "rebase";
          sha?: string;
        };
        return guardedWrite(
          at,
          "manage_pr",
          namespace,
          (checked) =>
            managePr(env, namespace, number, kind, merge_method ?? "squash", checked, sha).catch(
              headMovedRefusal(number),
            ),
          { repo },
        );
      },
      true,
    );
  }

  function tagAction(publishRelease: boolean) {
    return action(
      {
        namespace: nsName,
        tag: bounded(64).describe("Such as v1.4.0 or 1.4.0-rc.1."),
        sha: gitSha.optional().describe("The commit to tag. Not combinable with ref."),
        ref: bounded(MAX_REF).optional().describe("A branch whose head is tagged."),
        changelog: bounded(MAX_PATH)
          .optional()
          .describe("Where a release's notes are read. Defaults to CHANGELOG.md."),
        repo: repoSelector.optional().describe(REPO_ARG),
      },
      ({ namespace, tag, sha, ref, changelog, repo }, at) =>
        guardedWrite(
          at,
          "tag_release",
          namespace,
          (checked) =>
            tagRelease(
              env,
              namespace,
              { tag, sha, ref, publishRelease, changelogPath: changelog ?? "CHANGELOG.md" },
              checked,
            ),
          { repo },
        ),
    );
  }
}
