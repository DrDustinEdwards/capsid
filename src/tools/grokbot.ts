import { limit } from "@dustinedwards/site-runtime/rate-limit";
import { rateLimiter } from "../http";
import { bounded } from "../limits";
import { auditStatement } from "../store-guards";
import { fail, ok, type ToolCtx } from "./docs";
import { action, type Action } from "./tool";

// Claude to Dustin's Grok Bot, one way (Dustin, 2026-12-01): a POST to the bot's webhook routine
// starts a run whose answer stays in the bot's own chat. Nothing comes back to Claude. Unset
// secrets are the off switch, and so is pausing the routine.
const TIMEOUT_MS = 10_000;
const HOURLY = [{ limit: 30, windowSeconds: 3600 }];
const PER_THREAD_DAY = [{ limit: 10, windowSeconds: 86_400 }];
const PREVIEW_CHARS = 200;

async function spend(ctx: ToolCtx, key: string, rules: typeof HOURLY): Promise<string | null> {
  const verdict = await limit(rateLimiter(ctx.env), key, rules, {
    onUnavailable: "refuse",
  });
  if (verdict.status === "ok") return null;
  return verdict.status === "limited"
    ? `limited: ${verdict.limit} per ${rules[0].windowSeconds / 3600} h; retry in ${verdict.retryAfterSeconds} s`
    : `the rate limit could not be read, so nothing was sent: ${verdict.detail}`;
}

export function messageGrokbot(ctx: ToolCtx): Action {
  return action(
    {
      message: bounded(8000).min(1),
      thread: bounded(80).min(1).describe("The calling thread's title."),
      thread_id: bounded(64)
        .regex(/^[A-Za-z0-9_-]{1,64}$/)
        .optional()
        .describe("Continue a conversation; omit to start one."),
    },
    async ({ message, thread, thread_id }) => {
      const url = ctx.env.GROKBOT_WEBHOOK_URL;
      const key = ctx.env.GROKBOT_WEBHOOK_KEY;
      if (!url || !key)
        return fail(
          "Off: GROKBOT_WEBHOOK_URL or GROKBOT_WEBHOOK_KEY is not set on capsid-mcp, so nothing was sent.",
        );
      const conversation = thread_id ?? crypto.randomUUID();
      const refusal =
        (await spend(ctx, "grokbot:hour", HOURLY)) ??
        (await spend(ctx, `grokbot:thread:${conversation}`, PER_THREAD_DAY));
      if (refusal) return fail(`Not sent. ${refusal}`);

      const message_id = crypto.randomUUID();
      let status: number | null = null;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            source: "capsid",
            from: `Claude: ${thread}`,
            thread_id: conversation,
            message_id,
            sent_at: new Date().toISOString(),
            message,
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        status = res.status;
      } catch {
        // No retry: a second POST would start a second run. The error text is not echoed, so the
        // URL can never reach the caller.
      }
      await auditStatement(
        ctx.db,
        ctx.actor,
        "grokbot-message",
        null,
        null,
        {
          thread,
          thread_id: conversation,
          message_id,
          status,
          preview: message.slice(0, PREVIEW_CHARS),
        },
        ctx.client,
      ).run();
      if (status === 200)
        return ok({
          started: true,
          status,
          thread_id: conversation,
          message_id,
          note: "A run started on the bot; its answer is in the bot's own chat.",
        });
      return fail(
        status === null
          ? `Not delivered: no answer within ${TIMEOUT_MS / 1000} s. message_id ${message_id}.`
          : `Not started: the webhook answered ${status} (paused routine or a stale key). message_id ${message_id}.`,
      );
    },
  );
}
