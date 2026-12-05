import type { Env } from "./env";
import { jsonResponse } from "@dustinedwards/site-runtime/http";
import { behindGate } from "./portal-auth";
import type { FetchLike } from "./http";
import { mapLimit } from "./map-limit";
import { isoTime } from "@drdustinedwards/site-helpers/xml";
import { healthUrl, readSiteConfig } from "./ops-sites";
import { readSnapshot } from "./ops-snapshot";
import type { ResourcesDoc } from "./ops-types/feed";
import type { OpsSiteConfig, SiteOperator } from "./ops-types/sites";
import type {
  ConvergenceCheck,
  ConvergenceSite,
  PortalConvergence,
  SecretPresence,
} from "./ops-types/views";
import { REPAIR_AUDIT_ACTION } from "./site-repair";
import { callOperator, tokenSet, toolRefusal } from "./site-operator";
import { clip, readHealth } from "./site-watch";
import { readResources } from "./system-facts-store";

// Per site that opted in: what its operator API says (sync_status) beside what its health route says,
// each failing check with the repair it maps to, and the site Worker's secrets by name, set or not.

const STATUS_FIELDS_MAX = 40;
const RECENT_REPAIRS = 5;

// A health body's checks, each with the repair it maps to. Only the fields the view shows are kept,
// as text or numbers: the body is the site's, read as data.
export function convergenceChecks(body: unknown, operator: SiteOperator): ConvergenceCheck[] {
  const checks = (body as { checks?: unknown } | null)?.checks;
  if (!Array.isArray(checks)) return [];
  const out: ConvergenceCheck[] = [];
  for (const c of checks) {
    if (!c || typeof c !== "object" || typeof (c as { name?: unknown }).name !== "string") continue;
    const row = c as Record<string, unknown>;
    const name = clip(row.name as string);
    const tool = Object.hasOwn(operator.repairs, name) ? operator.repairs[name] : null;
    const said = [row.detail, row.message, row.reason].find((v) => typeof v === "string") as
      | string
      | undefined;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    out.push({
      name,
      // The family shape says `status`; the older bodies say `ok`.
      ok: row.ok === true || row.status === "pass",
      detail: said ? clip(said) : null,
      expected: num(row.expected),
      present: num(row.present),
      repair: tool,
      repair_refusal: tool ? toolRefusal(operator, tool) : null,
    });
  }
  return out;
}

/** sync_status's scalar fields as label and text, and its divergence list as lines. */
export function statusFields(data: unknown): Array<{ key: string; value: string }> {
  if (!data || typeof data !== "object") return [];
  const out: Array<{ key: string; value: string }> = [];
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (out.length >= STATUS_FIELDS_MAX) break;
    if (typeof value === "number" || typeof value === "boolean")
      out.push({ key, value: String(value) });
    else if (typeof value === "string") out.push({ key, value: clip(value) });
    else if (key === "divergences" && value && typeof value === "object") {
      const d = value as { known?: unknown; list?: unknown; divergences?: unknown };
      const list = Array.isArray(d.list)
        ? d.list
        : Array.isArray(d.divergences)
          ? d.divergences
          : Array.isArray(value)
            ? (value as unknown[])
            : null;
      if (d.known === false) out.push({ key, value: "not known (the record could not be read)" });
      else if (list)
        out.push({
          key,
          value:
            list.length === 0
              ? "none"
              : clip(list.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("; ")),
        });
    }
  }
  return out;
}

/** Each expected name, set or not, then any name the Worker has that nobody expected. */
export function secretPresence(
  expected: readonly string[],
  listed: readonly string[],
): SecretPresence[] {
  const have = new Set(listed);
  const want = new Set(expected);
  return [
    ...expected.map((name) => ({ name, set: have.has(name), expected: true })),
    ...[...have]
      .filter((name) => !want.has(name))
      .sort()
      .map((name) => ({ name, set: true, expected: false })),
  ];
}

// From the nightly resources document, which holds every Worker's secret names. The script is the
// site row's, or the one the watcher's last Cloudflare read resolved.
function secretsOf(
  expected: readonly string[],
  script: string | null,
  resources: ResourcesDoc | null,
): NonNullable<ConvergenceSite["secrets"]> {
  const none = (reason: string) => ({ state: "none" as const, script, rows: [], reason });
  const error = (reason: string) => ({ state: "error" as const, script, rows: [], reason });
  if (expected.length === 0) return none("the configuration names no secrets to check");
  if (!resources) return none("the nightly versions and secrets build has not run yet");
  if (!script)
    return error(
      "the Worker script is not known: name it on the site's row, or let the Cloudflare read resolve it",
    );
  const worker = resources.workers.find((w) => w.script === script);
  if (!worker) return error(`the account's Workers list of ${resources.read_at} has no ${script}`);
  if (worker.error) return error(worker.error);
  return {
    state: "ok",
    script,
    rows: secretPresence(expected, worker.secrets),
    reason: null,
    read_at: resources.read_at,
  };
}

async function readSiteConvergence(
  env: Env,
  site: OpsSiteConfig,
  fetchImpl: FetchLike,
  now: Date,
  script: string | null,
  resources: ResourcesDoc | null,
): Promise<ConvergenceSite> {
  const base = {
    namespace: site.namespace,
    name: site.name,
    origin: site.origin ?? "",
    read_at: now.toISOString(),
  };
  if (!site.origin || !site.operator) {
    return {
      ...base,
      operator: null,
      problem: site.operator_problem ?? "no operator API configured",
      status: null,
      health: null,
      secrets: null,
      recent: [],
    };
  }
  const operator = site.operator;
  const secretSet = tokenSet(env, operator);

  const status = secretSet
    ? await callOperator(env, { origin: site.origin, operator }, "sync_status", fetchImpl, {
        reading: true,
      }).then((c) =>
        c.ok
          ? { ok: true as const, fields: statusFields(c.data), error: null }
          : { ok: false as const, fields: [], error: c.error },
      )
    : {
        ok: false as const,
        fields: [],
        error: `the Capsid Worker secret ${operator.auth_var} is not set, so the operator API was not called.`,
      };

  const h = site.health_path
    ? await readHealth(fetchImpl, healthUrl(site.origin, site.health_path))
    : null;
  const health = !h
    ? { ok: false, http_status: null, checks: [], error: "the site has no health route configured" }
    : {
        ok: h.status === 200 && (h.body as { ok?: unknown } | null)?.ok === true,
        http_status: h.status || null,
        checks: convergenceChecks(h.body, operator),
        error: h.error,
      };

  const secrets = secretsOf(operator.secrets, script, resources);

  const { results } = await env.DB.prepare(
    "SELECT actor, params, at FROM audit_log WHERE action = ?1 AND namespace = ?2 ORDER BY id DESC LIMIT ?3",
  )
    .bind(REPAIR_AUDIT_ACTION, site.namespace, RECENT_REPAIRS)
    .all<{ actor: string; params: string | null; at: string }>();
  const recent = (results ?? []).map((r) => {
    let p: Record<string, unknown> = {};
    try {
      p = r.params ? (JSON.parse(r.params) as Record<string, unknown>) : {};
    } catch {
      p = {};
    }
    return {
      at: isoTime(r.at) ?? r.at,
      actor: r.actor,
      tool: typeof p.tool === "string" ? p.tool : "?",
      via: typeof p.via === "string" ? p.via : null,
      converged: typeof p.converged === "boolean" ? p.converged : null,
      error: typeof p.error === "string" ? clip(p.error) : null,
    };
  });

  return {
    ...base,
    operator: {
      path: operator.path,
      auth_var: operator.auth_var,
      secret_set: secretSet,
      repairs: operator.repairs,
      weekly: operator.weekly,
    },
    problem: null,
    status,
    health,
    secrets,
    recent,
  };
}

/** Every site that opted in, or has a stored configuration it cannot use. */
async function readConvergence(
  env: Env,
  fetchImpl: FetchLike,
  now: Date,
): Promise<ConvergenceSite[]> {
  const config = (await readSiteConfig(env.DB)).filter(
    (c) => c.origin && (c.operator || c.operator_problem),
  );
  const [snapshot, resources] = await Promise.all([readSnapshot(env), readResources(env)]);
  const resolved = (namespace: string) => {
    const cf = snapshot?.sites.find((s) => s.namespace === namespace)?.cloudflare;
    return cf?.state === "ok" ? cf.script : null;
  };
  return mapLimit(config, 4, (site) =>
    readSiteConvergence(
      env,
      site,
      fetchImpl,
      now,
      site.script ?? resolved(site.namespace),
      resources,
    ),
  );
}

export const PORTAL_CONVERGENCE_PATH = "/portal/api/convergence";

/** GET /portal/api/convergence: every opted-in site's convergence, read now. */
export const handlePortalConvergence = behindGate(
  async (_request, env, now, _user, fetchImpl: typeof fetch = fetch) => {
    const body: PortalConvergence = {
      generated: now.toISOString(),
      sites: await readConvergence(env, fetchImpl, now),
    };
    return jsonResponse(body);
  },
);
