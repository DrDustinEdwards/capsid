import { AwayLink } from "capsomer/react/link";
import { trendChart } from "./charts";
import { useApp } from "../app/ctx";
import { KIND_STATUS, ciState } from "../lib/derive";
import { ago } from "../lib/format";
import { parse, utc } from "capsomer/behavior/time";
import { Status } from "capsomer/react/status";
import { Panel } from "capsomer/react/panel";
import { NoSnapshot } from "./shared";
import { ChartSlot } from "../ui/ChartSlot";

const CiHistory = trendChart("CiHistory");

export function DefaultBranches() {
  const { feed, now } = useApp();
  const snap = feed.snapshot;
  return (
    <>
      <Panel flush title="Default branches">
        {snap ? (
          <div className="cap-table-wrap">
            <table className="cap-table">
              <thead>
                <tr>
                  <th>Repo</th>
                  <th>Latest run</th>
                  <th>Sha</th>
                  <th>When</th>
                  <th>
                    <span className="cap-sr-only">Run</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {snap.ci.map((c) => {
                  const st = ciState(c);
                  return (
                    <tr key={c.repo}>
                      <td>
                        <b>{c.repo}</b>
                        {c.workflow && (
                          <span className="cap-text" data-tone="dim">
                            {" "}
                            {c.workflow}
                          </span>
                        )}
                      </td>
                      <td>
                        <Status {...KIND_STATUS[st.kind]}>{st.label}</Status>
                      </td>
                      <td className="cap-mono">{c.latest ? c.latest.head_sha.slice(0, 7) : "-"}</td>
                      <td
                        className="cap-num"
                        title={c.latest ? utc(parse(c.latest.created_at)) : undefined}
                      >
                        {c.latest ? (
                          ago(parse(c.latest.created_at), now)
                        ) : (
                          <span className="cap-text" data-tone="dim">
                            runs could not be read
                          </span>
                        )}
                      </td>
                      <td>
                        {c.latest?.url && (
                          <AwayLink
                            className="cap-table-open"
                            href={c.latest.url}
                            aria-label={`Open the latest ${c.repo} run on GitHub`}
                            newTab
                          >
                            Open run
                          </AwayLink>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <NoSnapshot />
        )}
      </Panel>
      <ChartSlot>
        <CiHistory />
      </ChartSlot>
    </>
  );
}
