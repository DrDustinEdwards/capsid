import assert from "node:assert/strict";
import { test } from "node:test";
import { breaking, type Handler, healthy, HTML, NON_HTML, run, SHA } from "./verify-live-stub.ts";

test("a connection reset on the first try of every request is retried and the run passes", async () => {
  // The consent POST is single-shot (its handle works once), so it is spared.
  const { code, out } = await run(
    healthy,
    (req, nth) => nth === 1 && !(req.method === "POST" && req.url === "/authorize"),
  );
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /FAIL|NORUN/);
});

test("a server that never answers is could-not-run (exit 3), not a refusal (exit 1)", async () => {
  const { code, out } = await run(healthy, () => true);
  assert.equal(code, 3, out);
  assert.match(out, /NORUN {2}1 health \+ provenance/);
  assert.match(out, /NORUN {2}2 CIMD, DCR allowlisted/);
  assert.match(out, /NORUN {2}3 consent form renders/);
  assert.doesNotMatch(out, /FAIL {2}/);
});

test("a server that answers with errors is still a refusal: exit 1", async () => {
  const broken: Handler = (_req, res) => {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("down");
  };
  const { code, out } = await run(broken, () => false);
  assert.equal(code, 1, out);
  assert.match(out, /FAIL {2}1 health \+ provenance/);
});

test("a refusal outranks a gate that could not run: exit 1", async () => {
  const wrongSha: Handler = (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { ...NON_HTML, "content-type": "application/json" });
      return res.end(
        JSON.stringify({ status: "ok", sha: "0".repeat(40), store: { d1: "ok", fts: "ok" } }),
      );
    }
    healthy(req, res);
  };
  const { code, out } = await run(
    wrongSha,
    (req) => req.method === "POST" && req.url === "/authorize",
  );
  assert.equal(code, 1, out);
  assert.match(out, /FAIL {2}1 health \+ provenance/);
  assert.match(out, /NORUN {2}5 approve redirects to Access/);
});

test("gate 1 refuses a Worker whose FTS index is broken", async () => {
  const { code, out } = await run(
    breaking((req, res) => {
      if (req.url !== "/health") return false;
      res.writeHead(200, { ...NON_HTML, "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", sha: SHA, store: { d1: "ok", fts: "empty" } }));
      return true;
    }),
    () => false,
  );
  assert.equal(code, 1, out);
  assert.match(out, /FAIL {2}1 health \+ provenance\n.*d1=ok fts=empty/);
});

test("gate 6 refuses a consent page without no-store, a report sink that is not 204, and the Portal on the MCP host", async () => {
  const cases: Array<[Parameters<typeof breaking>[0], RegExp]> = [
    [
      (req, res) => {
        if (req.method !== "GET" || !req.url?.startsWith("/authorize?")) return false;
        res.writeHead(200, {
          ...HTML,
          "cache-control": "public, max-age=60",
          "set-cookie": "__Host-consent=c1; Path=/",
        });
        res.end(`<form method="post"><input type="hidden" name="handle" value="h1"></form>`);
        return true;
      },
      /\/authorize consent: cache-control public, max-age=60, expected no-store/,
    ],
    [
      (req, res) => {
        if (req.url !== "/csp-report") return false;
        res.writeHead(500, NON_HTML);
        res.end();
        return true;
      },
      /\/csp-report: status 500, expected 204/,
    ],
    [
      (req, res) => {
        if (req.url !== "/portal/") return false;
        res.writeHead(302, {
          ...NON_HTML,
          location: "https://sample.cloudflareaccess.com/cdn-cgi/access/sso/oidc/x/authorization",
        });
        res.end();
        return true;
      },
      /\/portal\/ not on this host: status 302, expected 404/,
    ],
  ];
  for (const [handler, line] of cases) {
    const { code, out } = await run(breaking(handler), () => false);
    assert.equal(code, 1, out);
    assert.match(out, /FAIL {2}6 security headers per class\n/);
    assert.match(out, line);
  }
});

test("gate 2 refuses a Worker that registers an unlisted redirect", async () => {
  const { code, out } = await run(
    breaking((req, res) => {
      if (req.url !== "/register") return false;
      res.writeHead(201, { ...NON_HTML, "content-type": "application/json" });
      res.end(JSON.stringify({ client_id: "registered" }));
      return true;
    }),
    () => false,
  );
  assert.equal(code, 1, out);
  assert.match(
    out,
    /FAIL {2}2 CIMD, DCR allowlisted\n.*answered 201 for an unlisted redirect; the DCR allowlist is open/,
  );
});

test("gate 2 refuses a probe document that is not its own URL's or is not served, and gates 3 to 5 do not run on it", async () => {
  const cases: Array<[Parameters<typeof breaking>[0], RegExp]> = [
    [
      (req, res) => {
        if (req.url !== "/probe-client.json") return false;
        res.writeHead(200, { ...NON_HTML, "content-type": "application/json" });
        res.end(
          JSON.stringify({
            client_id: "https://example.com/elsewhere.json",
            client_name: "probe",
            redirect_uris: ["https://example.com/verify-live-callback"],
            token_endpoint_auth_method: "none",
          }),
        );
        return true;
      },
      /not its own URL/,
    ],
    [
      (req, res) => {
        if (req.url !== "/probe-client.json") return false;
        res.writeHead(404, NON_HTML);
        res.end();
        return true;
      },
      /answered 404/,
    ],
  ];
  for (const [handler, line] of cases) {
    const { code, out } = await run(breaking(handler), () => false);
    assert.equal(code, 1, out);
    assert.match(out, /FAIL {2}2 CIMD, DCR allowlisted\n/);
    assert.match(out, line);
    assert.match(out, /FAIL {2}3 consent form renders\n.*skipped: no probe client from gate 2/);
  }
});
