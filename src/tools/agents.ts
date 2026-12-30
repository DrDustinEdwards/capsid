import { action } from "./tool";
import { z } from "zod";
import { AGENT_KINDS, SCOPE_FLAGS, AGENT_GRANTS } from "../agents-schema";
import { listAgents, mintAgent, revokeAgent, updateAgentScopes } from "../agents-admin";
import { listArchivedAgents } from "../agents-archive";
import { bounded, MAX_AGENT_KIND, nsName } from "../limits";
import { fail, ok, type ToolCtx } from "./docs";

const AGENT_ACTIONS = ["mint", "list", "revoke", "update_scopes"] as const;

export function manageAgents(ctx: ToolCtx) {
  const { db, actor } = ctx;

  return action(
    {
      action: z.enum(AGENT_ACTIONS),
      name: bounded(64)
        .optional()
        .describe("For mint, revoke and update_scopes: the agent's name."),
      archived: z
        .boolean()
        .optional()
        .describe("For list: true returns the archived agents instead of the live table."),
      kind: bounded(MAX_AGENT_KIND)
        .optional()
        .describe(`For mint: ${AGENT_KINDS.join(" | ")}. Grants nothing by itself.`),
      namespaces: z
        .array(z.union([nsName, z.literal("*")]))
        .optional()
        .describe(
          'For mint (required) and update_scopes: the namespaces this agent may reach, or the single entry "*" for every one.',
        ),
      repos: z
        .array(bounded(128))
        .optional()
        .describe(
          'The repos this agent may reach, as "owner/name" entries, or the single entry "*". Omitted, the mint derives it from the namespaces\' repo mapping, and refuses when a namespace maps no repo. A namespace scope of "*" derives "*".',
        ),
      tools: z
        .array(bounded(64))
        .optional()
        .describe(
          'Tool names this agent may call, or the single entry "*". Defaults to every tool its grant allows. An entry "tool.action" (for example "capsid_write_doc.write") narrows that tool to the actions named, and counts only when the tool\'s bare name is listed too.',
        ),
      grants: z.array(z.enum(AGENT_GRANTS)).optional().describe("A new agent gets read."),
      flags: z
        .strictObject(Object.fromEntries(SCOPE_FLAGS.map((flag) => [flag, z.boolean().optional()])))
        .optional()
        .describe("An absent flag is left unchanged; each is false at mint."),
    },
    async (args) => {
      const scopeArgs = {
        namespaces: args.namespaces,
        repos: args.repos,
        tools: args.tools,
        grants: args.grants,
        flags: args.flags,
      };
      switch (args.action) {
        case "mint": {
          if (!args.name || !args.kind) return fail("mint needs a name and a kind.");
          return ok(await mintAgent(db, actor, { ...scopeArgs, name: args.name, kind: args.kind }));
        }
        case "list":
          if (args.archived === true)
            return ok({ ok: true, action: "list", archived: await listArchivedAgents(db) });
          return ok(await listAgents(db));
        case "revoke": {
          if (!args.name) return fail("revoke needs the agent's name.");
          return ok(await revokeAgent(db, actor, args.name));
        }
        case "update_scopes": {
          if (!args.name) return fail("update_scopes needs the agent's name.");
          return ok(await updateAgentScopes(db, actor, args.name, scopeArgs));
        }
      }
      return fail(`unknown agents action '${String(args.action as unknown as string)}'.`);
    },
  );
}
