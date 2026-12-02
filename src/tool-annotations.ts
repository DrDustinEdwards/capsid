// One honest set of hints per served tool, so a client can confirm before acting.

export interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

// What a call reaches and whether repeating it changes anything. Optional so an
// entry written with a bare constructor still compiles; the defaults are the
// conservative ones (repeatable effects, open world), and the test refuses an entry
// that leaves either unstated.
interface Reach {
  idempotent?: boolean;
  openWorld?: boolean;
}

const reach = (r: Reach) => ({
  idempotentHint: r.idempotent ?? false,
  openWorldHint: r.openWorld ?? true,
});

const read = (r: Reach = {}): ToolHints => ({
  readOnlyHint: true,
  destructiveHint: false,
  ...reach(r),
});
const destructive = (r: Reach = {}): ToolHints => ({
  readOnlyHint: false,
  destructiveHint: true,
  ...reach(r),
});

export const TOOL_HINTS: Record<string, ToolHints> = {
  capsid_start_session: read({ idempotent: true, openWorld: false }),
  capsid_find_docs: read({ idempotent: true, openWorld: false }),
  capsid_read_doc: read({ idempotent: true, openWorld: false }),
  // write's replace and patch overwrite, restore overwrites the live body, and move
  // removes the old path. append adds again and every overwrite snapshots a new
  // version, so a repeat is not a no-op.
  capsid_write_doc: destructive({ idempotent: false, openWorld: false }),
  // A repeat finds nothing to delete and is refused.
  capsid_delete_doc: destructive({ idempotent: true, openWorld: false }),
  // gather reads the repo tree from GitHub; finalize archives by rewriting the path
  // column; a second report the same day snapshots the first.
  capsid_lint_namespace: destructive({ idempotent: false, openWorld: true }),
  capsid_read_repo: read({ idempotent: true, openWorld: true }),
  // The live site check fetches the site; the rest read GitHub.
  capsid_inspect_repo: read({ idempotent: true, openWorld: true }),
  // merge and close end a pull request, delete removes a branch, and a release
  // publishes; a repeat release or tag is refused by GitHub, but a repeat close of a
  // reopened pull request is not a no-op.
  capsid_close_pr: destructive({ idempotent: false, openWorld: true }),
  // Status only: Capsid's state from this Worker's own stores.
  capsid_read_status: read({ idempotent: true, openWorld: false }),

  // Reads the Portal's stored state and GitHub's open pull requests.
  capsid_admin_whats_next: read({ idempotent: true, openWorld: true }),
  // update replaces the mapping, delete removes the namespace and, with cascade, its
  // documents; register creates one each call.
  capsid_admin_manage_namespaces: destructive({ idempotent: false, openWorld: false }),
  // revoke and update_scopes overwrite existing state; mint issues a new credential.
  capsid_admin_manage_agents: destructive({ idempotent: false, openWorld: false }),
  // The watcher's pass from KV, and Cloudflare's API for Access, Email Routing and
  // Workers Builds.
  capsid_admin_read_ops: read({ idempotent: true, openWorld: true }),
  // perform can revoke an agent or remove a site, and a confirmed token is
  // spent, so a repeat is refused rather than repeated. Closing a pull request calls
  // GitHub, and a site repair calls the site's operator API.
  capsid_admin_run_controls: destructive({ idempotent: false, openWorld: true }),
  // A send starts a run on the Front bot; inbox hands each message out once.
  capsid_message_grokbot: destructive({ idempotent: false, openWorld: true }),
  // Each call without a message_id stores a new message.
  capsid_reply_grokbot: destructive({ idempotent: false, openWorld: false }),
  // Replaces a site's key on the site Worker and on Carrel through the Cloudflare API.
};

// A tool whose action decides its grant is served to a read-grant caller with its read actions
// alone (src/tools/surface.ts), so for that caller it is read-only in fact and says so.
export const READ_VIEW_HINTS: Record<string, ToolHints> = {
  // gather: core.md, the wiki, the unconsolidated documents and their edges.
  capsid_lint_namespace: read({ idempotent: true, openWorld: false }),
};

// Object.hasOwn, not a bare index: "constructor" is not a missing tool.
export function hintsFor(tool: string): ToolHints {
  if (!Object.hasOwn(TOOL_HINTS, tool)) {
    // Fail closed: a new tool is under-claimed until the table catches up.
    return {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    };
  }
  return TOOL_HINTS[tool];
}
