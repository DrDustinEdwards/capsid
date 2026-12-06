import { Alert, Banner } from "capsomer/react/banner";
import { boardChart, trendChart } from "./charts";
import { Fragment } from "react";
import { useApp } from "../app/ctx";
import { HOUR, ago } from "../lib/format";
import { formatBytes } from "capsomer/behavior/format";
import { parse } from "capsomer/behavior/time";
import { copyVerdict } from "../lib/derive";
import { Meter } from "capsomer/react/meter";
import { storeUse } from "../lib/store";
import { Status } from "capsomer/react/status";
import { Time } from "capsomer/react/time";
import { Panel } from "capsomer/react/panel";
import { ReadAgain } from "capsomer/react/read-state";
import { NoSnapshot } from "./shared";
import { ChartSlot } from "../ui/ChartSlot";
import { Spinner } from "capsomer/react/skeleton";
import { get } from "../lib/api";
import { useAnswer } from "capsomer/react/data";
import type { PortalBackups, SiteBackupRow } from "../types";
import "capsomer/summary-list.css";
import "capsomer/detail-panel.css";

const BackupSlots = trendChart("BackupSlots");
const readBackups = () => get<PortalBackups>("/backups");
const BackupRuns = boardChart("BackupRuns");

// The ages against the Worker's windows: late from `late` hours (when it has one), stale from `stale`.
function AgeMeters({
  title,
  rows,
  late,
  stale,
}: {
  title: string;
  rows: Array<{ site: string; hours: number | null }>;
  late?: number;
  stale: number;
}) {
  const missing = rows.filter((r) => r.hours === null).map((r) => r.site);
  const max = late ? stale : 2 * stale;
  return (
    <Panel flush title={title}>
      <div className="body cap-stack" data-gap="3">
        <ul className="age-meters">
          {rows.map((r) =>
            r.hours === null ? null : (
              <Meter
                key={r.site}
                as="li"
                size="sm"
                label={r.site}
                value={Math.min(r.hours, max)}
                max={max}
                threshold={late ?? stale}
                warnAt={(late ?? stale) / max}
                critAt={stale / max}
                words={{ warn: `Late, past ${late} h`, crit: `Past the ${stale} h window` }}
                valueText={`${r.hours.toFixed(1)} hours; stale after ${stale}.`}
                display={`${r.hours.toFixed(r.hours < 10 ? 1 : 0)} h`}
              />
            ),
          )}
        </ul>
        <p className="cap-text" data-tone="dim">
          Tick: {late ? `late at ${late} h; stale at ${stale} h.` : `stale at ${stale} h.`}
          {missing.length > 0 && ` None reported for ${missing.join(", ")}.`}
        </p>
      </div>
    </Panel>
  );
}

function BackupAges() {
  const { now } = useApp();
  const b = useAnswer(["backups"], readBackups).data;
  if (!b) return null;
  const since = (at: string | null | undefined) =>
    at ? Math.max(0, (now - parse(at)) / HOUR) : null;
  const sites = [{ site: "capsid", ...b.capsid, namespace: "capsid" }, ...b.sites];
  return (
    <div className="cap-panes" data-even data-gap="5">
      <AgeMeters
        title="Backup age"
        rows={sites.map((s) => ({ site: s.namespace, hours: s.status?.age_hours ?? null }))}
        stale={b.windows.dump_stale}
      />
      <AgeMeters
        title="Amazon copy age"
        rows={sites.map((s) => ({ site: s.namespace, hours: since(s.amazon?.newest) }))}
        late={b.windows.copy_late}
        stale={b.windows.copy_stale}
      />
    </div>
  );
}

export function Backups() {
  const { feed, now } = useApp();
  const snap = feed.snapshot;
  if (!snap) {
    return (
      <div className="cap-stack">
        <NoSnapshot />
      </div>
    );
  }
  const h = snap.health;
  const o = snap.offaccount;
  const copy = copyVerdict(feed);
  return (
    <div className="cap-stack">
      <BackupAges />
      {feed.scheduled.tasks && (
        <ChartSlot>
          <BackupRuns tasks={feed.scheduled.tasks} />
        </ChartSlot>
      )}
      <div className="cap-panes" data-even data-gap="5">
        <Panel flush title="Primary: Capsid D1">
          <div className="body cap-stack" data-gap="4">
            {!h ? (
              <Alert tone="neutral">
                <Status tone="nodata">No data</Status> Capsid health was not read on the last pass.
              </Alert>
            ) : (
              <>
                {h.backup.warning && <Alert tone="crit">{h.backup.warning}</Alert>}
                <dl className="cap-detail-record">
                  <dt>Last good dump</dt>
                  <dd className="cap-num">
                    {h.backup.last_ok ? (
                      <>
                        {ago(parse(h.backup.last_ok), now)}{" "}
                        <Time at={h.backup.last_ok} format="exact" />
                      </>
                    ) : (
                      <Status tone="crit">None recorded</Status>
                    )}
                  </dd>
                  <dt>Age</dt>
                  <dd className="cap-num">
                    {h.backup.age_hours == null ? (
                      <Status tone="nodata">No data</Status>
                    ) : (
                      `${h.backup.age_hours.toFixed(1)}h`
                    )}
                  </dd>
                  <dt>State</dt>
                  <dd>
                    {h.backup.warning || !h.backup.last_ok ? (
                      <Status tone="crit">Stale</Status>
                    ) : (
                      <Status tone="ok">Fresh</Status>
                    )}
                  </dd>
                  <dt>Health</dt>
                  <dd>
                    {h.status === "ok" ? (
                      <Status tone="ok">ok</Status>
                    ) : (
                      <Status tone="warn">degraded</Status>
                    )}{" "}
                    <span className="cap-text cap-mono" data-tone="dim">
                      sha {h.sha.slice(0, 7)}
                    </span>
                  </dd>
                  <dt>Store</dt>
                  <dd className="cap-mono">
                    d1 {h.store.d1} · fts {h.store.fts} · media {h.bindings.media} · kv{" "}
                    {h.bindings.app_kv}
                  </dd>
                  <dt>Size</dt>
                  <dd className="cap-num" data-store-size="">
                    {(() => {
                      const use = storeUse(feed);
                      const s = feed.live.store;
                      if (!use || s.size_bytes === null)
                        return <Status tone="nodata">Not reported</Status>;
                      return (
                        <>
                          {formatBytes(s.size_bytes)} of {formatBytes(s.cap_bytes)} (
                          {(use.fraction * 100).toFixed(use.fraction < 0.01 ? 2 : 0)}
                          %) {use.warn && <Status tone="warn">over half the cap</Status>}
                        </>
                      );
                    })()}
                  </dd>
                  <dt>Schema</dt>
                  <dd className="cap-mono">{h.schema_version ?? "not reported"}</dd>
                </dl>
              </>
            )}
          </div>
        </Panel>
        <Panel flush title="Off-account: Amazon S3">
          <div className="body cap-stack" data-gap="4">
            {!o ? (
              <Alert tone="neutral">
                <Status tone="nodata">No data</Status> The Amazon copy's report was not read on the
                last pass.
              </Alert>
            ) : (
              <>
                {copy.found.length > 0 && (
                  <Alert tone={copy.tone === "crit" ? "crit" : "warn"}>{copy.said}.</Alert>
                )}
                <dl className="cap-detail-record">
                  {o.sites.map((s) => (
                    <Fragment key={s.site}>
                      <dt>{s.site}</dt>
                      <dd className="cap-num">
                        {s.newest ? (
                          <>
                            {ago(parse(s.newest), now)} <Time at={s.newest} format="exact" />{" "}
                            <CopyState finding={copy.site(s.site)} />
                          </>
                        ) : (
                          <Status tone="crit">No copy</Status>
                        )}
                      </dd>
                    </Fragment>
                  ))}
                  <dt>Report</dt>
                  <dd className="cap-num">
                    {o.reported_at ? (
                      <>
                        {ago(parse(o.reported_at), now)} <Time at={o.reported_at} format="exact" />
                      </>
                    ) : (
                      <Status tone="crit">none yet</Status>
                    )}
                  </dd>
                  <dt>Last copy run</dt>
                  <dd>
                    <RunOutcome run={o.last_run} />
                  </dd>
                  <dt>Last passing drill</dt>
                  <dd>
                    <RunOutcome run={o.last_drill} />
                  </dd>
                </dl>
              </>
            )}
          </div>
        </Panel>
      </div>
      <SiteBackups />
      <ChartSlot>
        <BackupSlots />
      </ChartSlot>
    </div>
  );
}

function SiteBackups() {
  const { now, confirm } = useApp();
  const load = useAnswer(["backups"], readBackups);
  const data = load.data;
  const backUp = (namespace?: string) =>
    confirm({
      action: "site_backup",
      params: namespace ? { namespace } : {},
      title: namespace ? `Back up ${namespace} now` : "Back up every site now",
      onDone: load.reread,
    });
  return (
    <Panel
      flush
      title="Sites"
      id="site-backups"
      section="Site backups"
      src={
        <>
          <ReadAgain
            at={data ? parse(data.read_at) : undefined}
            now={now}
            reading={load.loading}
            onRead={load.reread}
          />{" "}
          <button
            type="button"
            className="cap-btn"
            disabled={!data || data.sites.length === 0}
            onClick={() => backUp()}
          >
            Back up every site now
          </button>
        </>
      }
    >
      <div className="body cap-stack" data-gap="4">
        {load.error && <Banner tone="crit">Could not read the sites' backups: {load.error}</Banner>}
        {!data ? (
          !load.error && <Spinner layout="page" label="Reading each site's backups..." />
        ) : (
          <>
            {data.not_configured.length > 0 && (
              <Alert tone="neutral">Not checked: {data.not_configured.join(", ")}.</Alert>
            )}
            <table className="cap-table">
              <thead>
                <tr>
                  <th scope="col">Site</th>
                  <th scope="col">Newest dump</th>
                  <th scope="col">Files</th>
                  <th scope="col">Amazon</th>
                  <th scope="col">
                    <span className="cap-sr-only">Back up</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.sites.map((s) => (
                  <SiteRow
                    key={s.namespace}
                    site={s}
                    now={now}
                    backUp={() => backUp(s.namespace)}
                  />
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </Panel>
  );
}

// offaccount-stale-<site> or offaccount-late-<site>; a site with no copy says so in its row already.
function CopyState({ finding }: { finding: { fingerprint: string; class: string } | undefined }) {
  if (!finding) return null;
  return (
    <Status tone={finding.class === "alert" ? "crit" : "warn"}>
      {finding.fingerprint.split("-")[1]}
    </Status>
  );
}

function RunOutcome({ run }: { run: { conclusion: string | null; url: string | null } | null }) {
  if (!run) return <Status tone="nodata">none</Status>;
  return (
    <>
      {run.conclusion === "success" ? (
        <Status tone="ok">success</Status>
      ) : run.conclusion ? (
        <Status tone="crit">{run.conclusion}</Status>
      ) : (
        <Status tone="info" running>
          running
        </Status>
      )}{" "}
      {run.url && (
        <a href={run.url} target="_blank" rel="noopener noreferrer">
          run
        </a>
      )}
    </>
  );
}

function Fresh({
  at,
  warning,
  now,
}: {
  at: string | null | undefined;
  warning?: string;
  now: number;
}) {
  if (!at) return <Status tone="crit">None</Status>;
  return (
    <>
      {ago(parse(at), now)} {warning ? <Status tone="crit">stale</Status> : null}
    </>
  );
}

function SiteRow({ site, now, backUp }: { site: SiteBackupRow; now: number; backUp: () => void }) {
  const st = site.status;
  const files = Object.entries(st?.files ?? {});
  return (
    <tr data-site-backup={site.namespace}>
      <th scope="row">{site.namespace}</th>
      <td className="cap-num">
        {st ? (
          <Fresh
            at={st.last_ok}
            warning={
              st.warning && !files.some(([, f]) => f.warning === st.warning)
                ? st.warning
                : undefined
            }
            now={now}
          />
        ) : (
          <Status tone="nodata">{site.error ?? "Not read"}</Status>
        )}
      </td>
      <td>
        {files.length === 0 ? (
          <Status tone="nodata">None reported</Status>
        ) : (
          files.map(([name, f]) => (
            <div key={name}>
              <span className="cap-mono">{name}</span>{" "}
              <Fresh at={f.last_ok} warning={f.warning} now={now} />
            </div>
          ))
        )}
      </td>
      <td className="cap-num">
        {site.amazon?.newest ? (
          ago(parse(site.amazon.newest), now)
        ) : (
          <Status tone="nodata">No copy</Status>
        )}
      </td>
      <td>
        <button
          type="button"
          className="cap-btn"
          aria-label={`Back up now: ${site.namespace}`}
          onClick={backUp}
        >
          Back up now
        </button>
      </td>
    </tr>
  );
}
