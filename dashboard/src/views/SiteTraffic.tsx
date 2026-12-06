// A site's traffic report, with its search report above it.
import { Suspense, lazy } from "react";
import { LogView } from "capsomer/react/log-view";
import { Panel } from "capsomer/react/panel";
import { ReadState } from "capsomer/react/read-state";
import { shortCount } from "capsomer/behavior/format";
import type { PortalSiteTraffic, TrafficWebVitals, WebVital } from "../types";
import { Status } from "capsomer/react/status";
import { Search } from "./SiteSearch";
import { KIND_STATUS } from "../lib/derive";
import { Source, useSiteRead } from "./SiteRead";
const NotFound = lazy(() => import("./NotFound").then((m) => ({ default: m.NotFound })));

const VITALS: Array<{
  key: WebVital;
  name: string;
  good: number;
  poor: number;
  unit: "ms" | "";
}> = [
  {
    key: "largestContentfulPaint",
    name: "Largest Contentful Paint",
    good: 2500,
    poor: 4000,
    unit: "ms",
  },
  {
    key: "interactionToNextPaint",
    name: "Interaction to Next Paint",
    good: 200,
    poor: 500,
    unit: "ms",
  },
  {
    key: "cumulativeLayoutShift",
    name: "Cumulative Layout Shift",
    good: 0.1,
    poor: 0.25,
    unit: "",
  },
  {
    key: "firstContentfulPaint",
    name: "First Contentful Paint",
    good: 1800,
    poor: 3000,
    unit: "ms",
  },
  {
    key: "timeToFirstByte",
    name: "Time to First Byte",
    good: 800,
    poor: 1800,
    unit: "ms",
  },
];

const vital = (x: number | null, unit: "ms" | "") =>
  x == null ? "" : unit === "ms" ? `${shortCount(Math.round(x))} ms` : x.toFixed(3);

function Vitals({ v }: { v: TrafficWebVitals }) {
  return (
    <>
      <p className="cap-text body" data-tone="dim">
        {shortCount(v.page_views_measured)} page views measured.
      </p>
      <div className="cap-table-wrap">
        <table className="cap-table">
          <thead>
            <tr>
              <th scope="col">Measure</th>
              <th scope="col" className="cap-num">
                Median
              </th>
              <th scope="col" className="cap-num">
                75th percentile
              </th>
              <th scope="col" className="cap-num">
                90th percentile
              </th>
            </tr>
          </thead>
          <tbody>
            {VITALS.map((m) => {
              const q = v.vitals[m.key];
              const p75 = q?.p75 ?? null;
              const kind =
                p75 == null ? "nodata" : p75 <= m.good ? "ok" : p75 <= m.poor ? "warn" : "crit";
              const word =
                p75 == null
                  ? "No data"
                  : kind === "ok"
                    ? "Good"
                    : kind === "warn"
                      ? "Needs work"
                      : "Poor";
              return (
                <tr key={m.key}>
                  <td>{m.name}</td>
                  <td className="cap-num">{vital(q?.p50 ?? null, m.unit)}</td>
                  <td className="cap-num">
                    {vital(p75, m.unit)} <Status {...KIND_STATUS[kind]}>{word}</Status>
                  </td>
                  <td className="cap-num">{vital(q?.p90 ?? null, m.unit)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Traffic({ ns }: { ns: string }) {
  const load = useSiteRead<PortalSiteTraffic>("site-traffic", ns);
  const d = load.data;
  const edge = `${d?.days ?? 7} days`;
  return (
    <div className="cap-panes" data-even data-gap="5">
      <Panel flush title="Missing pages" src={edge}>
        <ReadState what="the 404s" loading={load.loading} error={load.error} hasData={!!d}>
          {d && (
            <Source src={d.not_found}>
              {(n) => {
                const real = n.paths.filter((p) => !p.probe);
                return (
                  <>
                    {n.note && (
                      <p className="cap-text body" data-tone="dim">
                        {n.note}
                      </p>
                    )}
                    {real.length ? (
                      <div className="cap-table-wrap">
                        <table className="cap-table">
                          <thead>
                            <tr>
                              <th scope="col">Path</th>
                              <th scope="col" className="cap-num">
                                Hits
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {real.map((p) => (
                              <tr key={p.path}>
                                <td className="cap-mono wrap">{p.path}</td>
                                <td className="cap-num">{shortCount(p.hits)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="cap-text body" data-tone="dim">
                        No missing page was asked for.
                      </p>
                    )}
                    <p className="cap-text body" data-tone="dim">
                      {n.probes} scanner probes not listed
                      {n.truncated ? `; the top paths of ${n.total_paths} only` : ""}.
                    </p>
                  </>
                );
              }}
            </Source>
          )}
        </ReadState>
      </Panel>
      <Panel flush title="Server errors" src={edge}>
        <ReadState what="the 5xx" loading={load.loading} error={load.error} hasData={!!d}>
          {d && (
            <Source src={d.server_errors}>
              {(e) => (
                <div className="body">
                  <LogView
                    caption={`Server errors, ${d.days} days`}
                    columns={[
                      {
                        key: "path",
                        label: "Path",
                        mono: true,
                        cell: (f) => f.path,
                      },
                      {
                        key: "status",
                        label: "Status",
                        num: true,
                        cell: (f) => f.status,
                      },
                      {
                        key: "hits",
                        label: "Hits",
                        num: true,
                        cell: (f) => shortCount(f.hits),
                      },
                    ]}
                    rows={e.failures}
                    rowKey={(f) => `${f.path} ${f.status}`}
                    note={e.note || undefined}
                    truncated={e.truncated}
                    truncatedNote="The top failures only; more may exist."
                    empty="No request failed with a 5xx."
                  />
                </div>
              )}
            </Source>
          )}
        </ReadState>
      </Panel>
      <Panel flush title="Web vitals" src={`${d?.days ?? 7} days`}>
        <ReadState what="the web vitals" loading={load.loading} error={load.error} hasData={!!d}>
          {d && <Source src={d.web_vitals}>{(v) => <Vitals v={v} />}</Source>}
        </ReadState>
      </Panel>
      <Panel flush title="AI crawlers" src={edge}>
        <ReadState what="the crawlers" loading={load.loading} error={load.error} hasData={!!d}>
          {d && (
            <Source src={d.ai_crawlers}>
              {(c) => (
                <div className="body">
                  <LogView
                    caption={`AI crawlers, ${d.days} days`}
                    columns={[
                      { key: "name", label: "Crawler", cell: (r) => r.name },
                      {
                        key: "kind",
                        label: "Kind",
                        cell: (r) => CRAWLER_KIND[r.kind] ?? r.kind,
                      },
                      {
                        key: "hits",
                        label: "Hits",
                        num: true,
                        cell: (r) => shortCount(r.hits),
                      },
                      {
                        key: "answered",
                        label: "Answered",
                        cell: (r) =>
                          Object.entries(r.statuses)
                            .sort((x, y) => y[1] - x[1])
                            .map(([status, n]) => `${status} × ${shortCount(n)}`)
                            .join(", "),
                      },
                    ]}
                    rows={c.crawlers}
                    rowKey={(r) => r.name}
                    note={c.note || undefined}
                    truncated={c.truncated}
                    truncatedNote="The top crawlers only; more may exist."
                    empty="No known AI crawler visited."
                  />
                </div>
              )}
            </Source>
          )}
        </ReadState>
      </Panel>
    </div>
  );
}

const CRAWLER_KIND: Record<string, string> = {
  denied: "Denied",
  training: "Training",
  ai_search: "AI search",
  search: "Search",
};

export function SearchAndTraffic({ ns }: { ns: string }) {
  return (
    <>
      <Search ns={ns} />
      <Traffic ns={ns} />
      {ns === "capsid" && (
        <Suspense fallback={null}>
          <NotFound />
        </Suspense>
      )}
    </>
  );
}
