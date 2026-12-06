// Gates 3 to 5: the consent form, its CSP and security headers, and the approve redirect to Access.
import { checkSecurityHeaders, failures } from "@dustinedwards/site-runtime/check";
import { accessRedirectProblem } from "../access-redirect-lib.mjs";
import { PROBE_REDIRECT } from "../cimd-probe-lib.mjs";
import {
  ORIGIN,
  POLL_ATTEMPTS,
  request,
  noAnswer,
  poll,
  COULD_NOT_RUN,
  record,
} from "./context.mjs";

function authorizeUrl(clientId) {
  const u = new URL(`${ORIGIN}/authorize`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", PROBE_REDIRECT);
  u.searchParams.set("code_challenge", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", "verify-live");
  u.searchParams.set("resource", `${ORIGIN}/mcp`);
  return u.href;
}

export async function gateConsentForm(clientId) {
  let resp;
  try {
    resp = await request(authorizeUrl(clientId), { redirect: "manual" });
  } catch (err) {
    record("3 consent form renders", COULD_NOT_RUN, noAnswer(err).message);
    return COULD_NOT_RUN;
  }
  if (resp.status >= 300 && resp.status < 400) {
    record(
      "3 consent form renders",
      false,
      `VOID: got ${resp.status} redirect, not a form. The fast path was hit, so this run proves nothing. Check that the client id is genuinely new.`,
    );
    return null;
  }
  const html = resp.text;
  const hasForm = /<form[^>]+method=["']post["']/i.test(html);
  const handle = html.match(/name=["']handle["'][^>]*value=["']([^"']+)["']/i)?.[1];
  const cookies = resp.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const passed = resp.status === 200 && hasForm && Boolean(handle) && Boolean(cookies);
  record(
    "3 consent form renders",
    passed,
    `status=${resp.status} form=${hasForm} handle_field=${Boolean(handle)} consent_cookie=${Boolean(cookies)}`,
  );
  return passed ? { handle, cookies } : null;
}

export async function gateCsp(clientId) {
  let csp = null;
  const { polls, lost } = await poll(async () => {
    const resp = await request(authorizeUrl(clientId), { redirect: "manual" }, 1);
    csp = resp.headers.get("content-security-policy");
    return !csp || !/form-action/i.test(csp);
  });
  if (lost) {
    record(
      "4 consent CSP permits the chain",
      COULD_NOT_RUN,
      `polls=${polls}, the last without an answer: ${lost.message}`,
    );
    return;
  }
  // The redirect chain ends at whatever redirect_uri a client's metadata names, so no static form-action allowlist can be correct: absent is required, present fails.
  const passed = !csp || !/form-action/i.test(csp);
  record(
    "4 consent CSP permits the chain",
    passed,
    passed
      ? `polls=${polls} csp=${csp ?? "(none)"}`
      : `polls=${polls} form-action present after ${POLL_ATTEMPTS} polls: ${csp}`,
  );
}

// Only a live request proves every response reaches the header layer; workers-oauth-provider generates /token and both .well-known
// documents outside src/, so they are listed. The consent page and authorization-server metadata must carry no-store, and the CSP
// report sink must answer 204 (a browser posts once and never retries).
export async function gateSecurityHeaders(clientId) {
  const consent = authorizeUrl(clientId);
  const report = JSON.stringify({
    "csp-report": {
      "document-uri": `${ORIGIN}/verify-live-probe`,
      "effective-directive": "verify-live-probe",
      "blocked-uri": "https://example.com/probe",
      note: "synthetic probe from scripts/verify-live.mjs, not a real violation",
    },
  });
  /** @type {[string, string, any][]} */
  const surfaces = [
    ["/health", "json", { url: `${ORIGIN}/health` }],
    // inlineStyles: the consent dialog's policy (CONSENT_DIALOG_HEADERS) allows inline CSS on purpose, and its
    // default-src 'none' runs no script, so site-runtime's C11 is told rather than failed. Every other surface is held to it.
    [
      "/authorize consent",
      "html",
      { url: consent, init: { redirect: "manual" }, noStore: true, inlineStyles: true },
    ],
    ["/authorize bad req", "other", { url: `${ORIGIN}/authorize`, init: { redirect: "manual" } }],
    ["/callback no code", "other", { url: `${ORIGIN}/callback`, init: { redirect: "manual" } }],
    [
      ".well-known/as",
      "json",
      { url: `${ORIGIN}/.well-known/oauth-authorization-server`, noStore: true },
    ],
    [".well-known/prm", "json", { url: `${ORIGIN}/.well-known/oauth-protected-resource` }],
    [
      "/mcp 401",
      "any",
      {
        url: `${ORIGIN}/mcp`,
        init: { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      },
    ],
    [
      "/ops/mcp 401",
      "other",
      {
        url: `${ORIGIN}/ops/mcp`,
        init: { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      },
    ],
    // The MCP host serves the machine surface only (src/mcp-host.ts): a 302 here is the Portal on the wrong host, a 200 is the app served to anyone.
    [
      "/portal/ not on this host",
      "other",
      { url: `${ORIGIN}/portal/`, init: { redirect: "manual" }, status: 404 },
    ],
    ["/nope 404", "other", { url: `${ORIGIN}/nope` }],
    [
      "/csp-report",
      "other",
      {
        url: `${ORIGIN}/csp-report`,
        init: {
          method: "POST",
          headers: { "Content-Type": "application/csp-report" },
          body: report,
        },
        status: 204,
      },
    ],
  ];

  let problems = [];
  const { polls, lost } = await poll(async () => {
    problems = [];
    for (const [label, cls, { url, init, noStore, status, inlineStyles }] of surfaces) {
      const resp = await request(url, {
        ...init,
        headers: { "Cache-Control": "no-cache", ...init?.headers },
      });
      const h = (name) => resp.headers.get(name);

      if (status && resp.status !== status)
        problems.push(`${label}: status ${resp.status}, expected ${status}`);
      if (noStore && !/no-store/i.test(h("cache-control") ?? ""))
        problems.push(
          `${label}: cache-control ${h("cache-control") ?? "(none)"}, expected no-store`,
        );

      for (const r of failures(
        checkSecurityHeaders(resp.headers, {
          site: "capsid-mcp",
          ...(inlineStyles ? { inlineStyles } : {}),
        }),
      ))
        problems.push(`${label}: ${r.name}: ${r.detail}`);
      if (cls === "html" && !(h("content-type") ?? "").toLowerCase().includes("text/html"))
        problems.push(`${label}: expected html, got ${h("content-type")}`);
    }
    return problems.length === 0;
  });

  if (lost) {
    record(
      "6 security headers per class",
      COULD_NOT_RUN,
      `polls=${polls}, the last without an answer: ${lost.message}`,
    );
    return;
  }
  record(
    "6 security headers per class",
    problems.length === 0,
    problems.length === 0
      ? `polls=${polls} ${surfaces.length} surfaces clean`
      : `polls=${polls} ${problems.length} problems: ${problems.slice(0, 6).join("; ")}${problems.length > 6 ? " ..." : ""}`,
  );
}

// The run stops here: it never follows the 302.
export async function gateAccessRedirect(clientId, form) {
  const body = new URLSearchParams({ handle: form.handle, decision: "approve" });
  let resp;
  try {
    // Once only: the consent handle works once, so a retried POST would be refused.
    resp = await request(
      `${ORIGIN}/authorize`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: form.cookies },
        body: body.toString(),
        redirect: "manual",
      },
      1,
    );
  } catch (err) {
    record("5 approve redirects to Access", COULD_NOT_RUN, noAnswer(err).message);
    return;
  }
  const location = resp.headers.get("location") ?? "";
  const problem = accessRedirectProblem(resp.status, location, ORIGIN);
  const parsed = URL.canParse(location) ? new URL(location) : null;
  const shown = parsed ? parsed.origin + parsed.pathname : location || "(none)";
  record(
    "5 approve redirects to Access",
    problem === null,
    `status=${resp.status} location=${shown}${problem ? `: ${problem}` : ""} (not followed)`,
  );
}

// Gate 7: the Portal on its own host (src/portal-host.ts). Without a session its root and any other path (here /mcp, which must not reach the MCP endpoint)
// redirect to the Access sign-in, from the Worker's login or Access at the edge; never the app, never a 401 from /mcp. Not followed.
