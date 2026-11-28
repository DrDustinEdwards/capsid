import { action } from "./tool";
import { z } from "zod";
import { OPS_SNAPSHOT_KEY, readSnapshot, RING_SLOTS, ringReading } from "../ops-snapshot";
import { bounded, nsName } from "../limits";
import { fail, ok, type ToolCtx } from "./docs";

const MAX_AT = 40;

export function opsSnapshot(ctx: ToolCtx) {
  const { env } = ctx;

  return action(
    {
      site: nsName
        .optional()
        .describe("A site's namespace, as the snapshot's sites list names it."),
      slot: z
        .number()
        .int()
        .min(0)
        .max(RING_SLOTS - 1)
        .optional()
        .describe(
          `With site: a ring slot counted back from the newest (0), up to ${RING_SLOTS - 1}.`,
        ),
      at: bounded(MAX_AT)
        .optional()
        .describe("With site: the ISO time whose half-hour slot to read."),
    },
    async ({ site, slot, at }) => {
      if ((slot !== undefined || at !== undefined) && site === undefined) {
        return fail("ops_snapshot: slot and at read one site's ring, so they need site.");
      }
      if (slot !== undefined && at !== undefined) {
        return fail("ops_snapshot: pass slot or at, not both.");
      }
      const snapshot = await readSnapshot(env);
      if (!snapshot) {
        // readSnapshot treats a value that does not parse, or a version other than 1,
        // as absent, and logs which. Both mean there is nothing current to read.
        return fail(
          `ops_snapshot: there is no readable snapshot at ${OPS_SNAPSHOT_KEY}. The watcher has not written one yet, or the stored value did not parse as version 1. The watcher's next pass writes it; the Portal's Refresh runs one now.`,
        );
      }
      if (site === undefined) return ok(snapshot);

      const entry = snapshot.sites.find((s) => s.namespace === site);
      if (!entry) {
        const held = snapshot.sites.map((s) => s.namespace);
        return fail(
          `ops_snapshot: the snapshot of ${snapshot.pass_at} holds no site '${site}'. It holds: ${held.join(", ") || "no sites"}.`,
        );
      }
      if (slot === undefined && at === undefined)
        return ok({ pass_at: snapshot.pass_at, site: entry });

      const reading = ringReading(
        entry,
        slot !== undefined ? { slot } : { at: new Date(at as string) },
      );
      if (typeof reading === "string") return fail(`ops_snapshot: ${reading}`);
      return ok({ pass_at: snapshot.pass_at, ...reading });
    },
  );
}
