// Gates 1 to 2b: /health, the backup freshness, the canary, and the CIMD and DCR documents.
import { CANARY_CLIENT, OAUTH_KV } from "../bindings.mjs";
import { canaryReport, checkCanary } from "../canary-lib.mjs";
import {
  PROBE_REDIRECT,
  probeClientId,
  probeDocumentProblem,
  registrationProblem,
} from "../cimd-probe-lib.mjs";
import { checkBackupFreshness } from "../freshness-lib.mjs";
import {
  ORIGIN,
  POLL_INTERVAL_MS,
  sleep,
  FETCH_TRIES,
  FETCH_TIMEOUT_MS,
  request,
  parseJson,
  noAnswer,
  poll,
  COULD_NOT_RUN,
  record,
  isUp,
} from "./context.mjs";

export async function gateHealth() {
  const expected = process.env.EXPECT_SHA;
  /** @type {any} */
  let data = null;
  const { polls, lost } = await poll(async () => {
    const resp = await request(`${ORIGIN}/health`, { headers: { "Cache-Control": "no-cache" } }, 1);
    data = parseJson(resp.text);
    // Keep polling through any not-yet-converged state, including a non-JSON response: the previous version may still be serving.
    const storeOk = data?.store?.d1 === "ok" && data?.store?.fts === "ok";
    return (
      resp.status === 200 && isUp(data?.status) && (!expected || data.sha === expected) && storeOk
    );
  });
  if (lost) {
    record(
      "1 health + provenance",
      COULD_NOT_RUN,
      `polls=${polls}, the last without an answer: ${lost.message}`,
    );
    return;
  }
  const live = isUp(data?.status);
  const shaOk = !expected || data?.sha === expected;
  const d1 = data?.store?.d1 ?? "(absent)";
  const fts = data?.store?.fts ?? "(absent)";
  const passed = live && shaOk && d1 === "ok" && fts === "ok";
  const detail =
    `status=${data?.status ?? "?"} sha=${(data?.sha ?? "?").slice(0, 8)} d1=${d1} fts=${fts} polls=${polls}` +
    (expected ? ` expected=${expected.slice(0, 8)}${shaOk ? " MATCH" : " MISMATCH"}` : "");
  record("1 health + provenance", passed, detail);
}

// Overridable only so test/verify-live-no-answer.test.ts can serve the document from its stub.
const PROBE_CLIENT = process.env.VERIFY_PROBE_CLIENT_ID ?? probeClientId(ORIGIN);

// The Worker under test serves the probe document: no answer is could-not-run; a non-200 or a wrong document is this deploy's fault.
export async function gateCimdAndDcr() {
  let metadata;
  let register;
  try {
    metadata = await request(`${ORIGIN}/.well-known/oauth-authorization-server`, {
      headers: { "Cache-Control": "no-cache" },
    });
    register = await request(`${ORIGIN}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "capsid verify-live probe",
        redirect_uris: [PROBE_REDIRECT],
        token_endpoint_auth_method: "none",
      }),
    });
  } catch (err) {
    record("2 CIMD, DCR allowlisted", COULD_NOT_RUN, noAnswer(err).message);
    return null;
  }
  const refused = registrationProblem(
    parseJson(metadata.text),
    ORIGIN,
    register.status,
    parseJson(register.text),
  );
  if (refused) {
    record("2 CIMD, DCR allowlisted", false, `register=${register.status}: ${refused}`);
    return null;
  }
  // Polled like gates 1 and 6: the first reads after a deploy can reach the previous version.
  /** @type {any} */
  let doc;
  const { polls, lost } = await poll(async () => {
    doc = await request(PROBE_CLIENT, {
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    });
    return doc.ok;
  });
  if (lost) {
    record(
      "2 CIMD, DCR allowlisted",
      COULD_NOT_RUN,
      `the probe document could not be read: ${lost.message}`,
    );
    return COULD_NOT_RUN;
  }
  if (!doc.ok) {
    const body = doc.text.slice(0, 80).replace(/\s+/g, " ");
    record(
      "2 CIMD, DCR allowlisted",
      false,
      `the probe document answered ${doc.status} at ${PROBE_CLIENT} (polls=${polls} server=${doc.headers.get("server") ?? "?"} body=${JSON.stringify(body)})`,
    );
    return null;
  }
  const bad = probeDocumentProblem(parseJson(doc.text), PROBE_CLIENT, PROBE_REDIRECT);
  record(
    "2 CIMD, DCR allowlisted",
    bad === null,
    `register=${register.status} probe=${PROBE_CLIENT} polls=${polls}${bad ? `: ${bad}` : ""}`,
  );
  return bad === null ? PROBE_CLIENT : null;
}

// The KV REST status separates 200 (PASS), 404 (FAIL, data loss) and anything else (FAIL, not data loss).
// Write the gate label out at every record() call: test/counts.test.ts counts distinct literal labels, so a label behind a variable is a gate the count cannot see.
export async function gateCanary() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const key = `client:${CANARY_CLIENT.id}`;

  if (!account || !token) {
    record(
      "2b canary client record",
      true,
      `SKIPPED: no CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN, so ${key} was not read. This run asserts nothing about it.`,
    );
    return;
  }

  const retryingFetch = async (url, init) => {
    let last;
    for (let i = 1; i <= FETCH_TRIES; i++) {
      try {
        return await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      } catch (err) {
        last = err;
        if (i < FETCH_TRIES) await sleep(POLL_INTERVAL_MS);
      }
    }
    throw last;
  };
  const result = await checkCanary({
    fetchImpl: retryingFetch,
    base: `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${OAUTH_KV.id}`,
    clientId: CANARY_CLIENT.id,
    auth: { Authorization: `Bearer ${token}` },
  });
  const { passed, detail } = canaryReport(result, CANARY_CLIENT.id, OAUTH_KV.name);
  // UNREACHABLE and TTL-UNVERIFIED say nothing about this deploy: could-not-run, no rollback.
  const unread = result.outcome === "unreachable" || result.outcome === "ttl-unverified";
  record("2b canary client record", unread ? COULD_NOT_RUN : passed, detail);
}

export async function gateBackupFreshness() {
  const assertFresh = process.env.ASSERT_BACKUP_FRESH === "1";
  let data = null;
  try {
    const resp = await request(`${ORIGIN}/health`, { headers: { "Cache-Control": "no-cache" } });
    data = parseJson(resp.text);
  } catch (err) {
    data = null;
    if (assertFresh) {
      record(
        "1c backup freshness",
        COULD_NOT_RUN,
        `/health could not be read: ${noAnswer(err).message}`,
      );
      return;
    }
  }
  const verdict = checkBackupFreshness(data, { assert: assertFresh });
  record("1c backup freshness", verdict.passed, verdict.detail);
}

// Gate 3: the consent form renders. A 302 means the fast path was taken and the run is VOID, not a plain fail.
