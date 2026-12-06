import { hmacSha256Hex } from "@dustinedwards/site-runtime/encoding";
import { safeEqual } from "@dustinedwards/site-runtime/compare";
import type { Env } from "./env";
import {
  isOffaccountAudit,
  isOffaccountSite,
  OFFACCOUNT_AUDIT_SOURCES,
  OFFACCOUNT_AUDITS,
  OFFACCOUNT_DEFAULT_SITE,
  OFFACCOUNT_SITES,
  OFFACCOUNT_SOURCES,
  type OffaccountAudit,
  type OffaccountSite,
} from "./offaccount";
import { readCapped } from "@dustinedwards/site-runtime/body";
import { MINUTE_MS } from "./time";
import { callSignal } from "./call-signal";
import { textResponse } from "@dustinedwards/site-runtime/http";
import { CF_API } from "./ops-cloudflare";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";

// The signed endpoints that are not MCP: the backup credential mint and the Amazon copy's report.
// Each is HMAC over timestamp and body, refused outside a time window, with a jti the database claims.

// Signed with a backup-specific key derived under its own context, so the copy job's
// key opens read access to backups/json/ on a pinned site's backup bucket
// (src/offaccount.ts) and nothing else. Not under /ops/: an /ops/ path would invite
// adding the bearer-key check.
export const BACKUP_CREDENTIAL_PATH = "/backup/credential";

// A signature older than this is refused. It bounds replay to the window in which a
// request is still plausibly in flight; a CI job that takes over half an hour to POST
// its own result has a different problem.
const SIGNATURE_MAX_AGE_MS = 30 * MINUTE_MS;

// A signed request is a few hundred bytes of JSON. This is three orders of magnitude
// of headroom and still refuses a body that is trying to be something else.
export const MAX_REPORT_BYTES = 16_384;

// Claims a request's nonce, or refuses it. The database decides, not the code.
export async function claimJti(
  db: D1Database,
  scope: string,
  jti: string,
): Promise<{ ok: true } | Refusal> {
  try {
    const { results } = await db
      .prepare(
        `INSERT INTO improve_jti (scope, jti) VALUES (?1, ?2)
         ON CONFLICT(scope, jti) DO NOTHING
         RETURNING jti`,
      )
      .bind(scope, jti)
      .all<{ jti: string }>();
    if (results.length === 1) return { ok: true };
    return {
      ok: false,
      status: 409,
      refusal: "replay: this signed request (jti) was already accepted",
    };
  } catch (err) {
    return {
      ok: false,
      status: 503,
      refusal: `could not verify replay status (${errorMessage(err)}); refusing the request`,
    };
  }
}

// The backup key: IMPROVE_SCORE_SECRET, the Worker's one root secret, under the backup's own
// context string.
export async function deriveBackupCredentialKey(rootSecret: string): Promise<string> {
  return hmacSha256Hex(rootSecret, "capsid-backup-credential:v1");
}

type Refusal = { ok: false; status: number; refusal: string };

// An HMAC over `timestamp.path.body` (the timestamp inside the signature, or it could be rewritten past the
// age check; the path inside it, so a body signed for one endpoint cannot be replayed at the other) with
// the backup key, inside the window both ways, compared timing-safe. The older `timestamp.body` form is
// still admitted, and logged, until every signer has moved to the path form (capsid-backups, the restore
// rehearsal); then this function drops it.
export async function verifyBackupSignature(
  env: Pick<Env, "IMPROVE_SCORE_SECRET">,
  signed: { timestamp: string; signature: string; body: string; path: string },
  now: Date,
): Promise<{ ok: true } | Refusal> {
  if (!env.IMPROVE_SCORE_SECRET)
    return {
      ok: false,
      status: 503,
      refusal: "backup credentials are not configured: IMPROVE_SCORE_SECRET is unset",
    };
  const at = Date.parse(signed.timestamp);
  if (Number.isNaN(at))
    return { ok: false, status: 400, refusal: "missing or unparseable timestamp header" };
  const age = now.getTime() - at;
  // A future timestamp is as much a replay handle as a past one; the window allows clock skew.
  if (Math.abs(age) > SIGNATURE_MAX_AGE_MS)
    return {
      ok: false,
      status: 401,
      refusal: `request timestamp is ${Math.round(age / 1000)}s from now, outside the accepted window`,
    };
  const key = await deriveBackupCredentialKey(env.IMPROVE_SCORE_SECRET);
  const given = signed.signature.trim().toLowerCase();
  const bound = await hmacSha256Hex(key, `${signed.timestamp}.${signed.path}.${signed.body}`);
  if (await safeEqual(given, bound)) return { ok: true };
  const legacy = await hmacSha256Hex(key, `${signed.timestamp}.${signed.body}`);
  if (!(await safeEqual(given, legacy)))
    return { ok: false, status: 401, refusal: "backup credential signature does not verify" };
  logEvent(
    "BACKUP_SIGNATURE_UNBOUND",
    { message: `BACKUP_SIGNATURE_UNBOUND ${signed.path} signed without the path` },
    { level: "warn" },
  );
  return { ok: true };
}

function parseJsonBody(
  body: string,
): { ok: true; parsed: unknown } | { ok: false; refusal: string } {
  try {
    return { ok: true, parsed: JSON.parse(body) };
  } catch {
    return { ok: false, refusal: "the credential request body is not JSON" };
  }
}

function jtiOf(parsed: unknown): { ok: true; jti: string } | { ok: false; refusal: string } {
  const jti = (parsed as { jti?: unknown } | null)?.jti;
  if (typeof jti !== "string" || jti.length < 8 || jti.length > 128) {
    return {
      ok: false,
      refusal: "the credential request body must carry a jti of 8 to 128 characters",
    };
  }
  return { ok: true, jti };
}

// The copy reads backups within minutes of asking; an hour is generous headroom and
// far under the API's 7-day ceiling.
const CREDENTIAL_TTL_SECONDS = 3600;

// Everything the copy job needs to read R2 with no long-lived repo secret,
// including the endpoint so the account id lives in no repo either.
export interface ScopedCredential {
  access_key_id: string;
  secret_access_key: string;
  session_token: string;
  endpoint: string;
  bucket: string;
  // The dump runs. files_prefix is d1-dump's backupFiles copies of the site's media.
  prefix: string;
  files_prefix: string;
  expires_in: number;
}

const MINT_TIMEOUT_MS = 10_000;

// The call to the temp-access-credentials API: object-read-only, one hour, one bucket,
// the dump and files prefixes, derived from the named parent token. The parent's secret never leaves the
// dashboard; the Worker holds only its access key id and the mint token.
async function mintScopedCredential(
  env: Env,
  scope: { bucket: string; prefix: string; filesPrefix: string; parentAccessKeyId: string },
): Promise<
  { ok: true; credential: ScopedCredential } | { ok: false; status: number; refusal: string }
> {
  const resp = await fetch(`${CF_API}/accounts/${env.R2_ACCOUNT_ID}/r2/temp-access-credentials`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.R2_TEMP_CRED_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      bucket: scope.bucket,
      parentAccessKeyId: scope.parentAccessKeyId,
      permission: "object-read-only",
      ttlSeconds: CREDENTIAL_TTL_SECONDS,
      prefixes: [...new Set([scope.prefix, scope.filesPrefix])],
    }),
    signal: callSignal(MINT_TIMEOUT_MS),
  });
  if (!resp.ok) {
    return {
      ok: false,
      status: 502,
      refusal: `the temp-access-credentials API answered ${resp.status}: ${(await resp.text()).slice(0, 300)}`,
    };
  }
  const data = (await resp.json()) as {
    result?: { accessKeyId?: string; secretAccessKey?: string; sessionToken?: string };
  };
  const minted = data.result;
  if (!minted?.accessKeyId || !minted.secretAccessKey || !minted.sessionToken) {
    return {
      ok: false,
      status: 502,
      refusal: "the temp-access-credentials API answered without the three credential fields",
    };
  }
  return {
    ok: true,
    credential: {
      access_key_id: minted.accessKeyId,
      secret_access_key: minted.secretAccessKey,
      session_token: minted.sessionToken,
      endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      bucket: scope.bucket,
      prefix: scope.prefix,
      files_prefix: scope.filesPrefix,
      expires_in: CREDENTIAL_TTL_SECONDS,
    },
  };
}

const BACKUP_DUMP_PREFIX = "backups/json/";
// Where d1-dump's backupFiles keeps each site's media copies, beside the dumps.
const BACKUP_FILES_PREFIX = "files/";

// Derived from its own parent token. One parent covers every pinned site's bucket; the
// bucket each mint is scoped to comes from the pinned table, never the caller.
export async function mintBackupCredential(
  env: Env,
  site: OffaccountSite = OFFACCOUNT_DEFAULT_SITE,
  audit?: OffaccountAudit,
): Promise<
  { ok: true; credential: ScopedCredential } | { ok: false; status: number; refusal: string }
> {
  if (!env.R2_TEMP_CRED_TOKEN || !env.R2_BACKUP_PARENT_ACCESS_KEY_ID || !env.R2_ACCOUNT_ID) {
    return {
      ok: false,
      status: 503,
      refusal:
        "backup credential minting is not configured. Set R2_TEMP_CRED_TOKEN, R2_BACKUP_PARENT_ACCESS_KEY_ID and R2_ACCOUNT_ID with wrangler secret put.",
    };
  }
  // An MCP tool-call log (audit) is one bucket read on tool-calls/ alone; a site is its backups
  // bucket read on the dumps and the media copies.
  return mintScopedCredential(env, {
    bucket: audit ? OFFACCOUNT_AUDIT_SOURCES[audit] : OFFACCOUNT_SOURCES[site].bucket,
    prefix: audit ? AUDIT_PREFIX : BACKUP_DUMP_PREFIX,
    filesPrefix: audit ? AUDIT_PREFIX : BACKUP_FILES_PREFIX,
    parentAccessKeyId: env.R2_BACKUP_PARENT_ACCESS_KEY_ID,
  });
}

const AUDIT_PREFIX = "tool-calls/";

// A jti and an optional site. The site only picks a row of the pinned table, so an
// unknown one is refused here, before the jti is spent or anything is minted.
export function parseBackupCredentialRequest(
  body: string,
):
  | { ok: true; jti: string; site: OffaccountSite; audit?: undefined }
  | { ok: true; jti: string; audit: OffaccountAudit; site?: undefined }
  | { ok: false; refusal: string } {
  const json = parseJsonBody(body);
  if (!json.ok) return json;
  const jti = jtiOf(json.parsed);
  if (!jti.ok) return jti;
  const { site, audit } = (json.parsed ?? {}) as { site?: unknown; audit?: unknown };
  if (audit !== undefined) {
    if (site !== undefined)
      return {
        ok: false,
        refusal: "the credential request names a site or an audit log, not both",
      };
    if (typeof audit !== "string" || !isOffaccountAudit(audit)) {
      return {
        ok: false,
        refusal: `the credential request names no known audit log; the logs are ${OFFACCOUNT_AUDITS.join(", ")}`,
      };
    }
    return { ok: true, jti: jti.jti, audit };
  }
  if (site === undefined) return { ok: true, jti: jti.jti, site: OFFACCOUNT_DEFAULT_SITE };
  if (typeof site !== "string" || !isOffaccountSite(site)) {
    return {
      ok: false,
      refusal: `the credential request names no known site; the sites are ${OFFACCOUNT_SITES.join(", ")}`,
    };
  }
  return { ok: true, jti: jti.jti, site };
}

// The front of both backup endpoints (src/routes.ts): a bounded body, the signature over the X-Backup-*
// header pair, the parse, then the jti, spent only once the body is known good.
export async function signedRequestBody<T extends { jti: string }>(
  request: Request,
  env: Env,
  opts: {
    scope: string;
    event: string;
    parse: (body: string) => ({ ok: true } & T) | { ok: false; refusal: string };
  },
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  // Counted as it arrives, so an oversized body is refused before it is in memory or reaches the HMAC.
  const body = await readCapped(request, MAX_REPORT_BYTES);
  if (body === null)
    return {
      ok: false,
      response: textResponse(`request too large: exceeds ${MAX_REPORT_BYTES} bytes`, 413),
    };
  const verdict = await verifyBackupSignature(
    env,
    {
      timestamp: request.headers.get("X-Backup-Timestamp") ?? "",
      signature: request.headers.get("X-Backup-Signature") ?? "",
      body,
      path: new URL(request.url).pathname,
    },
    new Date(),
  );
  if (!verdict.ok) {
    logEvent(opts.event, { message: `${opts.event} ${verdict.refusal}` }, { level: "error" });
    return { ok: false, response: textResponse(verdict.refusal, verdict.status) };
  }
  const parsed = opts.parse(body);
  if (!parsed.ok) return { ok: false, response: textResponse(parsed.refusal, 400) };
  const claim = await claimJti(env.DB, opts.scope, parsed.jti);
  if (!claim.ok) return { ok: false, response: textResponse(claim.refusal, claim.status) };
  return { ok: true, value: parsed };
}
