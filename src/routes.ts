import { SIGNED_IN_REPORT_PATH } from "@dustinedwards/site-runtime/signed-in-crawl";
import { handleSignedInReport } from "./signed-in-crawl";
import {
  PUBLIC_CODE_PATH,
  PUBLIC_DOCS,
  PUBLIC_MODEL_PATH,
  PUBLIC_STATS_PATH,
  PUBLIC_VERSIONS_PATH,
  handlePublicDocument,
} from "./public-data";
import { REVIEW_RUN_PATH, handleReviewRun } from "./review";
import { resolveAgent } from "./agents";
import { checkScope } from "./scope";
import { gatherInbox, restrictInbox } from "./inbox";
import { VERIFY_LIVE_CLIENT_PATH, handleClientDocument } from "./oauth-client-docs";
import { parseReport, reportCallerRefusal, spendReportRate, storeReport } from "./inbox-report";
import {
  MAX_INBOX_REPORT_BYTES,
  REPORT_TTL_SECONDS,
} from "@dustinedwards/site-runtime/inbox-report";
import { readSiteConfig } from "./ops-sites";
import { consentDialogHeaders, REPORT_PATH, securityHeadersFor } from "./security-headers";
import { receiveCspReport } from "@dustinedwards/site-runtime/csp-report";
import { ipKey, limit } from "@dustinedwards/site-runtime/rate-limit";
import type { Env } from "./env";
import { buildServer, SERVER_INFO } from "./server";
import { mcpRateLimited, SCOPES, serveMcp } from "./mcp-handler";
import { isAdminEmail } from "@dustinedwards/site-runtime/access";
import { loginHandler } from "@dustinedwards/site-runtime/mcp-login";
import {
  BACKUP_CREDENTIAL_PATH,
  mintBackupCredential,
  parseBackupCredentialRequest,
  signedRequestBody,
} from "./signed-requests";
import { readCapped } from "@dustinedwards/site-runtime/body";
import { OFFACCOUNT_REPORT_KEY, OFFACCOUNT_REPORT_PATH, parseOffaccountReport } from "./offaccount";
import type { OffaccountReport } from "./watcher-offaccount";
import { handleHealth } from "./health";
import { handlePortalApp } from "./portal-app";
import { PORTAL_HOST } from "./portal-host";
import { OPS_FEED_PATH, OPS_REFRESH_PATH, handleOpsFeed, handleOpsRefresh } from "./ops-feed";
import {
  handlePortalActivity,
  handlePortalApiNotFound,
  handlePortalNamespaces,
  handlePortalPerform,
  handlePortalPreview,
  handlePortalSignOut,
  PORTAL_ACTIVITY_PATH,
  PORTAL_API_PREFIX,
  PORTAL_NAMESPACES_PATH,
  PORTAL_PERFORM_PATH,
  PORTAL_PREVIEW_PATH,
  PORTAL_SIGN_OUT_PATH,
} from "./portal-actions";
import {
  handlePortalCallback,
  PORTAL_CALLBACK_PATH,
  PORTAL_PATH,
  PORTAL_PREFIX,
  withPortalIdle,
} from "./portal-auth";
import {
  handlePortalBuildLog,
  handlePortalWorkersBuilds,
  PORTAL_BUILD_LOG_PATH,
  PORTAL_WORKERS_BUILDS_PATH,
} from "./portal-builds";
import {
  handlePortalSiteSearch,
  handlePortalSiteTraffic,
  PORTAL_SITE_SEARCH_PATH,
  PORTAL_SITE_TRAFFIC_PATH,
} from "./portal-site";
import { handlePortalMaintenance, PORTAL_MAINTENANCE_PATH } from "./maintenance";
import { handlePortalConvergence, PORTAL_CONVERGENCE_PATH } from "./site-convergence";
import { handlePortalBackups, PORTAL_BACKUPS_PATH } from "./site-backup";
import { handlePortalPushGet, handlePortalPushPost, PORTAL_PUSH_PATH } from "./push-portal";
import { handlePortalLibrary, PORTAL_LIBRARY_PATH } from "./portal-library";
import { handlePortalTrends, PORTAL_TRENDS_PATH } from "./trends";
import {
  handlePortalBoard,
  handlePortalPrs,
  PORTAL_BOARD_PATH,
  PORTAL_PRS_PATH,
} from "./portal-board";
import { handlePortalFigures, PORTAL_FIGURES_PATH } from "./portal-figures";
import {
  handlePortalCompleteness,
  handlePortalNotFound,
  handlePortalResources,
  handlePortalSharedCode,
  PORTAL_COMPLETENESS_PATH,
  PORTAL_NOT_FOUND_PATH,
  PORTAL_RESOURCES_PATH,
  PORTAL_SHARED_CODE_PATH,
} from "./portal-packages";
import { logEvent } from "@dustinedwards/site-runtime/log";
import { textResponse } from "@dustinedwards/site-runtime/http";
import { rateLimiter } from "./http";

// The MCP authorization flow: site-runtime's consent page, the Access for SaaS round trip
// and the /callback, behind the OAuth provider.
const login = loginHandler<Env>({
  name: "Capsid",
  scopes: SCOPES,
  about:
    "<p>Capsid serves the portfolio's knowledge base and reaches its GitHub repos. It will always be able to read. " +
    "Writing documents, changing repos and Capsid Admin's controls need the box below.</p>",
  admit: async (env, user) =>
    isAdminEmail(env, user.email) ? { signed_in_at: Date.now() } : false,
  admits: {
    refusal: "This account is not an administrator of Capsid (ADMIN_EMAIL or CO_OWNER_EMAILS).",
  },
  audit: { name: SERVER_INFO.name, version: SERVER_INFO.version },
  // Claude identifies both connectors, Capsid on /mcp and Capsid Admin on /mcp/admin, with
  // one client id (its CIMD document), so revoking earlier grants on each authorization
  // signed one out when the other signed in. Each grant still expires on its own.
  revokeExistingGrants: false,
});

// The consent page leaves with Capsid's own headers (consentDialogHeaders, and why its
// CSP has no form-action), which the header layer in src/index.ts leaves as they are.
async function handleLogin(request: Request, env: Env): Promise<Response> {
  const response = await login.fetch(request, env);
  if (!(response.headers.get("Content-Type") ?? "").includes("text/html")) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(await consentDialogHeaders()))
    headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleOperatorMcp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // The bearer is resolved to a caller once, here, and every tool in this request is
  // checked against it. A minted agent carries the scopes its row says.
  const t0 = Date.now();
  const resolved = await resolveAgent(request, env);
  if (!resolved) {
    return new Response("unauthorized: a valid agent key is required", {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="capsid-operator"' },
    });
  }
  const t1 = Date.now();
  const limited = await mcpRateLimited(env, resolved.agent.actor, SERVER_INFO);
  if (limited) return limited;
  const t2 = Date.now();
  // last_seen is not part of authorizing, so a slow or failing write rides on
  // waitUntil rather than slowing the tool call.
  ctx.waitUntil(resolved.touch());
  const response = await serveMcp(request, env, ctx, "/ops/mcp", () =>
    buildServer(env, resolved.agent),
  );
  // Where an agent-key request's time goes, by phase, for the cost of reaching the Worker from far callers.
  logEvent("OPS_MCP_PHASES", {
    message: `OPS_MCP_PHASES agent ${t1 - t0} ms, limiter ${t2 - t1} ms, serve ${Date.now() - t2} ms`,
    agent_ms: t1 - t0,
    limiter_ms: t2 - t1,
    serve_ms: Date.now() - t2,
    colo: (request as Request & { cf?: { colo?: string } }).cf?.colo,
  });
  return response;
}

// What needs Dustin, per app (src/inbox.ts), for the admin shell's app strip.
async function handleInbox(request: Request, env: Env): Promise<Response> {
  const caller = await resolveAgent(request, env);
  if (!caller) {
    return new Response("unauthorized: an agent key is required", {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="capsid-operator"' },
    });
  }
  const everything = await gatherInbox(env, new Date(), null);
  const readable = (namespace: string) =>
    checkScope(caller.agent, {
      tool: "capsid_read_status",
      action: "status",
      namespace,
      grant: "read",
    }) === null;
  return Response.json(restrictInbox(everything, readable), {
    headers: { "Cache-Control": "private, max-age=30" },
  });
}

// What an app reports about itself to the inbox (src/inbox-report.ts): the app's own
// key, the write grant on the namespace it names, one report per minute, the 6 hour
// expiry. The order is the gate's: who, then what, then the rate, then the write, so a
// refused report spends nothing.
async function handleInboxReport(request: Request, env: Env): Promise<Response> {
  const caller = await resolveAgent(request, env);
  if (!caller)
    return textResponse("unauthorized: the app's own agent key is required", 401, {
      "WWW-Authenticate": 'Bearer realm="capsid-operator"',
    });
  const text = await readCapped(request, MAX_INBOX_REPORT_BYTES);
  if (text === null)
    return textResponse(`request too large: exceeds ${MAX_INBOX_REPORT_BYTES} bytes`, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return textResponse("the body must be JSON", 400);
  }
  const namespace = (body as { namespace?: unknown } | null)?.namespace;
  if (typeof namespace !== "string" || namespace === "")
    return textResponse("namespace is required", 400);
  const refusal = reportCallerRefusal(caller.agent, namespace);
  if (refusal) return textResponse(refusal, 403);
  const now = new Date();
  const config = await readSiteConfig(env.DB);
  const origin = config.find((c) => c.namespace === namespace)?.origin ?? null;
  const parsed = parseReport(body, origin, now);
  if (!parsed.ok) return textResponse(parsed.refusal, 400);
  const rate = await spendReportRate(env, caller.agent.actor);
  if (!rate.ok) return textResponse(rate.refusal, rate.status, { "Retry-After": "60" });
  await storeReport(env.APP_KV, {
    namespace,
    reported_at: now.toISOString(),
    reported_by: caller.agent.actor,
    items: parsed.value.items,
  });
  return Response.json(
    {
      ok: true,
      namespace,
      items: parsed.value.items.length,
      expires_in_seconds: REPORT_TTL_SECONDS,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

// Fail closed: /csp-report is unauthenticated and every accepted report writes log lines, so
// failing open would let anyone fill the logs during an outage. A dropped report costs one
// browser diagnostic, and the browser still gets its 204.
export const CSP_REPORT_RULES = [
  { limit: 300, windowSeconds: 3600 },
  { limit: 1000, windowSeconds: 86_400 },
];

// The family's one receiver (@dustinedwards/site-runtime/csp-report): a POST always gets 204, the
// body is read to 16 KB and no further, at most ten violations are logged one line each with every
// URL cut to origin and path, and nothing is stored.
async function handleCspReport(request: Request, env: Env): Promise<Response> {
  return receiveCspReport(request, {
    allowOrigin: `https://${PORTAL_HOST}`,
    headers: securityHeadersFor(new URL(request.url).hostname),
    allow: async (r) => {
      const { key } = ipKey("csp-report", r);
      const verdict = await limit(rateLimiter(env), key, CSP_REPORT_RULES, {
        onUnavailable: "refuse",
      });
      if (verdict.status === "limited") {
        logEvent(
          "CSP_REPORT_RATE_LIMITED",
          {
            message: `CSP_REPORT_RATE_LIMITED ${key} hit the ${verdict.window}s limit (${verdict.used} of ${verdict.limit})`,
          },
          { level: "error" },
        );
      }
      return verdict.status === "ok";
    },
  });
}

// The backup-credential mint: one hour of object-read-only on a site's backups/json/ and files/
// prefixes, or on tool-calls/ for an audit log. The jti scope "backup" is not in ROSTER.
async function handleBackupCredential(request: Request, env: Env): Promise<Response> {
  const front = await signedRequestBody(request, env, {
    scope: "backup",
    event: "BACKUP_CREDENTIAL_REJECTED",
    parse: parseBackupCredentialRequest,
  });
  if (!front.ok) return front.response;
  const parsed = front.value;

  const target = parsed.audit === undefined ? `site=${parsed.site}` : `audit=${parsed.audit}`;
  const minted = await mintBackupCredential(env, parsed.site, parsed.audit);
  if (!minted.ok) {
    logEvent(
      "BACKUP_CREDENTIAL_FAILED",
      { message: `BACKUP_CREDENTIAL_FAILED ${target} ${minted.refusal}` },
      { level: "error" },
    );
    return textResponse(minted.refusal, minted.status);
  }
  logEvent("BACKUP_CREDENTIAL_MINTED", {
    message: `BACKUP_CREDENTIAL_MINTED ${target} ttl=${minted.credential.expires_in}s`,
  });
  return new Response(JSON.stringify(minted.credential), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// The Amazon copy's report from capsid-backups' watch.yml: the same backup key and checks
// as the credential mint, its own jti scope, and the report stored whole for the watcher.
// It mints nothing and reads nothing back.
async function handleOffaccountReport(request: Request, env: Env): Promise<Response> {
  const front = await signedRequestBody(request, env, {
    scope: "backup-report",
    event: "OFFACCOUNT_REPORT_REJECTED",
    parse: parseOffaccountReport,
  });
  if (!front.ok) return front.response;
  const parsed = front.value;
  const report: OffaccountReport = { received_at: new Date().toISOString(), sites: parsed.sites };
  await env.APP_KV.put(OFFACCOUNT_REPORT_KEY, JSON.stringify(report));
  return new Response(null, { status: 204 });
}

export const defaultHandler = {
  // The Portal host's rewrite has already run (src/index.ts): a Portal request here is a /portal path.
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return handleHealth(env);
    if (url.pathname === SIGNED_IN_REPORT_PATH && request.method === "GET")
      return handleSignedInReport(env);
    if (url.pathname === PUBLIC_MODEL_PATH && request.method === "GET")
      return handlePublicDocument(request, env, ctx, PUBLIC_DOCS.model);
    if (url.pathname === PUBLIC_STATS_PATH && request.method === "GET")
      return handlePublicDocument(request, env, ctx, PUBLIC_DOCS.stats);
    if (url.pathname === PUBLIC_CODE_PATH && request.method === "GET")
      return handlePublicDocument(request, env, ctx, PUBLIC_DOCS.code);
    if (url.pathname === PUBLIC_VERSIONS_PATH && request.method === "GET")
      return handlePublicDocument(request, env, ctx, PUBLIC_DOCS.versions);
    if (url.pathname === VERIFY_LIVE_CLIENT_PATH && request.method === "GET")
      return handleClientDocument(request);
    if (url.pathname === REPORT_PATH) return handleCspReport(request, env);
    if (url.pathname === "/ops/mcp") return handleOperatorMcp(request, env, ctx);
    if (url.pathname === "/ops/inbox" && request.method === "GET") return handleInbox(request, env);
    if (url.pathname === "/ops/inbox/report" && request.method === "POST")
      return handleInboxReport(request, env);
    if (url.pathname === BACKUP_CREDENTIAL_PATH && request.method === "POST")
      return handleBackupCredential(request, env);
    if (url.pathname === OFFACCOUNT_REPORT_PATH && request.method === "POST")
      return handleOffaccountReport(request, env);
    if (url.pathname === REVIEW_RUN_PATH && request.method === "POST")
      return handleReviewRun(request, env);
    if (url.pathname === "/authorize") return handleLogin(request, env);
    if (url.pathname === "/callback") return handleLogin(request, env);
    // The owner page: the same sign-in and admission as consent (site-runtime ./owner-page).
    if (url.pathname === "/owner" || url.pathname.startsWith("/owner/"))
      return handleLogin(request, env);
    if (url.pathname === PORTAL_CALLBACK_PATH)
      return handlePortalCallback(request, env, new Date());
    // Every other Portal route goes through the shared idle hour (withPortalIdle, src/portal-auth.ts).
    if (url.pathname === PORTAL_PATH || url.pathname.startsWith(PORTAL_PREFIX))
      return withPortalIdle(request, env, () => portalRoute(request, env, url));

    return new Response("not found", { status: 404 });
  },
};

type Handler = (request: Request, env: Env) => Promise<Response>;

// The Portal's routes behind its callback, by "METHOD path".
const PORTAL_ROUTES: Record<string, Handler> = {
  [`GET ${OPS_FEED_PATH}`]: handleOpsFeed,
  [`POST ${OPS_REFRESH_PATH}`]: handleOpsRefresh,
  [`POST ${PORTAL_PREVIEW_PATH}`]: handlePortalPreview,
  [`POST ${PORTAL_PERFORM_PATH}`]: handlePortalPerform,
  [`GET ${PORTAL_NAMESPACES_PATH}`]: handlePortalNamespaces,
  [`GET ${PORTAL_ACTIVITY_PATH}`]: handlePortalActivity,
  [`GET ${PORTAL_SITE_SEARCH_PATH}`]: handlePortalSiteSearch,
  [`GET ${PORTAL_SITE_TRAFFIC_PATH}`]: handlePortalSiteTraffic,
  [`GET ${PORTAL_WORKERS_BUILDS_PATH}`]: handlePortalWorkersBuilds,
  [`GET ${PORTAL_BUILD_LOG_PATH}`]: handlePortalBuildLog,
  [`GET ${PORTAL_MAINTENANCE_PATH}`]: handlePortalMaintenance,
  [`GET ${PORTAL_CONVERGENCE_PATH}`]: handlePortalConvergence,
  [`GET ${PORTAL_BACKUPS_PATH}`]: handlePortalBackups,
  [`GET ${PORTAL_SHARED_CODE_PATH}`]: handlePortalSharedCode,
  [`GET ${PORTAL_NOT_FOUND_PATH}`]: handlePortalNotFound,
  [`GET ${PORTAL_COMPLETENESS_PATH}`]: handlePortalCompleteness,
  [`GET ${PORTAL_RESOURCES_PATH}`]: handlePortalResources,
  [`GET ${PORTAL_LIBRARY_PATH}`]: handlePortalLibrary,
  [`GET ${PORTAL_TRENDS_PATH}`]: handlePortalTrends,
  [`GET ${PORTAL_BOARD_PATH}`]: handlePortalBoard,
  [`GET ${PORTAL_PRS_PATH}`]: handlePortalPrs,
  [`GET ${PORTAL_FIGURES_PATH}`]: handlePortalFigures,
  [`GET ${PORTAL_PUSH_PATH}`]: handlePortalPushGet,
  [`POST ${PORTAL_PUSH_PATH}`]: handlePortalPushPost,
  [`POST ${PORTAL_SIGN_OUT_PATH}`]: handlePortalSignOut,
};

// An unknown /portal/api/ path is a 404, never the app's page; the app handler gates first.
function portalRoute(request: Request, env: Env, url: URL): Promise<Response> {
  const route = `${request.method} ${url.pathname}`;
  if (Object.hasOwn(PORTAL_ROUTES, route)) return PORTAL_ROUTES[route](request, env);
  if (url.pathname.startsWith(PORTAL_API_PREFIX)) return handlePortalApiNotFound(request, env);
  return handlePortalApp(request, env, (inner) => portalRoute(inner, env, new URL(inner.url)));
}
