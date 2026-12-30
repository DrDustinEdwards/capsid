// The Portal host and the MCP call.
import { probeMcp } from "../mcp-probe-lib.mjs";
import { ORIGIN, request, noAnswer, poll, COULD_NOT_RUN, record } from "./context.mjs";

const PORTAL_ORIGIN = (process.env.PORTAL_ORIGIN ?? "https://portal.dustinedwards.info").replace(
  /\/$/,
  "",
);
// Gate 7: the Portal on its own host (src/portal-host.ts). Without a session its root and any other path (here /mcp, which must not reach the MCP endpoint)
// redirect to the Access sign-in, from the Worker's login or Access at the edge; never the app, never a 401 from /mcp. Not followed.
export async function gatePortalHost() {
  const problems = [];
  for (const path of ["/", "/mcp"]) {
    let resp;
    try {
      resp = await request(`${PORTAL_ORIGIN}${path}`, {
        redirect: "manual",
        headers: { "Cache-Control": "no-cache" },
      });
    } catch (err) {
      record(
        "7 Portal host sends to Access",
        COULD_NOT_RUN,
        `${PORTAL_ORIGIN}${path}: ${noAnswer(err).message}`,
      );
      return;
    }
    const location = resp.headers.get("location") ?? "";
    const host = URL.canParse(location) ? new URL(location).hostname : "";
    if (resp.status !== 302 || !host.endsWith(".cloudflareaccess.com")) {
      problems.push(
        `${path}: status ${resp.status}, location host ${host || "(none)"}; expected 302 to the Access team domain`,
      );
    }
  }
  record(
    "7 Portal host sends to Access",
    problems.length === 0,
    problems.length === 0
      ? `${PORTAL_ORIGIN} / and /mcp redirect to Access (not followed)`
      : problems.join("; "),
  );
}

// The only gate that reaches the tools, so the only one that sees a deploy whose sign-in works and whose connection does not.
// A refusal exits 1 and ci.yml rolls the deploy back. No key on a workflow run is could-not-run (exit 3: the run fails, nothing
// rolls back), because the secret is always set there; by hand it asserts nothing and says so.
export async function gateMcpCall() {
  const key = process.env.CAPSID_LIVE_PROBE_KEY;
  if (!key) {
    record(
      "8 MCP call through /ops/mcp",
      process.env.GITHUB_ACTIONS ? COULD_NOT_RUN : true,
      "SKIPPED: no CAPSID_LIVE_PROBE_KEY, so no MCP call was made. This run asserts nothing about the connection.",
    );
    if (process.env.GITHUB_ACTIONS)
      console.log(
        "::error::live gate 8 could not run: the CAPSID_LIVE_PROBE_KEY secret is not set, so the MCP connection was not checked (docs/rollback.md).",
      );
    return;
  }
  const post = async (body, headers) => {
    const resp = await request(`${ORIGIN}/ops/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Cache-Control": "no-cache",
        ...headers,
      },
      body,
    });
    return { status: resp.status, text: resp.text };
  };
  let problems = [];
  const { polls, lost } = await poll(async () => {
    problems = await probeMcp(post);
    return problems.length === 0;
  });
  if (lost) {
    record(
      "8 MCP call through /ops/mcp",
      COULD_NOT_RUN,
      `polls=${polls}, the last without an answer: ${lost.message}`,
    );
    return;
  }
  record(
    "8 MCP call through /ops/mcp",
    problems.length === 0,
    problems.length === 0
      ? `polls=${polls} 2025-11-25 and 2026-07-28: handshake, tools/list, read`
      : `polls=${polls} ${problems.join("; ")}`,
  );
}
