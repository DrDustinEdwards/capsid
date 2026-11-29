import { action } from "./tool";
import { nsName } from "../limits";
import { capsidStatus } from "../status";
import { ok, type ToolCtx } from "./docs";

export function readStatus(ctx: ToolCtx) {
  return action(
    { namespace: nsName.optional().describe("One namespace. Omit for every app namespace.") },
    async ({ namespace }) =>
      ok(
        await capsidStatus(ctx.env, namespace, {
          namespaces: ctx.agent.scopes.namespaces,
          admin: ctx.agent.admin,
        }),
      ),
    true,
  );
}
