import type { Agent } from "./agents";
import type { Env } from "./env";
import { PORTAL_ACTIONS, type PortalAction } from "./ops-types/portal";

// What the admin controls' plan and perform share (src/controls.ts is the core).

export type ActionParams = Record<string, string | undefined>;

// The actions planSiteAction and performSiteAction handle.
export type SiteAction = Exclude<
  PortalAction,
  "pr_close" | "revoke_agent" | "activate_agent" | "namespace_add" | "namespace_edit"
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

// A site's operator configuration names the host that is sent that site's operator token. Chat may clear one and
// change everything else about a site, but only a click sets one: a new row, or a row whose origin chat moved
// after clearing it, would otherwise send the token wherever text a session read pointed it.
export const operatorFromChatRefusal = (
  action: PortalAction,
  params: Record<string, string | undefined>,
  surface: Surface,
): string | null =>
  surface === "chat" &&
  (action === "site_add" || action === "site_edit") &&
  params.operator !== undefined &&
  params.operator !== "none"
    ? `'${action}' sets an operator configuration only from the Portal (https://portal.dustinedwards.info, the site's Setup tab): it names the host that is sent the site's operator token. From here, leave operator out to keep the stored one, or pass operator: none to clear it. Nothing was done.`
    : null;

export const clickAuditAction = (action: PortalAction, surface: Surface): string =>
  `${surface === "portal" ? "portal-" : "control-"}${action}`;

export const UNKNOWN_ACTION = (action: string) =>
  `unknown Portal action '${action}'. The Portal does: ${PORTAL_ACTIONS.join(", ")}. Merging a pull request and minting a credential are deliberately not among them: a merge can start a deploy and stays behind can_merge, and a mint hands out a key.`;

export function revisionOf(raw: string | undefined): number | null {
  if (!raw || !/^[1-9][0-9]{0,9}$/.test(raw)) return null;
  return Number(raw);
}

// bind: params the plan itself adds to the token, beside the caller's, so the perform carries out
// what this preview read (namespace_edit binds its mapping digest this way).
export type Plan =
  | {
      ok: true;
      changes: string[];
      audit: string[];
      bind?: Record<string, string>;
    }
  | { ok: false; refusal: string };

export const shown = (value: string | null): string => (value === null ? "(none)" : `"${value}"`);

export const refused = (refusal: string): Plan => ({ ok: false, refusal });

export function required(params: ActionParams, field: string): string | null {
  const value = params[field];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export type ActionResult =
  | { ok: true; summary: string; warning: string | null; failed: boolean }
  | { ok: false; refusal: string };

/**
 * One action in flight: the caller, the click's audit writer, and `state`, which a mutator sets
 * once it has run so the catch knows whether the action happened. `warning` is a done action's
 * caveat the Portal shows beside the success. `failed` says the action ran and the site reported it
 * did not work: still a done action, but not one that proves the person is there (STEP_UP).
 */
export type PerformContext = {
  env: Env;
  agent: Agent;
  actor: string;
  now: Date;
  params: ActionParams;
  surface: Surface;
  state: { committed: boolean; summary: string; warning: string | null; failed: boolean };
  auditClick: (namespace: string | null, detail: object) => Promise<void>;
};
