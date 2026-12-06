// What every live gate shares: the origin, the polling budget, one request with its retries, and the results the gates record.
import { errorMessage } from "@dustinedwards/site-runtime/log";

export const ORIGIN = (process.argv[2] ?? "https://mcp.dustinedwards.info").replace(/\/$/, "");
// Overridable because CI's sha gate waits on a rollout that has only just started and needs a longer budget.
export const POLL_ATTEMPTS = Number(process.env.VERIFY_POLL_ATTEMPTS ?? 10);
export const POLL_INTERVAL_MS = Number(process.env.VERIFY_POLL_INTERVAL_MS ?? 3000);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A gate that got no answer has not refused anything: a thrown fetch is retried, and a gate whose requests all throw is COULD NOT RUN.
// The script then exits 3 rather than 1 when nothing failed; the live gate rolls back on exit 1 only.
export const FETCH_TRIES = Number(process.env.VERIFY_FETCH_TRIES ?? 3);
export const FETCH_TIMEOUT_MS = Number(process.env.VERIFY_FETCH_TIMEOUT_MS ?? 20000);
export const EXIT_REFUSED = 1;
export const EXIT_COULD_NOT_RUN = 3;

class NoAnswer extends Error {
  constructor(url, cause) {
    super(`no answer from ${String(url).split("?")[0]}: ${errorMessage(cause)}`);
  }
}

// During devkit worker-deploy's gradual rollout WORKERS_VERSION_OVERRIDE names the new version; every request carries it as Cloudflare-Workers-Version-Overrides so each gate judges it, not whichever one the split picks.
const VERSION_OVERRIDE = process.env.WORKERS_VERSION_OVERRIDE ?? "";

// One request, body read included (a reset can land mid-body). Retries a throw `tries` times, then throws NoAnswer; a response
// of any status is an answer. Gates that poll one URL pass tries=1, because the poll loop is their retry.
export async function request(url, init = {}, tries = FETCH_TRIES) {
  const headers = VERSION_OVERRIDE
    ? { ...init.headers, "Cloudflare-Workers-Version-Overrides": VERSION_OVERRIDE }
    : init.headers;
  let last;
  for (let i = 1; i <= tries; i++) {
    try {
      const resp = await fetch(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const text = await resp.text();
      return { status: resp.status, ok: resp.ok, headers: resp.headers, text };
    } catch (err) {
      last = err;
      if (i < tries) await sleep(POLL_INTERVAL_MS);
    }
  }
  throw new NoAnswer(url, last);
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function noAnswer(err) {
  if (err instanceof NoAnswer) return err;
  throw err;
}

// Runs `step` until it returns true or the attempts run out; a NoAnswer from a step is that attempt's loss. Rethrows anything else.
export async function poll(step) {
  let lost = null;
  for (let polls = 1; polls <= POLL_ATTEMPTS; polls++) {
    lost = null;
    try {
      if (await step()) return { polls, lost };
    } catch (err) {
      lost = noAnswer(err);
    }
    if (polls < POLL_ATTEMPTS) await sleep(POLL_INTERVAL_MS);
  }
  return { polls: POLL_ATTEMPTS, lost };
}

export const COULD_NOT_RUN = "could-not-run";
export const results = [];
export function record(gate, passed, detail) {
  results.push({ gate, passed, detail });
  const tag = passed === COULD_NOT_RUN ? "NORUN" : passed ? "PASS" : "FAIL";
  console.log(`${tag}  ${gate}\n      ${detail}`);
}

// The same response shows the store is bound and the FTS index intact (a Worker on a stale wrangler.jsonc still answers /health). The FTS probe is a MATCH pinned to one document, because COUNT(*) and integrity-check pass on an emptied external-content index.
// pass or warn is up (a warn is a stale backup or quiet task, which gate 1c and the Portal report), fail is a 503. "ok" is the older shape, which a rollback still serves.
export function isUp(status) {
  return status === "pass" || status === "warn" || status === "ok";
}
