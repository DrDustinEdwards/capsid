// A site's builds: each build and its log.
import { useState } from "react";
import { Panel } from "capsomer/react/panel";
import { ReadState } from "capsomer/react/read-state";
import { useApp } from "../app/ctx";
import { get } from "../lib/api";
import { useAnswer } from "capsomer/react/data";
import { ago, shortId } from "../lib/format";
import { parse, utc } from "capsomer/behavior/time";
import type { PortalBuildLog, PortalWorkersBuilds } from "../types";
import { Status } from "capsomer/react/status";
import { KIND_STATUS } from "../lib/derive";
import { Source, useSiteRead } from "./SiteRead";

const BUILD: Record<string, { kind: "ok" | "crit" | "warn" | "run" | "nodata"; label: string }> = {
  success: { kind: "ok", label: "Built" },
  fail: { kind: "crit", label: "Failed" },
  failure: { kind: "crit", label: "Failed" },
  // Cloudflare's own outcome value, so its spelling is a data contract.
  cancelled: { kind: "warn", label: "Canceled" }, // codespell:ignore
  canceled: { kind: "warn", label: "Canceled" },
  skipped: { kind: "nodata", label: "Skipped" },
};

function buildState(b: { status: string | null; outcome: string | null }): {
  kind: "ok" | "crit" | "warn" | "run" | "nodata";
  label: string;
} {
  const known = b.outcome ? BUILD[b.outcome] : undefined;
  if (known) return known;
  if (b.status && b.status !== "stopped")
    return {
      kind: "run" as const,
      label: b.status === "queued" ? "Queued" : "Building",
    };
  return { kind: "nodata" as const, label: b.outcome ?? b.status ?? "Unknown" };
}

function BuildLog({ build }: { build: string }) {
  const load = useAnswer(["build-log", build], () => get<PortalBuildLog>("/build-log", { build }), {
    keep: false,
  });
  const d = load.data;
  return (
    <Panel flush title={`Build log ${shortId(build)}`} src="last 500 lines">
      <ReadState what="the build log" loading={load.loading} error={load.error} hasData={!!d}>
        {d && (
          <Source src={d.log}>
            {(l) => (
              <>
                {(l.truncated || l.note) && (
                  <p className="cap-text body" data-tone="dim">
                    {l.note ?? `The last ${l.lines.length} of ${l.line_count} lines.`}
                  </p>
                )}
                <pre className="log" role="region" aria-label="Build log" tabIndex={0}>
                  {l.lines.join("\n")}
                </pre>
              </>
            )}
          </Source>
        )}
      </ReadState>
    </Panel>
  );
}

export function SiteBuilds({ ns }: { ns: string }) {
  const { now } = useApp();
  const load = useSiteRead<PortalWorkersBuilds>("workers-builds", ns);
  const [open, setOpen] = useState<string | null>(null);
  const d = load.data;
  return (
    <>
      <Panel
        flush
        title="Builds"
        count={d?.builds.ok ? d.builds.data.builds.length : undefined}
        src={d?.script}
      >
        <ReadState what="the builds" loading={load.loading} error={load.error} hasData={!!d}>
          {d && (
            <Source src={d.builds}>
              {({ builds }) => (
                <div className="cap-table-wrap">
                  <table className="cap-table">
                    <thead>
                      <tr>
                        <th scope="col">When</th>
                        <th scope="col">Result</th>
                        <th scope="col">Branch</th>
                        <th scope="col">Commit</th>
                        <th scope="col">Message</th>
                        <th scope="col">
                          <span className="cap-sr-only">Log</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {builds.map((b, i) => {
                        const st = buildState(b);
                        const id = b.build_uuid;
                        return (
                          <tr key={id ?? i}>
                            <td
                              className="cap-num"
                              title={b.created_on ? utc(parse(b.created_on)) : undefined}
                            >
                              {b.created_on ? ago(parse(b.created_on), now) : ""}
                            </td>
                            <td>
                              <Status {...KIND_STATUS[st.kind]}>{st.label}</Status>
                            </td>
                            <td className="cap-mono">{b.branch ?? ""}</td>
                            <td className="cap-mono">{b.commit ? shortId(b.commit, 7) : ""}</td>
                            <td className="cap-muted wrap">{b.commit_message ?? ""}</td>
                            <td className="ctl">
                              {id && (
                                <button
                                  type="button"
                                  className="cap-btn"
                                  aria-expanded={open === id}
                                  aria-label={`${open === id ? "Hide" : "Show"} the log of build ${shortId(id)}`}
                                  onClick={() => setOpen(open === id ? null : id)}
                                >
                                  {open === id ? "Hide log" : "Log"}
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Source>
          )}
        </ReadState>
      </Panel>
      {open && <BuildLog build={open} />}
    </>
  );
}
