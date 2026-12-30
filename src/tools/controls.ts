import { action } from "./tool";
import { z } from "zod";
import { CONTROLS, performControl, previewControl } from "../controls";
import { bounded, MAX_TITLE } from "../limits";
import { PORTAL_ACTIONS } from "../ops-types/portal";
import { fail, ok, type ToolCtx } from "./docs";

const MAX_PARAM = 1024;
const MAX_TOKEN = 4096;
const ACCESS_PREFIX = "access:";

export function runControls(ctx: ToolCtx) {
  const { env } = ctx;

  // Perform takes only the preview's signed token and spends it, so no confirmation is used twice.
  return action(
    {
      action: z.enum(["list", "preview", "perform"]),
      control: z.enum(PORTAL_ACTIONS).optional().describe("For preview."),
      // Closed: every param some control takes, each a string; previewControl checks which this
      // control takes.
      params: z
        .strictObject(
          Object.fromEntries(
            [...new Set(CONTROLS.flatMap((c) => c.fields))]
              .sort()
              .map((field) => [field, bounded(MAX_PARAM).optional()]),
          ),
        )
        .optional()
        .describe(
          `For preview: the control's params, each a string (list says which). A reason is at most ${MAX_TITLE} characters.`,
        ),
      token: bounded(MAX_TOKEN)
        .optional()
        .describe("For perform: the preview's token. Nothing else is read."),
    },
    async (args) => {
      const now = new Date();
      // The token binds an email, held only by the administrator signed in through Access
      // (access:<email>); a minted agent cannot hold a control whatever its grant.
      if (!ctx.actor.startsWith(ACCESS_PREFIX) || ctx.actor.length === ACCESS_PREFIX.length) {
        return fail(
          `controls needs the administrator signed in through Access; ${ctx.actor} is not.`,
        );
      }
      const email = ctx.actor.slice(ACCESS_PREFIX.length);
      if (args.action === "list") {
        return ok({
          controls: CONTROLS.map((c) => ({
            control: c.name,
            params: c.fields,
          })),
          next: 'Call action "preview" with a control and its params, read the plan, then call action "perform" with the token.',
        });
      }
      if (args.action === "preview") {
        if (!args.control)
          return fail('preview needs a control. Call action "list" for the names.');
        const previewed = await previewControl(
          env,
          email,
          args.control,
          args.params ?? {},
          now,
          "chat",
        );
        return previewed.ok ? ok(previewed.preview) : fail(previewed.refusal);
      }
      if (!args.token) return fail("perform needs the token a preview returned.");
      const did = await performControl(env, email, args.token, null, now, "chat");
      return did.ok
        ? // ok:false is how the guard reads a control that ran and failed: no step-up refresh.
          ok({
            ok: !did.result.failed,
            action: did.action,
            summary: did.result.summary,
            warning: did.result.warning,
          })
        : fail(did.refusal);
    },
  );
}
