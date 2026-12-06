import type { OpsMaintenanceItem } from "./ops-types/views";
import type { ResourcesDoc } from "./ops-types/feed";
import { PERMISSION, type ResourceFacts } from "./system-resources-read";

export type { ResourcesDoc };
import { PREVIEW_SUFFIX, type SystemModel } from "./system-model";

// THE SECRETS AND DATA MODEL: each Worker's secret names, D1 databases and their tables, KV
// namespaces, R2 buckets, Durable Objects and queues, and which systems use each, read from
// Cloudflare by the nightly build (src/system-facts.ts) so a cleanup never needs a production check
// to learn who uses what.

type User = ResourcesDoc["databases"][number]["used_by"][number];

/** The script each system's `workers` list names, to its system. */
function systemOfScript(model: SystemModel): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of model.systems) for (const w of s.workers ?? []) out.set(w, s.id);
  return out;
}

/** The document, from what was read. Pure. */
export function resourcesDoc(model: SystemModel, facts: ResourceFacts, now: Date): ResourcesDoc {
  const systemOf = systemOfScript(model);
  const problems: string[] = [];
  const d1Name = new Map(typeof facts.d1 === "string" ? [] : facts.d1.map((d) => [d.id, d.name]));
  const kvTitle = new Map(typeof facts.kv === "string" ? [] : facts.kv.map((k) => [k.id, k.title]));
  if (typeof facts.d1 === "string") problems.push(facts.d1);
  if (typeof facts.kv === "string") problems.push(facts.kv);
  if (typeof facts.r2 === "string") problems.push(facts.r2);

  const dbUsers = new Map<string, User[]>();
  const kvUsers = new Map<string, User[]>();
  const r2Users = new Map<string, User[]>();
  const add = (m: Map<string, User[]>, key: string, u: User) =>
    m.set(key, [...(m.get(key) ?? []), u]);

  const workers: ResourcesDoc["workers"] = facts.workers.map(({ script, bindings, previews }) => {
    const system = systemOf.get(script) ?? null;
    const w: ResourcesDoc["workers"][number] = {
      script,
      system,
      error: null,
      secrets: [],
      vars: [],
      d1: [],
      kv: [],
      r2: [],
      durable_objects: [],
      queues: [],
      services: [],
      other: [],
      previews: [],
    };
    // A Preview's stores: who uses them, and the Worker's Previews row. Nothing else of a
    // Preview is kept, and a store it shares with production is not listed twice.
    if (typeof previews === "string") problems.push(`${script}'s Previews: ${previews}`);
    else {
      const seen = new Set<string>();
      for (const b of previews ?? []) {
        const u = { script, system, binding: `${b.binding}${PREVIEW_SUFFIX}` };
        let to: string | null = null;
        if (b.type === "d1") {
          to = d1Name.get(b.id) ?? `unnamed (${b.binding})`;
          add(dbUsers, b.id, u);
        } else if (b.type === "kv") {
          to = kvTitle.get(b.id) ?? `unnamed (${b.binding})`;
          add(kvUsers, b.id, u);
        } else if (b.type === "r2") {
          to = b.bucket;
          add(r2Users, b.bucket, u);
        }
        if (to && !seen.has(`${b.binding} ${to}`)) {
          seen.add(`${b.binding} ${to}`);
          w.previews.push({ binding: b.binding, store: to });
        }
      }
    }
    if (typeof bindings === "string") {
      w.error = bindings;
      return w;
    }
    for (const b of bindings) {
      const u = { script, system, binding: b.binding };
      switch (b.type) {
        case "secret":
          w.secrets.push(b.binding);
          break;
        case "var":
          w.vars.push(b.binding);
          break;
        case "d1": {
          // Without the D1 list the database is known by its binding only.
          const database = d1Name.get(b.id) ?? `unnamed (${b.binding})`;
          w.d1.push({ binding: b.binding, database });
          add(dbUsers, b.id, u);
          break;
        }
        case "kv": {
          const namespace = kvTitle.get(b.id) ?? `unnamed (${b.binding})`;
          w.kv.push({ binding: b.binding, namespace });
          add(kvUsers, b.id, u);
          break;
        }
        case "r2":
          w.r2.push({ binding: b.binding, bucket: b.bucket });
          add(r2Users, b.bucket, u);
          break;
        case "durable_object":
          w.durable_objects.push({ binding: b.binding, class: b.class, script: b.script });
          break;
        case "queue":
          w.queues.push({ binding: b.binding, queue: b.queue });
          break;
        case "service":
          w.services.push({ binding: b.binding, service: b.service });
          break;
        default:
          w.other.push({ binding: b.binding, kind: b.kind });
      }
    }
    for (const list of [w.secrets, w.vars]) list.sort();
    return w;
  });

  const databases: ResourcesDoc["databases"] =
    typeof facts.d1 === "string"
      ? []
      : facts.d1.map((d) => ({
          name: d.name,
          tables: Array.isArray(d.tables) ? d.tables : null,
          tables_error: typeof d.tables === "string" ? d.tables : null,
          used_by: dbUsers.get(d.id) ?? [],
        }));
  const kv_namespaces: ResourcesDoc["kv_namespaces"] =
    typeof facts.kv === "string"
      ? []
      : facts.kv.map((k) => ({ title: k.title, used_by: kvUsers.get(k.id) ?? [] }));
  const bucketNames = typeof facts.r2 === "string" ? [...r2Users.keys()] : facts.r2;
  const buckets: ResourcesDoc["buckets"] = [...new Set(bucketNames)]
    .sort()
    .map((name) => ({ name, used_by: r2Users.get(name) ?? [] }));
  return {
    version: 1,
    read_at: now.toISOString(),
    workers,
    databases,
    kv_namespaces,
    buckets,
    problems,
  };
}

const isD1 = (technology: string) => /^D1\b/.test(technology);
const isR2 = (technology: string) => /^R2\b/.test(technology);

// The drift lines: Workers no system names and names no Worker has, the model's D1 and R2
// containers against what each system's Workers bind, and stores no Worker binds. Pure.
export function resourceDrift(
  model: SystemModel,
  doc: ResourcesDoc,
): { items: OpsMaintenanceItem[]; read: number } {
  const items: OpsMaintenanceItem[] = [];
  const add = (line: string, rule: OpsMaintenanceItem["rule"] = "model-drift") =>
    items.push({ rule, namespace: "capsid", line });
  for (const p of doc.problems)
    add(`${p}, so part of the secrets and data model was not checked today.`, "model-not-checked");

  const leftOff = new Set((model.left_off ?? []).flatMap((l) => l.workers ?? []));
  const named = systemOfScript(model);
  const live = new Set(doc.workers.map((w) => w.script));
  for (const w of doc.workers) {
    if (w.error)
      add(
        `The settings of the Worker ${w.script} could not be read (${w.error}), so its secrets and data were not checked today.`,
        "model-not-checked",
      );
    if (!w.system && !leftOff.has(w.script))
      add(
        `The Worker ${w.script} runs in Cloudflare, but no system in system/model.json lists it in workers: add it, or delete the Worker.`,
      );
  }
  for (const [script, system] of named) {
    if (!live.has(script))
      add(
        `system/model.json lists the Worker ${script} for ${system}, but Cloudflare has no such Worker: fix the model.`,
      );
  }
  for (const script of leftOff) {
    if (!live.has(script))
      add(
        `system/model.json leaves the Worker ${script} off the map, but Cloudflare has no such Worker: drop it from left_off.`,
      );
  }

  // The model's stores, by system, against what the system's Workers bind.
  const bound = new Map<string, { d1: Set<string>; r2: Set<string> }>();
  for (const w of doc.workers) {
    if (!w.system) continue;
    const b = bound.get(w.system) ?? { d1: new Set(), r2: new Set() };
    for (const d of w.d1) b.d1.add(d.database);
    for (const r of w.r2) b.r2.add(r.bucket);
    bound.set(w.system, b);
  }
  // A system with a Worker whose settings could not be read may bind the store through that Worker.
  const unread = new Set(doc.workers.filter((w) => w.error).map((w) => w.system));
  const d1Read = !doc.problems.some((p) => p.includes(PERMISSION.d1)) && doc.databases.length > 0;
  for (const s of model.systems) {
    if (!(s.workers ?? []).some((w) => live.has(w))) continue;
    const b = bound.get(s.id) ?? { d1: new Set(), r2: new Set() };
    const containers = model.containers.filter((c) => c.system === s.id);
    const modelD1 = new Set(
      containers.filter((c) => c.kind === "database" && isD1(c.technology)).map((c) => c.name),
    );
    const modelR2 = new Set(
      containers.filter((c) => c.kind === "bucket" && isR2(c.technology)).map((c) => c.name),
    );
    if (d1Read) {
      for (const db of b.d1)
        if (!modelD1.has(db))
          add(
            `${s.id}'s Workers bind the D1 database ${db}, which system/model.json does not show: add a database container for it.`,
          );
      for (const db of modelD1)
        if (!b.d1.has(db) && !unread.has(s.id))
          add(
            `system/model.json shows the D1 database ${db} in ${s.id}, but none of its Workers binds it: fix the model.`,
          );
    }
    for (const r of b.r2)
      if (!modelR2.has(r))
        add(
          `${s.id}'s Workers bind the R2 bucket ${r}, which system/model.json does not show: add a bucket container for it.`,
        );
    for (const r of modelR2)
      if (!b.r2.has(r) && !unread.has(s.id))
        add(
          `system/model.json shows the R2 bucket ${r} in ${s.id}, but none of its Workers binds it: fix the model.`,
        );
  }

  // A store nothing binds is a cleanup candidate, or a store something outside Workers uses. Not said
  // while a Worker's settings could not be read: that Worker may be the one that binds it.
  const allRead = doc.problems.length === 0 && doc.workers.every((w) => !w.error);
  for (const d of allRead ? doc.databases : [])
    if (d.used_by.length === 0)
      add(
        `The D1 database ${d.name} is bound by no Worker: delete it if nothing else uses it (back it up first).`,
      );
  for (const k of allRead ? doc.kv_namespaces : [])
    if (k.used_by.length === 0)
      add(`The KV namespace ${k.title} is bound by no Worker: delete it if nothing else uses it.`);
  for (const r of allRead ? doc.buckets : [])
    if (r.used_by.length === 0)
      add(
        `The R2 bucket ${r.name} is bound by no Worker: delete it if nothing else uses it (a backup copy or a public bucket may be used outside Workers).`,
      );

  return {
    items,
    read: doc.workers.length + doc.databases.length + doc.kv_namespaces.length + doc.buckets.length,
  };
}
