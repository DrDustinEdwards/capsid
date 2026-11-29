import type { Env } from "./env";
import type { FetchLike } from "./http";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
import { readSiteRow } from "./ops-sites";
import type { SiteOperator } from "./ops-types/sites";
import { callLine, callOperator, toolRefusal, type OperatorCall } from "./site-operator";
import { auditStatement } from "./store-guards";
import { taskRunStatements } from "./task-runs";
import { limit } from "@dustinedwards/site-runtime/rate-limit";
import { rateLimiter } from "./http";

// ONE REPAIR, from the Portal, capsid_admin_run_controls or the watcher.

export const REPAIR_AUDIT_ACTION = "site-repair";
const PERSON_RULES = [{ limit: 1, windowSeconds: 2 * 60 }];
export const AUTO_PER_DAY = 4;
const WATCHER_RULES = [
  { limit: 1, windowSeconds: 30 * 60 },
  { limit: AUTO_PER_DAY, windowSeconds: 86_400 },
];

// One call of a site's rate limit, on the RateLimiter Durable Object: two minutes apart for a
// person, thirty and four a day for the watcher. Shared with the backups (src/site-backup.ts), so a
// site's operator calls have one limit. `peek` counts nothing: what a preview shows. Why the call
// must wait, or null.
export async function takeLimit(
  env: Pick<Env, "RATE_LIMITER">,
  namespace: string,
  tool: string,
  auto: boolean,
  peek = false,
): Promise<string | null> {
  const verdict = await limit(
    rateLimiter(env),
    `site-repair:${namespace}:${tool}:${auto ? "watcher" : "person"}`,
    auto ? WATCHER_RULES : PERSON_RULES,
    { onUnavailable: "refuse", peek },
  );
  if (verdict.status === "ok") return null;
  if (verdict.status === "unavailable")
    return `the rate limit could not be read (${verdict.detail}), so nothing was sent.`;
  return `its limit of ${verdict.limit} per ${Math.round((verdict.window ?? 0) / 60)} minute(s) is spent; the next call may go in ${Math.ceil(verdict.retryAfterSeconds / 60)} minute(s).`;
}

export type RepairOutcome =
  | { ran: false; refusal: string }
  | { ran: true; call: OperatorCall; line: string; recorded: boolean };

// Run one repair on one site. Refused, with nothing sent, when the site has no usable operator
// configuration, the tool is not allowed, or the rate limit holds.
export async function runSiteRepair(
  env: Env,
  args: { namespace: string; tool: string; actor: string; auto: boolean; via: string },
  now: Date,
  fetchImpl: FetchLike = fetch,
  site?: { origin: string; operator: SiteOperator },
): Promise<RepairOutcome> {
  let target = site;
  if (!target) {
    const row = await readSiteRow(env.DB, args.namespace);
    if (!row?.origin) return { ran: false, refusal: `${args.namespace} is not a configured site.` };
    if (!row.operator)
      return {
        ran: false,
        refusal:
          row.operator_problem ??
          `${args.namespace} has no operator API configured, so Capsid may call nothing on it.`,
      };
    target = { origin: row.origin, operator: row.operator };
  }
  const refusal = toolRefusal(target.operator, args.tool);
  if (refusal) return { ran: false, refusal };
  const wait = await takeLimit(env, args.namespace, args.tool, args.auto);
  if (wait) return { ran: false, refusal: `${args.tool} on ${args.namespace} waits: ${wait}` };
  const started = new Date();
  const call = await callOperator(env, target, args.tool, fetchImpl);
  const line = callLine(args.tool, call);
  const finished = new Date();
  // The record of a call that left the Worker. A failed write is logged and said, and the
  // call's own result still goes back: it happened.
  let recorded = true;
  try {
    await env.DB.batch([
      auditStatement(env.DB, args.actor, REPAIR_AUDIT_ACTION, args.namespace, null, {
        tool: args.tool,
        via: args.via,
        status: call.status,
        converged: call.converged,
        expected: call.expected,
        present: call.present,
        error: call.error,
      }),
      ...taskRunStatements(
        env.DB,
        "site-repair",
        started,
        finished,
        call.ok && call.converged !== false ? "ok" : "refused",
        `${args.namespace}: ${line} (${args.via})`,
      ),
    ]);
  } catch (err) {
    recorded = false;
    logEvent(
      "SITE_REPAIR_NOT_RECORDED",
      {
        message: `SITE_REPAIR_NOT_RECORDED ${args.namespace} ${args.tool}: ${errorMessage(err)}`,
      },
      { level: "error" },
    );
  }
  return { ran: true, call, line, recorded };
}
