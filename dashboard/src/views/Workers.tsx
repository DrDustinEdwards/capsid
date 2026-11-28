import { Banner } from "capsomer/react/banner";
import { Empty, Missing } from "capsomer/react/empty";
import { Spinner } from "capsomer/react/skeleton";
import { Panel } from "capsomer/react/panel";
import { useApp } from "../app/ctx";
import { useAnswer } from "capsomer/react/data";
import { get } from "../lib/api";
import { ago } from "../lib/format";
import { parse } from "capsomer/behavior/time";
import type { ResourcesDoc } from "../types";
import { Status } from "capsomer/react/status";

type Worker = ResourcesDoc["workers"][number];
type User = ResourcesDoc["databases"][number]["used_by"][number];

const names = (list: string[]) =>
  list.length ? <span className="cap-mono">{list.join(", ")}</span> : <Missing />;

function WorkerPanel({ w }: { w: Worker }) {
  const rows: Array<[string, string[]]> = [
    ["Secrets", w.secrets],
    ["Variables", w.vars],
    ["D1", w.d1.map((d) => `${d.binding} → ${d.database}`)],
    ["KV", w.kv.map((k) => `${k.binding} → ${k.namespace}`)],
    ["R2", w.r2.map((r) => `${r.binding} → ${r.bucket}`)],
    [
      "Durable Objects",
      w.durable_objects.map(
        (d) => `${d.binding} → ${d.script ? `${d.class} in ${d.script}` : d.class}`,
      ),
    ],
    ["Queues", w.queues.map((q) => `${q.binding} → ${q.queue}`)],
    ["Services", w.services.map((x) => `${x.binding} → ${x.service}`)],
    ["Other", w.other.map((o) => `${o.binding} → ${o.kind}`)],
    ["Previews", w.previews.map((p) => `${p.binding} → ${p.store}`)],
  ];
  const shown = rows.filter(([label, items]) => items.length > 0 || label === "Secrets");
  return (
    <Panel
      flush
      title={w.script}
      id={`worker-${w.script}`}
      section={w.script}
      src={
        w.system ? (
          <>
            system <span className="cap-mono">{w.system}</span>
          </>
        ) : (
          <Status tone="warn">No system lists it</Status>
        )
      }
    >
      {w.error ? (
        <p className="shared-none">
          <Status tone="nodata">Could not read: {w.error}</Status>
        </p>
      ) : (
        <table className="cap-table workers-bindings">
          <caption className="cap-sr-only">What {w.script} binds</caption>
          <colgroup>
            <col className="c-label" />
            <col />
          </colgroup>
          <tbody>
            {shown.map(([label, items]) => (
              <tr key={label}>
                <th scope="row">{label}</th>
                <td>{names(items)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

const usedBy = (users: User[]) =>
  users.length ? (
    <span>
      {[...new Set(users.map((u) => (u.system ? `${u.system} (${u.script})` : u.script)))].join(
        ", ",
      )}
    </span>
  ) : (
    <Status tone="warn">Bound by no Worker</Status>
  );

function StoresPanel({ doc }: { doc: ResourcesDoc }) {
  const unbound = [...doc.databases, ...doc.kv_namespaces, ...doc.buckets].filter(
    (s) => s.used_by.length === 0,
  ).length;
  return (
    <Panel
      flush
      title="Stores"
      id="worker-stores"
      section="Stores"
      footer={
        <span className="cap-text" data-tone="dim">
          {unbound ? `${unbound} bound by no Worker` : "Every store is bound"}
        </span>
      }
    >
      <table className="cap-table workers-stores">
        <caption className="cap-sr-only">
          Every D1 database, KV namespace and R2 bucket, and who uses it
        </caption>
        <thead>
          <tr>
            <th>Store</th>
            <th className="c-kind">Kind</th>
            <th className="c-used">Used by</th>
          </tr>
        </thead>
        <tbody>
          {doc.databases.map((d) => (
            <tr key={`d1-${d.name}`}>
              <td>
                <span className="cap-mono">{d.name}</span>
                {d.tables ? (
                  <details>
                    <summary
                      className="cap-text"
                      data-tone="dim"
                    >{`${d.tables.length} ${d.tables.length === 1 ? "table" : "tables"}`}</summary>
                    <span className="cap-mono">{d.tables.join(", ")}</span>
                  </details>
                ) : (
                  <div>
                    <Status tone="nodata">{d.tables_error ?? "Tables not read"}</Status>
                  </div>
                )}
              </td>
              <td>D1</td>
              <td>{usedBy(d.used_by)}</td>
            </tr>
          ))}
          {doc.kv_namespaces.map((k) => (
            <tr key={`kv-${k.title}`}>
              <td>
                <span className="cap-mono">{k.title}</span>
              </td>
              <td>KV</td>
              <td>{usedBy(k.used_by)}</td>
            </tr>
          ))}
          {doc.buckets.map((b) => (
            <tr key={`r2-${b.name}`}>
              <td>
                <span className="cap-mono">{b.name}</span>
              </td>
              <td>R2</td>
              <td>{usedBy(b.used_by)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

const useResources = () => useAnswer(["resources"], () => get<ResourcesDoc>("/resources"));

// A read that failed after an earlier one leaves that one on screen, so the failure is said above it.
function Problems({ load, doc }: { load: ReturnType<typeof useResources>; doc: ResourcesDoc }) {
  return (
    <>
      {load.error && <Banner tone="crit">Could not read the Workers again: {load.error}</Banner>}
      {doc.problems.map((p) => (
        <p key={p} className="shared-none">
          <Status tone="nodata">{p}</Status>
        </p>
      ))}
    </>
  );
}

function NotRead({ load }: { load: ReturnType<typeof useResources> }) {
  const doc = load.data;
  if (load.loading && !doc) {
    return <Spinner layout="page" label="Reading the Workers" />;
  }
  if (load.error && !doc) {
    return (
      <p role="alert">
        <Status tone="crit">Could not read the Workers: {load.error}</Status>
      </p>
    );
  }
  if (!doc || !doc.read_at) {
    return doc?.problems[0] ? (
      <Empty kind="failed" title="The Workers have not been read yet.">
        {doc.problems[0]}
      </Empty>
    ) : (
      <Empty kind="nothing-yet" title="The Workers have not been read yet." />
    );
  }
  return null;
}

function ReadNote({ doc }: { doc: ResourcesDoc }) {
  const { now } = useApp();
  return (
    <p
      className="cap-text shared-read"
      data-tone="dim"
    >{`Read ${ago(parse(doc.read_at), now)}, nightly.`}</p>
  );
}

function ownedScripts(doc: ResourcesDoc, scripts: ReadonlyArray<string>): string[] {
  const systems = new Set(
    doc.workers.filter((w) => scripts.includes(w.script) && w.system).map((w) => w.system),
  );
  return doc.workers
    .filter((w) => scripts.includes(w.script) || (w.system !== null && systems.has(w.system)))
    .map((w) => w.script);
}

export function SiteWorkers({ scripts }: { scripts: ReadonlyArray<string> }) {
  const load = useResources();
  const doc = load.data;
  const waiting = <NotRead load={load} />;
  if (!doc || !doc.read_at) return waiting;
  const owned = new Set(ownedScripts(doc, scripts));
  const workers = doc.workers.filter((w) => owned.has(w.script));
  return (
    <>
      <Problems load={load} doc={doc} />
      {workers.length === 0 ? (
        <p className="shared-none">
          <Status tone="nodata">
            {scripts.length
              ? `Cloudflare has no Worker named ${scripts.join(" or ")}.`
              : "No Worker script is known for this site."}
          </Status>
        </p>
      ) : (
        workers.map((w) => <WorkerPanel key={w.script} w={w} />)
      )}
      <ReadNote doc={doc} />
    </>
  );
}

export function UnownedResources({ siteScripts }: { siteScripts: ReadonlyArray<string> }) {
  const load = useResources();
  const doc = load.data;
  if (!doc || !doc.read_at)
    return (
      <div className="cap-stack">
        <NotRead load={load} />
      </div>
    );
  const owned = new Set(ownedScripts(doc, siteScripts));
  const rest = doc.workers.filter((w) => !owned.has(w.script));
  return (
    <div className="cap-stack">
      <Problems load={load} doc={doc} />
      {rest.map((w) => (
        <WorkerPanel key={w.script} w={w} />
      ))}
      <StoresPanel doc={doc} />
      <ReadNote doc={doc} />
    </div>
  );
}
