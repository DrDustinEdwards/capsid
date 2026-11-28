import { action } from "./tool";
import { CF_CONFIG_ACTIONS, readCloudflareConfig } from "../ops-cloudflare-config";
import { fail, ok, type ToolCtx } from "./docs";
import { bounded } from "../limits";

const ZONE_NAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

// ops-cloudflare-config.ts copies named fields, so no client secret, SCIM credential or aud tag
// reaches the caller.
export function cloudflareConfig(ctx: ToolCtx, kind: (typeof CF_CONFIG_ACTIONS)[number]) {
  return action(
    {
      zone: bounded(253)
        .regex(ZONE_NAME)
        .optional()
        .describe("For email_rules: one zone, such as example.com. Omitted reads every zone."),
    },
    async ({ zone }) => {
      if (zone !== undefined && kind !== "email_rules")
        return fail(`zone applies to email_rules only, and this call is ${kind}.`);
      // Looked up per call, not captured, so the Worker's fetch is the one in scope.
      return ok(
        await readCloudflareConfig(ctx.env, kind, zone?.toLowerCase(), (url, init) =>
          fetch(url, init),
        ),
      );
    },
  );
}
