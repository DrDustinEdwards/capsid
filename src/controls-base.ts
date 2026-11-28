import type { Agent } from "./agents";
import type { Env } from "./env";
import { PORTAL_ACTIONS, type PortalAction } from "./ops-types/portal";

// What the admin controls' plan and perform share (src/controls.ts is the core).

export type ActionParams = Record<string, string | undefined>;

// The actions planSiteAction and performSiteAction handle.
export type SiteAction = Exclude<
  PortalAction,
  | "pr_close"
  | "revoke_agent"
  | "activate_agent"
  | "namespace_add"
  | "namespace_edit"
  | "namespace_remove"
>;

// Which front door an action came in by: the click's audit row is portal-<action> from the Portal,
// control-<action> from chat.
export type Surface = "portal" | "chat";
// Every project thread is the admin, so chat could be talked into any of these by text it read; a click
// in a signed-in browser is a person.
const PORTAL_ONLY: ReadonlySet<PortalAction> = new Set<PortalAction>([
  "site_key_rotate",
  "activate_agent",
]);
export const portalOnlyRefusal = (action: PortalAction, surface: Surface): string | null =>
  surface === "chat" && PORTAL_ONLY.has(action)
    ? `'${action}' runs only from a click in the Portal (https://portal.dustinedwards.info: a site's Setup tab for its key, an agent's drawer to activate it), so text a session read can never set a key or activate one. Nothing was done.`
    : null;

export const clickAuditAction = (action: PortalAction, surface: Surface): string =>
  `${surface === "portal" ? "portal-" : "control-"}${action}`;

export const UNKNOWN_ACTION = (action: string) =>
  `unknown Portal action '${action}'. The Portal does: ${PORTAL_ACTIONS.join(", ")}. Merging a pull request and minting a credential are deliberately not among them: a merge can start a deploy and stays behind can_merge, and a mint hands out a key.`;

export function revisionOf(raw: string | undefined): number | null {
  if (!raw || !/^[1-9][0-9]{0,9}$/.test(raw)) return null;
  return Number(raw);
}

export function deleteOptionsFrom(
  params: ActionParams,
):
  | { ok: true; opts: { cascade: boolean; allowPolicyPaths: boolean } }
  | { ok: false; refusal: string } {
  for (const key of ["cascade", "allow_policy_paths"] as const) {
    if (params[key] !== undefined && params[key] !== "true")
      return {
        ok: false,
        refusal: `namespace_remove's ${key} is "true" or absent; got '${params[key]}'.`,
      };
  }
  return {
    ok: true,
    opts: {
      cascade: params.cascade === "true",
      allowPolicyPaths: params.allow_policy_paths === "true",
    },
  };
}

// bind: params the plan itself adds to the token, beside the caller's, so the perform carries out
// what this preview read (namespace_edit binds its mapping digest this way).
export type Plan =
  | { ok: true; changes: string[]; audit: string[]; bind?: Record<string, string> }
  | { ok: false; refusal: string };

export const shown = (value: string | null): string => (value === null ? "(none)" : `"${value}"`);

export const refused = (refusal: string): Plan => ({ ok: false, refusal });

export function required(params: ActionParams, field: string): string | null {
  const value = params[field];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export type ActionResult =
  | { ok: true; summary: string; warning: string | null }
  | { ok: false; refusal: string };

/**
 * One action in flight: the caller, the click's audit writer, and `state`, which a mutator sets
 * once it has run so the catch knows whether the action happened. `warning` is a done action's
 * caveat the Portal shows beside the success.
 */
export type PerformContext = {
  env: Env;
  agent: Agent;
  actor: string;
  now: Date;
  params: ActionParams;
  surface: Surface;
  state: { committed: boolean; summary: string; warning: string | null };
  auditClick: (namespace: string | null, detail: object) => Promise<void>;
};
