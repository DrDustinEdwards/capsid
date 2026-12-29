import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

// What is written here is what the config cannot say: secrets, the OAuth provider the library
// injects, the optional assets binding, and the build stamps.
export interface Env extends Omit<
  GeneratedEnv,
  "GITHUB_APP_CLIENT_ID" | "EMAIL" | "ALERT_FROM" | "EMAIL_ROUTING" | "CLAUDE_WAKE_URL"
> {
  OAUTH_PROVIDER: OAuthHelpers;
  MAINTENANCE?: string;
  COOKIE_ENCRYPTION_KEY: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_SAAS_CLIENT_ID?: string;
  ACCESS_SAAS_CLIENT_SECRET?: string;
  ADMIN_EMAIL?: string;
  // Co-owners: comma-separated emails admitted exactly like ADMIN_EMAIL (src/auth.ts site-runtime
  // isAdminEmail), each recorded under its own verified email, `access:<email>`. A co-owner cannot
  // change ADMIN_EMAIL or this list: both are set only in Cloudflare.
  CO_OWNER_EMAILS?: string;
  // The Audience tag of the self-hosted Access application that covers only
  // portal.dustinedwards.info/admin/access-drift, Service Auth only, for the drift check's service
  // token (src/index.ts). Unset, that path is 404 to everyone.
  ACCESS_DRIFT_AUD?: string;
  CF_OPS_TOKEN?: string;
  AI_GATEWAY_ID?: string;
  // The PR reviewer's key (src/review.ts), from the Anthropic Console workspace that caps its spend.
  ANTHROPIC_API_KEY?: string;
  CF_ACCOUNT_ID?: string;
  // The Portal's site_key_rotate control (src/site-key.ts): a token with Workers Scripts Edit, to
  // set a site's key as a secret on its Worker and on Carrel. Apart from CF_OPS_TOKEN because it
  // writes. Unset, the control mints nothing and says why.
  CF_SECRETS_TOKEN?: string;
  GSC_SERVICE_ACCOUNT_KEY?: string;
  // Bing Webmaster Tools' read (src/bing-webmaster.ts): the API key from Bing Webmaster Tools'
  // Settings, API access. Bing gives it no narrower scope, so the module calls only Get methods.
  // Unset, capsid_inspect_repo action bing reads nothing and says why.
  BING_WEBMASTER_API_KEY?: string;
  ASSETS?: Fetcher;
  // The Portal's pages, their own Worker (dashboard/src/entry.ts); `ping` is what /health calls.
  PORTAL_PAGES?: { ping(): Promise<string> };
  GITHUB_APP_CLIENT_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  BUILD_SHA?: string;
  // Root secret the backup credential key (src/signed-requests.ts) is derived from. Named for the improve loop that first used it;
  // renaming a Worker secret is a step only the seat can take.
  IMPROVE_SCORE_SECRET?: string;
  // The backup credential mint (src/signed-requests.ts): the temp-access-credentials token and the
  // parent it derives from. Omitted from RepoEnv.
  R2_TEMP_CRED_TOKEN?: string;
  R2_ACCOUNT_ID?: string;
  R2_BACKUP_PARENT_ACCESS_KEY_ID?: string;
  // Each site's operator token is a secret named by that site's configuration
  // (<NAME>_OPERATOR_TOKEN, src/site-operator.ts), read by name and never declared here.
  DCR_REDIRECT_URIS?: string;
  // The daily digest (src/digest.ts) sends only when EMAIL_ROUTING is "on". EMAIL, ALERT_FROM and
  // EMAIL_ROUTING come from the example (worker-configuration.d.ts) and are widened to optional
  // here, so the code keeps saying which is missing when one is not set.
  EMAIL?: SendEmail;
  EMAIL_ROUTING?: string;
  VAPID_PRIVATE_KEY?: string;
  ALERT_EMAIL?: string;
  ALERT_FROM?: string;
  // capsid_message_grokbot (src/tools/grokbot.ts): each bot's webhook URL and key (Front, then Sites). A bot
  // without both is off.
  GROKBOT_WEBHOOK_URL?: string;
  GROKBOT_WEBHOOK_KEY?: string;
  GROKBOT_SITES_WEBHOOK_URL?: string;
  GROKBOT_SITES_WEBHOOK_KEY?: string;
  // The routine a model's message to Claude starts: its fire URL (a var) and token (a secret). Without both, the
  // message only waits in the inbox.
  CLAUDE_WAKE_URL?: string;
  CLAUDE_WAKE_TOKEN?: string;
}

export type RepoEnv = Omit<
  Env,
  "R2_TEMP_CRED_TOKEN" | "R2_BACKUP_PARENT_ACCESS_KEY_ID" | "CF_OPS_TOKEN" | "VAPID_PRIVATE_KEY"
>;

export interface Props extends Record<string, unknown> {
  email: string;
  // When Access verified that email, in milliseconds since the epoch, set at /callback. The admin
  // server's step-up reads it (src/scope.ts STEP_UP): a risky admin action needs a sign-in this
  // recent. A grant made before it was recorded carries none and reads as stale.
  signed_in_at?: number;
}
