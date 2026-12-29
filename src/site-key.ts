import type { Env } from "./env";
import type { FetchLike } from "./http";
import { CF_API } from "./ops-cloudflare";
import { readSiteRow } from "./ops-sites";
import { auditStatement } from "./store-guards";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
import { base64url } from "@dustinedwards/site-runtime/encoding";
import { callSignal } from "./call-signal";

// SET A SITE KEY (create a site key and set it on both sides, never shown), served only as the
// site_key_rotate control, from a click in the Portal (src/controls-base.ts PORTAL_ONLY).

export const CARREL_SCRIPT = "carrel-desk";
export const SITE_SECRET = "CARREL_SITE_KEY";
const SCRIPT = /^[A-Za-z0-9_-]{1,63}$/;
const KEY_BYTES = 32;
const CF_TIMEOUT_MS = 15_000;

/** Carrel's name for a site's key: SITE_<NAMESPACE>_KEY, upper case, dashes as underscores. */
function carrelSecretName(namespace: string): string {
  return `SITE_${namespace.toUpperCase().replace(/-/g, "_")}_KEY`;
}

/** A new key: 32 random bytes, base64url, 43 characters (site-api refuses under 32). */
function mintSiteKey(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
}

async function putSecret(
  fetchImpl: FetchLike,
  token: string,
  account: string,
  script: string,
  name: string,
  value: string,
): Promise<{ ok: true } | { ok: false; error: string; unanswered?: true }> {
  let res: Response;
  try {
    res = await fetchImpl(`${CF_API}/accounts/${account}/workers/scripts/${script}/secrets`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "capsid (set site key)",
      },
      body: JSON.stringify({ name, text: value, type: "secret_text" }),
      signal: callSignal(CF_TIMEOUT_MS),
    });
  } catch (err) {
    // A call that timed out may still have been carried out.
    return {
      ok: false,
      unanswered: true,
      error: `no answer from Cloudflare: ${errorMessage(err).slice(0, 120)}`,
    };
  }
  // Only Cloudflare's own error messages are read back, never the request.
  let messages = "";
  try {
    const body = (await res.json()) as { success?: boolean; errors?: Array<{ message?: string }> };
    if (res.ok && body.success === true) return { ok: true };
    messages = (body.errors ?? [])
      .map((e) => e.message ?? "")
      .filter(Boolean)
      .join("; ");
  } catch {
    messages = "the answer was not JSON";
  }
  const hint =
    res.status === 403 ? " CF_SECRETS_TOKEN needs Workers Scripts Edit on the account." : "";
  return {
    ok: false,
    error: `Cloudflare answered ${res.status}: ${messages || "no error message"}.${hint}`,
  };
}

// Where a new key would go, or why none can be minted: the token and account it is set with, and
// the site's Worker from its ops_sites row. Reads only, so the site_key_rotate control's preview
// (src/controls-plan.ts) refuses exactly what this refuses.
export async function siteKeyTarget(
  env: Env,
  namespace: string,
): Promise<
  | { ok: true; token: string; account: string; siteScript: string; carrelSecret: string }
  | { ok: false; refusal: string }
> {
  const token = env.CF_SECRETS_TOKEN?.trim();
  const account = env.CF_ACCOUNT_ID?.trim() || env.R2_ACCOUNT_ID?.trim();
  if (!token || !account) {
    return {
      ok: false,
      refusal: `no key was minted: ${!token ? "CF_SECRETS_TOKEN is not set" : "neither CF_ACCOUNT_ID nor R2_ACCOUNT_ID is set"}. The seat sets CF_SECRETS_TOKEN, a token with Workers Scripts Edit (docs/portal.md, "Site keys").`,
    };
  }
  const row = await readSiteRow(env.DB, namespace);
  if (!row || row.platform !== "cloudflare" || !row.script || !SCRIPT.test(row.script)) {
    return {
      ok: false,
      refusal: `no key was minted: ${namespace}'s site row names no Cloudflare Worker script, so there is no site Worker to set it on.`,
    };
  }
  return {
    ok: true,
    token,
    account,
    siteScript: row.script,
    carrelSecret: carrelSecretName(namespace),
  };
}

export async function setSiteKey(
  env: Env,
  actor: string,
  namespace: string,
  fetchImpl: FetchLike = fetch,
  /** The Worker the preview named. A site row edited since would send the key to another one. */
  previewed?: string,
) {
  const target = await siteKeyTarget(env, namespace);
  if (!target.ok) throw new Error(target.refusal);
  const { token, account, siteScript, carrelSecret } = target;
  if (previewed !== undefined && previewed !== siteScript)
    throw new Error(
      `${namespace}'s Worker is ${siteScript} now, not the ${previewed} the preview named. Nothing was set. Preview again.`,
    );

  const key = mintSiteKey();
  const site = await putSecret(fetchImpl, token, account, siteScript, SITE_SECRET, key);
  const carrel = site.ok
    ? await putSecret(fetchImpl, token, account, CARREL_SCRIPT, carrelSecret, key)
    : null;
  const result = {
    namespace,
    site: {
      script: siteScript,
      secret: SITE_SECRET,
      set: site.ok,
      ...(site.ok ? {} : { error: site.error }),
    },
    carrel: carrel
      ? {
          script: CARREL_SCRIPT,
          secret: carrelSecret,
          set: carrel.ok,
          ...(carrel.ok ? {} : { error: carrel.error }),
        }
      : {
          script: CARREL_SCRIPT,
          secret: carrelSecret,
          set: false,
          error:
            "not attempted: the site Worker did not take the key, so Carrel keeps the key the site still holds",
        },
  };
  const matched = site.ok && carrel?.ok === true;
  // The record of the change, never the value.
  try {
    await auditStatement(env.DB, actor, "set_site_key", namespace, null, result).run();
  } catch (err) {
    logEvent(
      "AUDIT_INSERT_FAILED",
      {
        message: `AUDIT_INSERT_FAILED set_site_key ${namespace}: ${errorMessage(err)}`,
      },
      { level: "error" },
    );
  }
  return {
    ...result,
    matched,
    note: matched
      ? "A new key was minted and set on both Workers. Its value is not shown anywhere. Each Worker serves it from its next request."
      : site.ok
        ? "THE TWO SIDES DIFFER: the site Worker holds the new key and Carrel does not, so Carrel's calls to the site are refused until they match. Call again: it mints a fresh key and sets both."
        : site.unanswered
          ? "THE SITE WORKER MAY HOLD A NEW KEY: Cloudflare did not answer, so the key may have been set there, and Carrel was not touched. Call again: it mints a fresh key and sets both."
          : "Nothing changed: the site Worker did not take the key, and Carrel was not touched.",
  };
}
