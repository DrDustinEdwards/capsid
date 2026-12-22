// Dev and tests only: answers /portal/api/* from dev/sample-feed.json and dev/fixtures/, with no Worker.
// WF_MOCK: signed-out, no-snapshot, no-token or no-sites; WF_MOCK_NOW pins the clock.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { DEMO_CAPTURED, shiftTimes } from "../src/lib/demo.ts";
import { mockBoardRoute } from "./mock-board.ts";
import type { OpsFeed, OpsSiteConfig, PortalConvergence, PortalPreview } from "../src/types.ts";

const ACTOR = "admin@example.com";
const MODE = process.env.WF_MOCK;
// WF_MOCK_NOW (an ISO time) pins the clock, so the demo's capture is the same on every run.
const PINNED_NOW = process.env.WF_MOCK_NOW ? Date.parse(process.env.WF_MOCK_NOW) : null;
if (PINNED_NOW !== null && Number.isNaN(PINNED_NOW))
  throw new Error(`WF_MOCK_NOW is not an ISO time: '${process.env.WF_MOCK_NOW}'`);
const mockNow = () => PINNED_NOW ?? Date.now();

function fixture<T>(name: string): T {
  const file = name === "ops" ? "sample-feed" : `fixtures/${name}`;
  const raw = JSON.parse(readFileSync(new URL(`./${file}.json`, import.meta.url), "utf8"));
  return shiftTimes(raw, mockNow() - Date.parse(DEMO_CAPTURED), true) as T;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

function refuse(res: ServerResponse, status: number, text: string): void {
  res.statusCode = status;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.end(text);
}

const quiet = (req: IncomingMessage) =>
  /(?:^|;\s*)wf-mock=quiet(?:;|$)/.test(req.headers.cookie ?? "");

type Params = Record<string, string>;

export function mockHandler(): (
  req: IncomingMessage,
  res: ServerResponse,
  next: (err?: unknown) => void,
) => void {
  let sites: OpsSiteConfig[] = MODE === "no-sites" ? [] : fixture<OpsFeed>("ops").live.sites;
  const repairs = new Set<string>();
  const tokens = new Map<string, { action: string; params: Params }>();
  let nextRefresh = 0;

  function feed(): OpsFeed {
    const f = fixture<OpsFeed>("ops");
    if (MODE === "no-snapshot") f.snapshot = null;
    if (MODE === "no-sites" && f.snapshot) f.snapshot.sites = [];
    if (MODE === "no-token") {
      f.cloudflare_configured = false;
      for (const s of f.snapshot?.sites ?? [])
        if (s.platform === "cloudflare")
          s.cloudflare = { state: "no-token", reason: "CF_OPS_TOKEN is not set" };
    }
    f.live.sites = sites;
    f.refresh_allowed_at = nextRefresh > mockNow() ? new Date(nextRefresh).toISOString() : null;
    return f;
  }

  function perform(action: string, p: Params): void {
    const ns = p.namespace ?? "";
    const fields = {
      name: p.name || ns,
      origin: p.origin || null,
      health_path: p.health_path || null,
      platform: (p.platform || null) as OpsSiteConfig["platform"],
      script: p.script || null,
    };
    if (action === "site_add")
      sites = [
        ...sites,
        {
          namespace: ns,
          ...fields,
          self_probe: false,
          revision: 1,
          updated_at: new Date(mockNow()).toISOString().slice(0, 19).replace("T", " "),
          operator: null,
          operator_problem: null,
        },
      ];
    if (action === "site_edit")
      sites = sites.map((s) =>
        s.namespace === ns ? { ...s, ...fields, revision: s.revision + 1 } : s,
      );
    if (action === "site_remove") sites = sites.filter((s) => s.namespace !== ns);
    if (action === "site_repair") repairs.add(`${ns} ${p.tool}`);
  }

  async function control(req: IncomingMessage, res: ServerResponse, kind: string): Promise<void> {
    if (req.headers["x-capsid-csrf"] !== feed().csrf)
      return refuse(res, 403, "csrf validation failed: reload Capsid Portal and try again.");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
      string,
      unknown
    >;
    if (kind === "preview") {
      const action = String(body.action);
      const params = (body.params ?? {}) as Params;
      const token = randomUUID();
      tokens.set(token, { action, params });
      const row: Record<string, unknown> = {
        ...sites.find((s) => s.namespace === params.namespace),
      };
      const out: PortalPreview = {
        action: action as PortalPreview["action"],
        summary: `${action} ${params.namespace ?? params.name ?? ""}`,
        changes: Object.entries(params).map(([k, v]) =>
          k in row && String(row[k]) !== v ? `${k}: "${String(row[k])}" -> "${v}"` : `${k}: "${v}"`,
        ),
        audit: [`portal.${action} by ${ACTOR}`],
        token,
        expires_at: new Date(mockNow() + 5 * 60_000).toISOString(),
      };
      return send(res, 200, out);
    }
    const t = tokens.get(String(body.token));
    if (!t)
      return refuse(res, 400, "The token is not one this server issued, or it was already used.");
    tokens.delete(String(body.token));
    perform(t.action, t.params);
    send(res, 200, {
      action: t.action,
      summary: `Done: ${t.action}.`,
      warning: null,
      feed: feed(),
    });
  }

  function convergence(): PortalConvergence {
    const c = fixture<PortalConvergence>("convergence");
    for (const s of c.sites) {
      for (const check of s.health?.checks ?? [])
        if (check.repair && repairs.has(`${s.namespace} ${check.repair}`)) {
          check.ok = true;
          check.detail = null;
          check.present = check.expected;
        }
      if (s.health?.checks.every((x) => x.ok))
        Object.assign(s.health, { ok: true, http_status: 200 });
      for (const r of repairs)
        if (r.startsWith(`${s.namespace} `))
          s.recent.unshift({
            at: new Date(mockNow()).toISOString(),
            actor: `access:${ACTOR}`,
            tool: r.split(" ")[1]!,
            via: "portal",
            converged: true,
            error: null,
          });
    }
    return c;
  }

  // A site page's read, about the asked site; a namespace with no site row has each source's reason instead.
  function siteRead(name: string, ns: string): unknown {
    const out: Record<string, unknown> = { ...fixture<object>(name), namespace: ns };
    if (sites.some((s) => s.namespace === ns && s.origin)) return out;
    for (const [k, v] of Object.entries(out))
      if (v && typeof v === "object" && "ok" in v)
        out[k] = { ok: false, kind: "no_site", reason: `${ns} has no site configured.` };
    return out;
  }

  function library(url: URL): [number, unknown] {
    const ns = url.searchParams.get("ns");
    if (url.searchParams.get("path") === "registrations.md")
      return [200, fixture("registrations")];
    if (ns) {
      const doc = fixture<{ doc: { namespace: string; path: string } }>("library-document");
      return doc.doc.namespace === ns && doc.doc.path === url.searchParams.get("path")
        ? [200, doc]
        : [404, { error: `No document ${ns}/${url.searchParams.get("path")}.` }];
    }
    return [200, fixture(url.searchParams.get("q") ? "library-search" : "library")];
  }

  return (req, res, next) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/^\/(?:portal\/)?api\//, "");
    if (!/^\/(?:portal\/)?api\//.test(url.pathname)) return next();
    if (MODE === "signed-out") return send(res, 401, { error: "signed out" });
    const ns = url.searchParams.get("namespace") ?? "";
    if (path === "actions/preview" || path === "actions/perform") {
      control(req, res, path.slice(8)).catch(next);
      return;
    }
    if (path === "sign-out" || (path === "push" && req.method === "POST")) {
      if (req.headers["x-capsid-csrf"] !== feed().csrf)
        return refuse(res, 403, "csrf validation failed: reload Capsid Portal and try again.");
      if (path === "push") return send(res, 200, { ...fixture<object>("push"), results: [] });
      res.statusCode = 204;
      return res.end();
    }
    if (path === "ops/refresh") {
      if (mockNow() < nextRefresh)
        return send(res, 429, {
          error: "too soon",
          refresh_allowed_at: new Date(nextRefresh).toISOString(),
        });
      nextRefresh = mockNow() + 30_000;
      return send(res, 200, feed());
    }
    if (path === "ops") {
      const f = feed();
      if (quiet(req))
        f.live.inbox = {
          ...f.live.inbox,
          count: 0,
          severity: "none",
          apps: f.live.inbox.apps.map((a) => ({ ...a, count: 0, severity: "none", items: [] })),
        };
      return send(res, 200, f);
    }
    if (path === "board" || path === "prs" || path === "figures") {
      const out = mockBoardRoute(`/portal/api/${path}`, url, mockNow(), quiet(req));
      return send(res, out.status, out.body);
    }
    if (path === "activity") {
      const a = fixture<{
        rows: Array<{ id: number; namespace: string | null; actor: string | null }>;
      }>("activity");
      const id = url.searchParams.get("id");
      const actor = url.searchParams.get("actor");
      a.rows = a.rows.filter(
        (r) =>
          (!id || r.id === Number(id)) &&
          (!ns || r.namespace === ns) &&
          (!actor || r.actor === actor),
      );
      return send(res, 200, a);
    }
    if (path === "convergence") return send(res, 200, convergence());
    if (path === "library") return send(res, ...library(url));
    if (path === "site-search" || path === "site-traffic" || path === "workers-builds")
      return send(res, 200, siteRead(path, ns));
    try {
      return send(res, 200, fixture(path.replace(/[^a-z-]/g, "")));
    } catch {
      return send(res, 404, { error: `The mock has no answer for ${path}.` });
    }
  };
}

/** Dev only: the mock in front of the dev server, so its pages read from it (server/prefetch.ts). */
export function mockOpsApi(): Plugin {
  const handle = mockHandler();
  return {
    name: "watch-floor-mock-ops",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(handle);
    },
  };
}
