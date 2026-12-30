import { action } from "./tool";
import { z } from "zod";
import { POLICY_OVERRIDE_FLAGS } from "../scope";
import type { Served } from "./tool";

import {
  auditStatement,
  documentUpsert,
  guardedCommit,
  snapshotLive,
  snapshotTaken,
  clientOf,
} from "../store-guards";
import { normalizeDashes } from "../normalize";
import { parseLinks, type LinkEdge } from "../links";
import { validateDocStatus, validateDocType } from "../doc-meta";
import {
  bounded,
  MAX_BODY,
  MAX_DOC_STATUS,
  MAX_DOC_TYPE,
  MAX_LINKS_JSON,
  MAX_SHA,
  MAX_TAGS,
  MAX_TITLE,
  nsName,
  docPath,
} from "../limits";
import { assembleBody } from "../write-modes";
import { isPolicyPath, policyWriteRefusal } from "../policy-docs";
import { concurrentEditWarning } from "../server";
import { canonGuarded, canonRefusal } from "../canon";
import { ruleDocWriteRefusal } from "../rule-docs";
import { ok, fail, type ToolCtx, requireConfirmation } from "./docs";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";

export async function requireRegisteredNamespace(
  db: D1Database,
  namespace: string,
): Promise<string | null> {
  const row = await db
    .prepare("SELECT namespace FROM namespaces WHERE namespace = ?1")
    .bind(namespace)
    .first();
  if (row) return null;
  return (
    `unknown namespace '${namespace}'. Nothing was written. Documents can only live in a registered namespace, ` +
    `because an unregistered one is invisible to the namespaces list, the lint loop and every repo tool. ` +
    `Check the spelling against capsid_find_docs action namespaces, or have the admin create it with capsid_admin_manage_namespaces action register.`
  );
}

// allow_policy_paths is itself scoped (POLICY_OVERRIDE_FLAGS in src/scope.ts).
export function policyPathsRefusal(
  ctx: ToolCtx,
  at: Served,
  namespace: string,
  allowPolicyPaths: boolean | undefined,
  paths: string[],
): string | null {
  const allow = allowPolicyPaths === true;
  if (allow) {
    const overrideRefusal = ctx.scope({
      ...at,
      namespace,
      flags: POLICY_OVERRIDE_FLAGS,
    });
    if (overrideRefusal) return overrideRefusal;
  }
  for (const path of paths) {
    const refusal = policyWriteRefusal(namespace, path, allow);
    if (refusal) return refusal;
  }
  return null;
}

// A supersedes or replaces edge makes the daily pass mark its target superseded (src/supersede.ts),
// so it asks what a write to the target asks.
function supersedingEdgeRefusal(
  ctx: ToolCtx,
  at: Served,
  namespace: string,
  edges: LinkEdge[],
): string | null {
  for (const edge of edges) {
    if (edge.type !== "supersedes" && edge.type !== "replaces") continue;
    const target = `${edge.to_ns}/${edge.to_path}`;
    if (edge.to_ns !== namespace) {
      const refusal = ctx.scope({
        ...at,
        grant: "write",
        namespace: edge.to_ns,
      });
      if (refusal)
        return `a ${edge.type} edge to ${target} marks it superseded, so it needs the write grant on ${edge.to_ns}: ${refusal} Nothing was written.`;
    }
    if (isPolicyPath(edge.to_ns, edge.to_path)) {
      return `a ${edge.type} edge to ${target} would retire an autonomy policy document, which only a ruling does. Nothing was written. Use references.`;
    }
    if (canonGuarded(ctx.agent, edge.to_ns, edge.to_path)) {
      return `a ${edge.type} edge to ${target} would mark a canon document superseded, which is the seat's change to make. Nothing was written. Use references, or ask the seat.`;
    }
  }
  return null;
}

export function writeDoc(ctx: ToolCtx) {
  const { db, actor, client } = ctx;

  return action(
    {
      namespace: nsName,
      path: docPath,
      // Optional in the schema because append and patch need no title; required for 'replace' and
      // validated below.
      title: bounded(MAX_TITLE).optional(),
      body: bounded(MAX_BODY).optional(),
      mode: z.enum(["replace", "append", "patch", "meta"]).optional(),
      find: bounded(MAX_BODY).optional(),
      replace_with: bounded(MAX_BODY).optional(),
      type: bounded(MAX_DOC_TYPE).optional(),
      tags: bounded(MAX_TAGS).optional(),
      status: bounded(MAX_DOC_STATUS).optional(),
      confirm: z.boolean().optional(),
      links: bounded(MAX_LINKS_JSON).optional(),
      if_match: bounded(MAX_SHA).optional(),
      allow_policy_paths: z.boolean().optional(),
    },
    async (
      {
        namespace,
        path,
        title: titleIn,
        body: bodyIn,
        mode,
        find,
        replace_with: replaceWithIn,
        type,
        tags,
        status,
        confirm,
        links,
        if_match,
        allow_policy_paths,
      },
      at,
    ) => {
      const writeMode = mode ?? "replace";
      // An append that loses a race to another write is run once more against the body that
      // landed, so two appends at once both stay. The attempt starts from the caller's own
      // arguments each time: the text below is rewritten as it goes.
      const attempt = async (
        retried: boolean,
      ): Promise<ReturnType<typeof ok> | ReturnType<typeof fail>> => {
        let title = titleIn;
        let body = bodyIn;
        let replace_with = replaceWithIn;
        const typeError = type === undefined ? null : validateDocType(type);
        if (typeError) return fail(typeError);
        const statusError = status === undefined ? null : validateDocStatus(status);
        if (statusError) return fail(statusError);
        const parsedLinks = links === undefined ? null : parseLinks(links, namespace);
        if (parsedLinks && "error" in parsedLinks) return fail(parsedLinks.error);
        const edgeRefusal = parsedLinks
          ? supersedingEdgeRefusal(ctx, at, namespace, parsedLinks.edges)
          : null;
        if (edgeRefusal) return fail(edgeRefusal);
        const nsError = await requireRegisteredNamespace(db, namespace);
        if (nsError) return fail(nsError);

        const prior = await db
          .prepare(
            "SELECT id, title, body, type, status, tags, updated_at FROM documents WHERE namespace = ?1 AND path = ?2",
          )
          .bind(namespace, path)
          .first<{
            id: number;
            title: string | null;
            body: string | null;
            type: string | null;
            status: string | null;
            tags: string | null;
            updated_at: string;
          }>();

        // Optimistic concurrency: on an if_match mismatch nothing is written and the error carries
        // the current sha.
        const commit = guardedCommit({
          db,
          namespace,
          path,
          prior,
          if_match,
          refusals: {
            ifMatchOnMissing: `if_match was given but ${namespace}/${path} does not exist. Nothing was written. Omit if_match to create it.`,
            ifMatchMismatch: (currentSha, passed) =>
              `if_match mismatch on ${namespace}/${path}: the stored body is not the one you read. Nothing was written. ` +
              `Current sha256 is ${currentSha}; you passed ${passed}. ` +
              `Re-read the document, reapply your change to the current body, and retry.`,
            createCollision:
              `create collision on ${namespace}/${path}: the document did not exist when this write started and it does now, so another writer created it first. ` +
              `Nothing was written and the other writer's body is intact. ` +
              `Re-read the document and retry as an update if you still mean to change it.`,
            deletedInFlight: `conflict on ${namespace}/${path}: the document was deleted while this write was in flight. Nothing was written.`,
            // `elicited` is this write's own, set below before the commit runs.
            bodyChanged: (currentSha) =>
              writeMode === "append"
                ? `append conflict on ${namespace}/${path}: another write landed while this one ran. Nothing was written. An append does not depend on the body, so re-run the same call.`
                : `${if_match !== undefined ? "if_match mismatch" : elicited ? "stale confirmation" : "conflict"} on ${namespace}/${path}: the stored body changed after this write read it${elicited && if_match === undefined ? " and while the overwrite confirmation was pending" : ""}. Nothing was written. ` +
                  `Current sha256 is ${currentSha}. ` +
                  `Re-read the document, reapply your change to the current body, and retry.`,
            batchFailed: (reason) => `write failed, nothing was written: ${reason}`,
          },
        });
        const staleIfMatch = await commit.precheckIfMatch();
        if (staleIfMatch) return fail(staleIfMatch);

        // Normalize only the caller's text before assembly: normalizing the assembled body would
        // rewrite stored text the caller did not touch (conventions.md); find is not normalized
        // because it must match stored bytes.
        if (title !== undefined) title = normalizeDashes(title, "title");
        if (body !== undefined) body = normalizeDashes(body, "prose");
        if (replace_with !== undefined) replace_with = normalizeDashes(replace_with, "prose");

        const assembled = assembleBody({
          mode: writeMode,
          exists: Boolean(prior),
          priorBody: prior?.body ?? null,
          title,
          body,
          find,
          replace_with,
        });
        if ("error" in assembled) return fail(`${assembled.error} (${namespace}/${path})`);
        body = assembled.body;
        if (body.length > MAX_BODY)
          return fail(
            `the body would be ${body.length} characters, over the ${MAX_BODY} limit. Nothing was written. (${namespace}/${path})`,
          );
        if (
          writeMode === "meta" &&
          title === undefined &&
          type === undefined &&
          tags === undefined &&
          status === undefined
        ) {
          return fail(
            `mode 'meta' needs at least one of title, type, tags or status to change (${namespace}/${path}).`,
          );
        }

        const policyRefusal = policyPathsRefusal(ctx, at, namespace, allow_policy_paths, [path]);
        if (policyRefusal) return fail(policyRefusal);

        // A rule document (src/rule-docs.ts) may not be made worse: over its cap and larger than
        // before, or naming a tool the Worker does not serve.
        const ruleRefusal = ruleDocWriteRefusal(
          namespace,
          path,
          prior?.body ?? null,
          body as string,
        );
        if (ruleRefusal) return fail(ruleRefusal);

        if (canonGuarded(ctx.agent, namespace, path))
          return fail(canonRefusal("write", namespace, path));

        // append and meta are exempt from confirmation (it stops accidental clobbers; an append
        // destroys nothing). `elicited` arms the commit-time body guard.
        let elicited = false;
        if (prior && confirm !== true && writeMode !== "append" && writeMode !== "meta") {
          const refusal = await requireConfirmation(ctx.server, confirm, {
            prompt: `Overwrite ${namespace}/${path}? The current version will be snapshotted to document_versions first.`,
            declined: `overwrite of ${namespace}/${path} declined`,
            unsupported: `confirmation required: ${namespace}/${path} already exists. Re-run capsid_write_doc with confirm: true to overwrite it. The current version will be snapshotted to document_versions first.`,
          });
          if (!refusal.ok) return fail(refusal.message);
          elicited = refusal.elicited;
        }
        const statements: D1PreparedStatement[] = [];
        if (prior) {
          // Snapshot from the live row inside the batch: binding the pre-read body would let a body
          // written in the gap be overwritten while the snapshot recorded its predecessor.
          statements.push(snapshotLive(db, namespace, path));
        }
        statements.push(
          documentUpsert(
            db,
            namespace,
            path,
            title ?? null,
            body,
            type ?? null,
            tags ?? null,
            status ?? null,
          ),
        );
        // document_versions snapshots title and body only; widening it would need a migration and a
        // rewrite of every restore path.
        const metaChanged =
          title !== undefined || type !== undefined || tags !== undefined || status !== undefined;
        const written = {
          title,
          type,
          tags,
          status,
          mode: writeMode,
          updated: Boolean(prior),
          ...(allow_policy_paths === true ? { allow_policy_paths: true } : {}),
        };
        // The metadata being replaced is read from the live row inside the batch, before the write,
        // for the reason the snapshot is: the pre-read may be 90 seconds old.
        if (prior && metaChanged) {
          statements.splice(
            -1,
            0,
            db
              .prepare(
                `INSERT INTO audit_log (actor, action, namespace, path, params, client)
               SELECT ?1, 'write', ?2, ?3, json_set(?4, '$.prior_meta',
                 json_object('title', d.title, 'type', d.type, 'status', d.status, 'tags', d.tags)), ?5
               FROM (SELECT 1) LEFT JOIN documents d ON d.namespace = ?2 AND d.path = ?3`,
              )
              .bind(actor, namespace, path, JSON.stringify(written), clientOf(actor, client)),
          );
        } else {
          statements.push(auditStatement(db, actor, "write", namespace, path, written, client));
        }
        // Omitted links leave edges untouched, so a body edit never drops them; replaced edges are
        // recorded before the DELETE so the audit row keeps them.
        if (parsedLinks && "edges" in parsedLinks) {
          statements.push(
            db
              .prepare(
                `INSERT INTO audit_log (actor, action, namespace, path, params, client)
               SELECT ?1, 'links', ?2, ?3, json_object('edges', ?4, 'edges_replaced', json_group_array(
                 json_object('type', type, 'to_ns', to_ns, 'to_path', to_path))), ?5
               FROM document_links WHERE from_ns = ?2 AND from_path = ?3`,
              )
              .bind(actor, namespace, path, parsedLinks.edges.length, client ?? null),
            db
              .prepare("DELETE FROM document_links WHERE from_ns = ?1 AND from_path = ?2")
              .bind(namespace, path),
          );
          for (const edge of parsedLinks.edges) {
            statements.push(
              db
                .prepare(
                  "INSERT OR IGNORE INTO document_links (from_ns, from_path, type, to_ns, to_path) VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .bind(namespace, path, edge.type, edge.to_ns, edge.to_path),
            );
          }
        }
        // Read here, not from the pre-read: a 90 second elicitation in between is when a racing write
        // is most likely to have landed.
        const atCommit = prior
          ? await db
              .prepare("SELECT updated_at FROM documents WHERE namespace = ?1 AND path = ?2")
              .bind(namespace, path)
              .first<{ updated_at: string }>()
          : null;
        // An append, a patch and a meta write rebuild the whole body from the one they read, so they are
        // guarded too: a write landing in between must not be dropped. A confirmed replace means to overwrite.
        const committed = await commit.run(elicited || writeMode !== "replace", statements);
        if ("refusal" in committed) {
          if (writeMode === "append" && committed.raced && !retried) return attempt(true);
          return fail(committed.refusal);
        }
        // From the snapshot statement's own result: with no guard armed, a row deleted after the
        // pre-read is snapshotted by nothing.
        const snapshotted = Boolean(prior) && snapshotTaken(committed.results[0]);
        // Warn, do not reject, on a dangling edge: rejecting would block asserting an edge before its
        // target is written.
        // Only targets the caller may read are checked, so the warning reveals nothing about others.
        let danglingTargets: string[] = [];
        const checked =
          parsedLinks && "edges" in parsedLinks
            ? parsedLinks.edges.filter(
                (edge) =>
                  ctx.scope({ tool: "capsid_read_doc", action: "read", namespace: edge.to_ns }) ===
                  null,
              )
            : [];
        if (checked.length > 0) {
          // Runs after the commit, so a failure here must not be reported as a failed write.
          try {
            const checks = await db.batch(
              checked.map((edge) =>
                db
                  .prepare("SELECT 1 AS ok FROM documents WHERE namespace = ?1 AND path = ?2")
                  .bind(edge.to_ns, edge.to_path),
              ),
            );
            danglingTargets = checked
              .filter((_, i) => (checks[i].results?.length ?? 0) === 0)
              .map((edge) => `${edge.to_ns}/${edge.to_path}`);
          } catch {}
        }
        // The read-back hash and length let a caller verify the write without a second read, itself a
        // chance of transcription error.
        const bodySha = await sha256Hex(body);
        const bodyBytes = new TextEncoder().encode(body).length;

        return ok({
          namespace,
          path,
          action: prior ? "updated" : "created",
          mode: writeMode,
          sha256: bodySha,
          bytes: bodyBytes,
          ...(writeMode !== "replace" && prior
            ? { bytes_before: new TextEncoder().encode(prior.body ?? "").length }
            : {}),
          snapshotted,
          // An append is guarded at commit, so a racing write already refused it.
          ...(prior && if_match === undefined && writeMode !== "append"
            ? (() => {
                const warning = concurrentEditWarning(
                  atCommit?.updated_at ?? prior.updated_at,
                  Date.now(),
                );
                return warning ? { concurrency_warning: warning } : {};
              })()
            : {}),
          ...(parsedLinks && "edges" in parsedLinks ? { links: parsedLinks.edges.length } : {}),
          ...(danglingTargets.length
            ? {
                warning: `${danglingTargets.length} link target(s) do not exist as Capsid documents: ${danglingTargets.join(", ")}. The edge was still written. This is fine if the target is a repo file or is about to be created; otherwise it is a dangling edge and the lint loop will report it.`,
              }
            : {}),
        });
      };
      return attempt(false);
    },
  );
}
