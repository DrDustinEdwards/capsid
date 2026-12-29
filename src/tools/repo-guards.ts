import { fail, ok, type ToolCtx } from "./docs";
import { repoWriteFlags } from "../scope";
import type { Served } from "./tool";
import { resolveRepo, type RepoRef } from "../github/client";
import { auditStatement } from "../store-guards";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";

// Every repo mutation goes through guardedWrite (test/blast-radius.test.ts).
export function repoGuards(ctx: ToolCtx) {
  const { env, db, actor } = ctx;

  // The registrar can only compare a fully qualified owner/name, so the selector is resolved
  // against the namespace mapping here: without it, an admin remap of a primary would silently
  // redirect every driver scoped to the old repo. One D1 read per repo call.
  const guardedRead = async (
    at: Served,
    namespace: string,
    selector: string | undefined,
    fn: (resolved: RepoRef) => Promise<unknown>,
  ) => {
    const resolved = await resolveRepo(env, namespace, selector);
    const refusal = ctx.scope({ ...at, namespace: resolved.namespace, repo: resolved.full });
    if (refusal) return fail(refusal);
    return ok(await fn(resolved));
  };

  // The whole result (including the resolved repo) goes into params, so a misdirected write is
  // diagnosable from the log.
  // action names the audit row; at is the served tool and action, so an agent minted
  // ["capsid_close_pr", "capsid_close_pr.delete_branch"] cannot merge.
  const guardedWrite = async (
    at: Served,
    action: string,
    namespace: string,
    // Given the repo the scope was asked about, as owner/name: the write selects it by that, so a
    // mapping changed in between cannot send it elsewhere.
    fn: (repo: string) => Promise<Record<string, unknown>>,
    // The registrar cannot have checked these: a forced branch delete needs can_merge and a plain
    // one does not.
    intent: { force?: boolean; repo?: string } = {},
  ) => {
    // Resolved first, so the repos axis is asked about the repo this write reaches.
    const resolved = await resolveRepo(env, namespace, intent.repo);
    const refusal = ctx.scope({
      ...at,
      namespace: resolved.namespace,
      repo: resolved.full,
      grant: "write",
      flags: repoWriteFlags(at.tool, at.action, intent),
    });
    if (refusal) return fail(refusal);
    const result = await fn(resolved.full);
    // The mutation already landed and GitHub cannot join a D1 transaction, so a failed audit INSERT
    // is a warning on a success: reporting failure would invite a retry into a second commit.
    try {
      await auditStatement(db, actor, action, resolved.namespace, null, result, ctx.client).run();
    } catch (err) {
      logEvent(
        "AUDIT_INSERT_FAILED",
        {
          message: `AUDIT_INSERT_FAILED ${action} ${resolved.namespace}/: ${errorMessage(err)}`,
        },
        { level: "error" },
      );
      return ok({
        ...result,
        audit_warning:
          `THE ${action} SUCCEEDED and is described by this result, but the audit_log row could not be written: ` +
          `${errorMessage(err)}. Do not retry this call; the change is already made.`,
      });
    }
    return ok(result);
  };

  return { guardedRead, guardedWrite };
}
