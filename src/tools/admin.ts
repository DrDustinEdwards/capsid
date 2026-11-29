import { action } from "./tool";
import { z } from "zod";
import { bounded, nsName } from "../limits";
import { buildLogs, BUILDS_MAX, listBuilds } from "../workers-builds";
import { readSiteBackups } from "../site-backup";
import { whatsNext } from "../whats-next";
import { ok, type ToolCtx } from "./docs";

export function adminActions(ctx: ToolCtx) {
  const { env } = ctx;

  return {
    whats_next: action({}, async () => ok(await whatsNext(env))),

    workers_builds: action(
      {
        script: bounded(63).optional(),
        namespace: nsName
          .optional()
          .describe("The namespace whose site row names the Worker. Ignored when script is given."),
        limit: z.number().int().positive().max(BUILDS_MAX).optional(),
      },
      async ({ script, namespace, limit }) =>
        ok(await listBuilds(env, { script, namespace, limit })),
    ),

    site_backups: action({}, async () => ok(await readSiteBackups(env))),

    workers_build_logs: action({ build_uuid: bounded(36) }, async ({ build_uuid }) =>
      ok(await buildLogs(env, { build_uuid })),
    ),
  };
}
