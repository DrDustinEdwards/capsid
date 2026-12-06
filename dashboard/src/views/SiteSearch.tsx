// A site's search report: its queries and the pages they reach.
import { Fragment } from "react";
import { Panel } from "capsomer/react/panel";
import { ReadState } from "capsomer/react/read-state";
import { pct } from "../lib/format";
import { shortCount } from "capsomer/behavior/format";
import type { PortalSiteSearch, SearchRow } from "../types";
import { Source, useSiteRead } from "./SiteRead";

function SearchTable({
  rows,
  label,
  more,
}: {
  rows: SearchRow[];
  label: string;
  more?: string | null;
}) {
  if (!rows.length)
    return (
      <p className="cap-text body" data-tone="dim">
        No {label.toLowerCase()} in the window.
      </p>
    );
  return (
    <div className="cap-table-wrap search-rows">
      <table className="cap-table">
        <thead>
          <tr>
            <th scope="col">{label}</th>
            {["Clicks", "Impressions", "CTR", "Position"].map((h) => (
              <th key={h} scope="col" className="cap-num">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td className={label === "Pages" ? "cap-mono wrap" : "wrap"}>{r.key}</td>
              <td className="cap-num">{shortCount(r.clicks)}</td>
              <td className="cap-num">{shortCount(r.impressions)}</td>
              <td className="cap-num">{r.ctr == null ? "" : pct(r.ctr, 1)}</td>
              <td className="cap-num">{r.position == null ? "" : r.position.toFixed(1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {more && (
        <p className="cap-text body" data-tone="dim">
          {more}
        </p>
      )}
    </div>
  );
}

function Totals({ items }: { items: Array<[string, string]> }) {
  return (
    <dl className="cap-detail-record">
      {items.map(([k, v]) => (
        <Fragment key={k}>
          <dt>{k}</dt>
          <dd className="cap-num">{v}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

export function Search({ ns }: { ns: string }) {
  const load = useSiteRead<PortalSiteSearch>("site-search", ns);
  const d = load.data;
  return (
    <div className="cap-panes" data-even data-gap="5">
      <Panel flush title="Google Search" src="28 days ending 3 days ago">
        <ReadState what="Search Console" loading={load.loading} error={load.error} hasData={!!d}>
          {d && (
            <Source src={d.google}>
              {(g) => (
                <>
                  <div className="body">
                    <p className="cap-text" data-tone="dim">
                      {g.property} · {g.start_date} to {g.end_date}
                    </p>
                    <Totals
                      items={[
                        ["Clicks", shortCount(g.totals.clicks)],
                        ["Impressions", shortCount(g.totals.impressions)],
                        ["CTR", g.totals.ctr == null ? "none" : pct(g.totals.ctr, 1)],
                        [
                          "Average position",
                          g.totals.position == null ? "none" : g.totals.position.toFixed(1),
                        ],
                      ]}
                    />
                  </div>
                  <SearchTable
                    label="Queries"
                    rows={g.queries}
                    more={g.queries_truncated ? "The top queries only; more may exist." : null}
                  />
                  <SearchTable
                    label="Pages"
                    rows={g.pages}
                    more={g.pages_truncated ? "The top pages only; more may exist." : null}
                  />
                </>
              )}
            </Source>
          )}
        </ReadState>
      </Panel>
      <Panel flush title="Bing Search" src="same window">
        <ReadState what="Bing Webmaster" loading={load.loading} error={load.error} hasData={!!d}>
          {d && (
            <Source src={d.bing}>
              {(b) => (
                <>
                  <div className="body">
                    <p className="cap-text" data-tone="dim">
                      {b.site} · {b.start_date} to {b.end_date}
                    </p>
                    <Totals
                      items={[
                        ["Clicks", shortCount(b.totals.clicks)],
                        ["Impressions", shortCount(b.totals.impressions)],
                      ]}
                    />
                    {b.note && (
                      <p className="cap-text" data-tone="dim">
                        {b.note}
                      </p>
                    )}
                  </div>
                  <SearchTable
                    label="Queries"
                    rows={b.queries}
                    more={
                      b.queries_total > b.queries.length
                        ? `${b.queries.length} of ${b.queries_total} queries shown.`
                        : null
                    }
                  />
                  <SearchTable
                    label="Pages"
                    rows={b.pages}
                    more={
                      b.pages_total > b.pages.length
                        ? `${b.pages.length} of ${b.pages_total} pages shown.`
                        : null
                    }
                  />
                </>
              )}
            </Source>
          )}
        </ReadState>
      </Panel>
    </div>
  );
}
