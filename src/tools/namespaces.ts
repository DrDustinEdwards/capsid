import { action } from "./tool";
import { registerNamespace, registerRepos, updateNamespace, updateRepos } from "../namespace-admin";
import { driverMintInstruction } from "../agents-schema";
import { bounded, MAX_REPO_SELECTOR, MAX_REPOS_JSON, nsName } from "../limits";
import { ok, fail, type ToolCtx } from "./docs";

export function namespaceActions(ctx: ToolCtx) {
  const { db, actor } = ctx;

  return {
    namespaces: action({}, async () => {
      // unconsolidated: episodic and source docs the lint loop has not archived, so every session
      // sees which namespaces need a run.
      const { results } = await db
        .prepare(
          `SELECT n.namespace, n.repos, n.created_at,
                  (SELECT COUNT(*) FROM documents d
                   WHERE d.namespace = n.namespace AND d.type IN ('episodic', 'source')
                     AND d.path NOT LIKE 'archive/%') AS unconsolidated
           FROM namespaces n ORDER BY n.namespace`,
        )
        .all();
      // Filtered here: the action takes no namespace for the registrar to check.
      const scoped = ctx.agent.scopes.namespaces;
      const visible =
        scoped === "*"
          ? results
          : results.filter((row) =>
              scoped.includes(String((row as { namespace: string }).namespace)),
            );
      return ok(visible);
    }),

    // Create-only: it will not overwrite a mapping.
    register_namespace: action(
      {
        namespace: nsName,
        repo: bounded(MAX_REPO_SELECTOR).optional(),
        label: bounded(MAX_REPO_SELECTOR).optional(),
        repos: bounded(MAX_REPOS_JSON).optional(),
      },
      async ({ namespace, repo, label, repos }) => {
        const ns = namespace.trim();
        if (!ns) return fail("namespace is required");
        const mapped = registerRepos({ repo, label, repos });
        if (!mapped.ok) return fail(mapped.refusal);
        const list = mapped.list;
        const registered = await registerNamespace(db, actor, ns, list);
        if (!registered.ok) return fail(registered.refusal);
        return ok({
          namespace: ns,
          repos: list,
          action: "registered",
          driver_agent: null,
          next: driverMintInstruction(ns),
        });
      },
    ),

    // Does not rename the namespace: a rename touches document keys, versions and audit history.
    update_namespace: action(
      { namespace: nsName, repos: bounded(MAX_REPOS_JSON) },
      async ({ namespace, repos }) => {
        const ns = namespace.trim();
        if (!ns) return fail("namespace is required");
        const mapped = updateRepos(repos);
        if (!mapped.ok) return fail(mapped.refusal);
        const updated = await updateNamespace(db, actor, ns, mapped.list);
        if (!updated.ok) return fail(updated.refusal);
        return ok({
          namespace: ns,
          repos: mapped.list,
          action: "updated",
          previous: updated.previous,
        });
      },
    ),
  };
}
