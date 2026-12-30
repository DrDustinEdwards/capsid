import type { Env } from "./env";
import { ghFetch } from "./github/client";
import {
  deletePruneCandidates,
  readPrunePlan,
  type PruneCandidate,
  type PruneKept,
  type PrunePlan,
} from "./github/prune";
import type { MaintenanceItem } from "./maintenance";
import { auditStatement } from "./store-guards";
import { DAY_MS } from "./time";

import { errorMessage } from "@dustinedwards/site-runtime/log";

const branches = (n: number, what = "") =>
  `${n} ${what ? `${what} ` : ""}${n === 1 ? "branch" : "branches"}`;
// The branch rule: a merged branch is deleted daily; an unmerged one only with no open pull request,
// no commit for UNMERGED_DAYS, and its tip first seen here that long ago (a commit date is the author's
// machine's, so an old commit pushed today is new); one with commits after its merge never, and it is listed. At most
// PRUNE_CAP per repo per run, each tip re-read first and audit-logged with its sha and restore
// command before the delete. A keep list in APP_KV names branches never pruned and never listed.

/** The auto-prune is on unless the seat sets this key to "off". */
export const PRUNE_SWITCH_KEY = "maintenance:prune-merged";
export const BRANCH_KEEP_KEY = "maintenance:branch-keep";
/** When each unmerged tip was first seen: { "owner/repo": { "branch sha": ISO time } }. */
export const BRANCH_SEEN_KEY = "maintenance:branch-seen";

export const PRUNE_CAP = 25;
const STALE_DAYS = 30;
const UNMERGED_DAYS = 14;
// Commit dates read per repo per run; more stale candidates are listed as not checked.
const AGE_READS_PER_REPO = 30;
const MAX_ITEMS_PER_RULE = 50;
const SYSTEM_ACTOR = "system:maintenance";
export const PRUNE_AUDIT_ACTION = "maintenance-prune-branch";

interface BranchSettings {
  prune: boolean;
  keep: Record<string, string[]>;
  seen: Record<string, Record<string, string>>;
}

export interface BranchReaders {
  /** The plan for the namespace's repo, keep list applied. Throws when a list could not be read. */
  plan(namespace: string, keep: string[]): Promise<PrunePlan>;
  committedAt(plan: PrunePlan, sha: string): Promise<string>;
  /** Delete up to `cap` candidates, each tip re-read first and `record`ed before its delete. */
  prune(
    plan: PrunePlan,
    cap: number,
    record: (c: PruneCandidate) => Promise<void>,
  ): Promise<{ deleted: PruneCandidate[]; skipped: PruneKept[]; remaining: number }>;
}

/**
 * The switch, the keep list and the first-seen times. A keep list that is not a JSON object of string
 * arrays, or first-seen times that are not JSON, throws, so the pass says the branches were not checked rather than prune without it.
 */
async function readBranchSettings(kv: KVNamespace): Promise<BranchSettings> {
  const [switchRaw, keepRaw, seenRaw] = await Promise.all([
    kv.get(PRUNE_SWITCH_KEY),
    kv.get(BRANCH_KEEP_KEY),
    kv.get(BRANCH_SEEN_KEY),
  ]);
  const keep: Record<string, string[]> = {};
  if (keepRaw) {
    const parsed: unknown = JSON.parse(keepRaw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error(`${BRANCH_KEEP_KEY} is not a JSON object`);
    for (const [ns, names] of Object.entries(parsed)) {
      if (!Array.isArray(names) || names.some((n) => typeof n !== "string"))
        throw new Error(`${BRANCH_KEEP_KEY}.${ns} is not a list of branch names`);
      keep[ns] = names as string[];
    }
  }
  const seen = seenRaw ? (JSON.parse(seenRaw) as BranchSettings["seen"]) : {};
  return { prune: switchRaw !== "off", keep, seen };
}

const days = (ms: number): number => Math.floor(ms / DAY_MS);

export async function gatherBranchItems(
  env: Env,
  namespaces: readonly string[],
  readers: BranchReaders,
  now: Date,
): Promise<{ items: MaintenanceItem[]; read: Record<string, number>; pruned: number }> {
  const items: MaintenanceItem[] = [];
  const read: Record<string, number> = {};
  let pruned = 0;

  let settings: BranchSettings;
  try {
    settings = await readBranchSettings(env.APP_KV);
  } catch (err) {
    const why = `the prune switch, keep list or first-seen times could not be read: ${errorMessage(err)}`;
    return { items: namespaces.map((ns) => notChecked(ns, why)), read, pruned };
  }

  for (const namespace of namespaces) {
    let plan: PrunePlan;
    try {
      plan = await readers.plan(namespace, settings.keep[namespace] ?? []);
    } catch (err) {
      items.push(notChecked(namespace, errorMessage(err)));
      continue;
    }
    read[namespace] = plan.branchesRead;
    let prunedHere = 0;
    // A failed audit write stops the deletes and the pass.
    const record = async (c: PruneCandidate) => {
      await auditStatement(env.DB, SYSTEM_ACTOR, PRUNE_AUDIT_ACTION, namespace, null, {
        repo: plan.repo,
        branch: c.branch,
        sha: c.sha,
        pr: c.pr,
        restore: restore(c),
      }).run();
    };

    for (const k of plan.kept.filter((k) => k.afterMerge).slice(0, MAX_ITEMS_PER_RULE))
      items.push({
        rule: "branch-merged",
        namespace,
        line: `${plan.repo} branch ${k.branch} has commits after pull request #${k.afterMerge} merged (tip ${k.sha}), so it is never deleted: open a pull request for them, or delete it.`,
      });

    if (settings.prune) {
      const done = await readers.prune(plan, PRUNE_CAP, record);
      pruned += done.deleted.length;
      prunedHere = done.deleted.length;
      for (const c of done.deleted.slice(0, MAX_ITEMS_PER_RULE)) {
        items.push({
          rule: "branch-pruned",
          namespace,
          line: `${plan.repo} branch ${c.branch} was deleted: pull request #${c.pr} merged from its tip ${c.sha}. Put it back with ${restore(c)} if it was wanted.`,
        });
      }
      for (const s of done.skipped) {
        items.push({
          rule: "branch-merged",
          namespace,
          line: `${plan.repo} branch ${s.branch} is merged and was not pruned: ${s.reason}.`,
        });
      }
      if (done.remaining > 0) {
        items.push({
          rule: "branch-merged",
          namespace,
          line: `${branches(done.remaining, "more merged")} in ${plan.repo} wait for the next run (${PRUNE_CAP} are deleted per repo per run).`,
        });
      }
    } else if (plan.prune.length > 0) {
      for (const c of plan.prune.slice(0, MAX_ITEMS_PER_RULE)) {
        items.push({
          rule: "branch-merged",
          namespace,
          line: `${plan.repo} branch ${c.branch} is merged (pull request #${c.pr}, tip ${c.sha}): delete it, or keep-list it.`,
        });
      }
      items.push({
        rule: "branch-merged",
        namespace,
        line: `${branches(plan.prune.length, "merged")} in ${plan.repo} would be pruned; the auto-prune, on by default, is turned off, so none was deleted.`,
      });
    }

    if (!plan.openComplete) {
      items.push(
        notChecked(
          namespace,
          `the open pull request list of ${plan.repo} was not read in full, so no branch is listed as stale`,
        ),
      );
      continue;
    }
    const orphans = plan.kept.filter((k) => k.orphan);
    // Only today's orphans are kept, so a deleted branch leaves the record.
    const before = settings.seen[plan.repo] ?? {};
    const seen = Object.fromEntries(
      orphans.map((k) => {
        const tip = `${k.branch} ${k.sha}`;
        return [tip, before[tip] ?? now.toISOString()];
      }),
    );
    settings.seen[plan.repo] = seen;
    const seenFor = (s: { branch: string; sha: string }) =>
      now.getTime() - Date.parse(seen[`${s.branch} ${s.sha}`]!);
    const reading = orphans.slice(0, AGE_READS_PER_REPO);
    if (orphans.length > reading.length) {
      items.push(
        notChecked(
          namespace,
          `${branches(orphans.length - reading.length)} in ${plan.repo} with no open pull request had their age not read`,
        ),
      );
    }
    const stale: Array<{ branch: string; reason: string; age: number; sha: string; ms: number }> =
      [];
    for (const k of reading) {
      let at: string;
      try {
        at = await readers.committedAt(plan, k.sha);
      } catch (err) {
        items.push(
          notChecked(
            namespace,
            `the last commit of ${plan.repo} branch ${k.branch}: ${errorMessage(err)}`,
          ),
        );
        continue;
      }
      const ms = now.getTime() - Date.parse(at);
      if (!Number.isFinite(ms)) {
        items.push(
          notChecked(
            namespace,
            `the age of ${plan.repo} branch ${k.branch}: no usable commit date`,
          ),
        );
        continue;
      }
      stale.push({ branch: k.branch, reason: k.reason, age: days(ms), sha: k.sha, ms });
    }
    stale.sort((a, b) => b.ms - a.ms);

    if (settings.prune && plan.listsComplete) {
      const quiet = UNMERGED_DAYS * DAY_MS;
      const old = stale.filter((s) => s.ms >= quiet && seenFor(s) >= quiet);
      const budget = Math.max(0, PRUNE_CAP - prunedHere);
      const done =
        old.length === 0
          ? { deleted: [], skipped: [], remaining: 0 }
          : await readers.prune(
              { ...plan, prune: old.map((s) => ({ branch: s.branch, sha: s.sha, pr: null })) },
              budget,
              record,
            );
      pruned += done.deleted.length;
      const why = new Map(old.map((s) => [s.branch, s]));
      for (const c of done.deleted.slice(0, MAX_ITEMS_PER_RULE)) {
        const s = why.get(c.branch)!;
        items.push({
          rule: "branch-pruned",
          namespace,
          line: `${plan.repo} branch ${c.branch} was deleted: no open pull request and no commit for ${s.age} days (${s.reason}). Put it back with ${restore(c)} if it was wanted.`,
        });
      }
      for (const k of done.skipped)
        items.push({
          rule: "branch-stale",
          namespace,
          line: `${plan.repo} branch ${k.branch} is old and was not pruned: ${k.reason}.`,
        });
      if (done.remaining > 0) {
        items.push({
          rule: "branch-stale",
          namespace,
          line: `${branches(done.remaining, "more old")} in ${plan.repo} wait for the next run (${PRUNE_CAP} are deleted per repo per run).`,
        });
      }
      continue;
    }
    for (const s of stale.filter((x) => x.age > STALE_DAYS).slice(0, MAX_ITEMS_PER_RULE)) {
      items.push({
        rule: "branch-stale",
        namespace,
        line: `${plan.repo} branch ${s.branch} has had no commit for ${s.age} days (${s.reason}): delete it, open its pull request, or keep-list it.`,
      });
    }
  }
  // Unwritten, a tip counts as new again next pass, so it is kept longer; the pass's result stands.
  try {
    await env.APP_KV.put(BRANCH_SEEN_KEY, JSON.stringify(settings.seen));
  } catch (err) {
    items.push(notChecked("capsid", `the first-seen times were not saved: ${errorMessage(err)}`));
  }
  return { items, read, pruned };
}

const restore = (c: PruneCandidate) => `git push origin ${c.sha}:refs/heads/${c.branch}`;

function notChecked(namespace: string, problem: string): MaintenanceItem {
  return {
    rule: "branches-not-checked",
    namespace,
    line: `Branches in ${namespace} were not fully checked (${problem}): what is missing is not a clean result.`,
  };
}

export function githubBranchReaders(env: Env): BranchReaders {
  return {
    plan: (namespace, keep) => readPrunePlan(env, namespace, keep),
    async committedAt(plan, sha) {
      const resp = await ghFetch(
        env,
        plan.owner,
        plan.name,
        `/repos/${plan.owner}/${plan.name}/commits/${sha}`,
      );
      if (!resp.ok) {
        await resp.body?.cancel();
        throw new Error(`the commit read returned ${resp.status}`);
      }
      const commit = (await resp.json()) as { commit?: { committer?: { date?: string } } };
      const date = commit.commit?.committer?.date;
      if (!date) throw new Error("the commit carries no committer date");
      return date;
    },
    prune: (plan, cap, record) => deletePruneCandidates(env, plan, cap, record),
  };
}
