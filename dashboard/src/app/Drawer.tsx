import { Alert } from "capsomer/react/banner";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog } from "capsomer/react/dialog";
import { Missing as NoValue } from "capsomer/react/empty";
import { Spinner } from "capsomer/react/skeleton";
import { useApp, type DrawerType } from "./ctx";
import { get } from "../lib/api";
import { useAnswer } from "capsomer/react/data";
import { actionWords } from "../lib/audit-words";
import { KIND_STATUS } from "../lib/derive";
import { ago } from "../lib/format";
import { parse } from "capsomer/behavior/time";
import { Pill } from "capsomer/react/status";
import { Time } from "capsomer/react/time";
import { agentState, nsList } from "../lib/agents";
import type { OpsAgent, PortalActivity } from "../types";
import { DangerZone } from "capsomer/react/danger-zone";
import "capsomer/danger-zone.css";
import "capsomer/summary-list.css";
import "capsomer/detail-panel.css";

type Ref = { type: DrawerType; id: string };

function Head({
  title,
  sub,
  badge,
  onClose,
}: {
  title: string;
  sub?: string;
  badge?: ReactNode;
  onClose: () => void;
}) {
  return (
    <>
      <header className="cap-dialog-header" data-divider>
        <div className="cap-detail-heading">
          <div className="cap-detail-titlerow">
            <h2 className="cap-dialog-title" id="drawerTitle">
              {title}
            </h2>
            {badge}
          </div>
          {sub && <p className="cap-detail-id">{sub}</p>}
        </div>
      </header>
      <button
        type="button"
        className="cap-btn cap-dialog-close"
        data-variant="quiet"
        data-icon-only
        data-close
        aria-label="Close"
        onClick={onClose}
      >
        ×
      </button>
    </>
  );
}

function AgentControls({ a }: { a: OpsAgent }) {
  const { confirm } = useApp();
  if (a.revoked_at) return null;
  return (
    <div className="cap-stack" data-gap="4">
      {a.pending && (
        <div className="cap-cluster" data-gap="3">
          <button
            type="button"
            className="cap-btn"
            data-variant="primary"
            onClick={() =>
              confirm({
                action: "activate_agent",
                params: { name: a.name },
                title: `Activate agent ${a.name}`,
              })
            }
          >
            Activate
          </button>
        </div>
      )}
      <DangerZone note="Ends this credential.">
        <button
          type="button"
          className="cap-btn"
          data-variant="danger"
          onClick={() =>
            confirm({
              action: "revoke_agent",
              params: { name: a.name },
              title: `Revoke agent ${a.name}`,
            })
          }
        >
          Revoke
        </button>
      </DangerZone>
    </div>
  );
}

function Missing({ what, onClose }: { what: string; onClose: () => void }) {
  return (
    <>
      <Head title={what} onClose={onClose} />
      <div className="cap-dialog-body cap-detail-body">
        <Alert tone="neutral">Not in the current feed.</Alert>
      </div>
    </>
  );
}

function AuditBody({ id, onClose }: { id: string; onClose: () => void }) {
  const { now } = useApp();
  const load = useAnswer(["activity", "row", id], () => get<PortalActivity>("/activity", { id }), {
    keep: false,
  });
  if (!load.data && load.loading) {
    return (
      <>
        <Head title={`Audit row #${id}`} onClose={onClose} />
        <div className="cap-dialog-body cap-detail-body">
          <Spinner layout="page" label="Reading the row..." />
        </div>
      </>
    );
  }
  if (!load.data) {
    return (
      <>
        <Head title={`Audit row #${id}`} onClose={onClose} />
        <div className="cap-dialog-body cap-detail-body">
          <Alert tone="crit">Could not read the row: {load.error}</Alert>
        </div>
      </>
    );
  }
  const r = load.data.rows[0];
  if (!r) {
    return (
      <>
        <Head title={`Audit row #${id}`} onClose={onClose} />
        <div className="cap-dialog-body cap-detail-body">
          <Alert tone="neutral">No audit row with this id.</Alert>
        </div>
      </>
    );
  }
  const d = r.detail;
  return (
    <>
      <Head
        title={actionWords(r.action) ?? r.action ?? "no action"}
        sub={`#${r.id} · ${r.namespace ?? "no namespace"} · ${r.action ?? "no action"} · ${r.actor ?? "no actor"}`}
        onClose={onClose}
      />
      <div className="cap-dialog-body cap-detail-body">
        {d.reason !== null && (
          <div>
            <p className="cap-detail-section-title">Reason</p>
            <Alert tone="neutral">{d.reason}</Alert>
          </div>
        )}
        {d.changes !== null && (
          <div>
            <p className="cap-detail-section-title">What changed</p>
            {d.changes.length === 0 ? (
              <p className="cap-text" data-tone="dim">
                No field changed.
              </p>
            ) : (
              <dl className="cap-detail-record">
                {d.changes.map((c) => (
                  <Fragment key={c.field}>
                    <dt>{c.field}</dt>
                    <dd className="cap-detail-diff">
                      {c.before !== null && (
                        <del className="cap-mono" aria-label={`before: ${c.before}`}>
                          {c.before}
                        </del>
                      )}
                      {c.after !== null ? (
                        <ins className="cap-mono" aria-label={`after: ${c.after}`}>
                          {c.after}
                        </ins>
                      ) : (
                        <span className="cap-text" data-tone="dim">
                          removed
                        </span>
                      )}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            )}
          </div>
        )}
        <div>
          <p className="cap-detail-section-title">Recorded</p>
          <dl className="cap-detail-record">
            <dt>When</dt>
            <dd>
              {ago(parse(r.at), now)} <Time at={r.at} format="exact" />
            </dd>
            <dt>Actor</dt>
            <dd className="cap-mono">{r.actor ?? <NoValue />}</dd>
            {r.client && (
              <>
                <dt>Via</dt>
                <dd>{r.client}</dd>
              </>
            )}
            {r.path && (
              <>
                <dt>Path</dt>
                <dd className="cap-mono wrap">{r.path}</dd>
              </>
            )}
            {d.fields.map((f) => (
              <Fragment key={f.name}>
                <dt>{f.name}</dt>
                <dd className="cap-mono wrap">{f.value}</dd>
              </Fragment>
            ))}
          </dl>
          {d.unreadable && (
            <p className="cap-text" data-tone="dim">
              Detail is not JSON, so it is not shown.
            </p>
          )}
          {d.withheld > 0 && (
            <p className="cap-text" data-tone="dim">
              {d.withheld} recorded {d.withheld === 1 ? "field is" : "fields are"} not shown:
              hashes, signatures and nested values stay in the audit log.
            </p>
          )}
        </div>
      </div>
    </>
  );
}

function AgentBody({ name, onClose }: { name: string; onClose: () => void }) {
  const { feed, now } = useApp();
  const a = feed.live.agents.find((x) => x.name === name);
  if (!a) return <Missing what={`Agent ${name}`} onClose={onClose} />;
  const st = agentState(a, now);
  return (
    <>
      <Head
        title={a.name}
        sub={`agent:${a.name} · ${a.kind}`}
        badge={<Pill {...KIND_STATUS[st.kind]}>{st.label}</Pill>}
        onClose={onClose}
      />
      <div className="cap-dialog-body cap-detail-body">
        <dl className="cap-detail-record">
          <dt>Namespaces</dt>
          <dd className="cap-mono">{nsList(a)}</dd>
          <dt>Last seen</dt>
          <dd>
            {a.last_seen ? (
              <>
                {ago(parse(a.last_seen), now)} <Time at={a.last_seen} format="exact" />
              </>
            ) : (
              "never"
            )}
          </dd>
          {a.revoked_at && (
            <>
              <dt>Revoked</dt>
              <dd>
                <Time at={a.revoked_at} format="exact" />
              </dd>
            </>
          )}
          {a.archived_at && (
            <>
              <dt>Archived</dt>
              <dd>
                <Time at={a.archived_at} format="exact" />
              </dd>
            </>
          )}
          <dt>Flags</dt>
          <dd>{a.flags.join(", ") || "none"}</dd>
        </dl>
        <AgentControls a={a} />
      </div>
    </>
  );
}

// Native showModal, so the page behind is inert and Tab stays inside (audit DECIDE 9).
export function Drawer({ route, onClose }: { route: Ref | null; onClose: () => void }) {
  const [shown, setShown] = useState<Ref | null>(route);
  if (route && (shown?.type !== route.type || shown.id !== route.id)) setShown(route);
  const routed = useRef(route != null);
  useEffect(() => {
    routed.current = route != null;
  });
  const ref = route ?? shown;
  let body: ReactNode = null;
  if (ref?.type === "agent") {
    body = <AgentBody name={ref.id} onClose={onClose} />;
  } else if (ref?.type === "audit") {
    body = <AuditBody key={ref.id} id={ref.id} onClose={onClose} />;
  }
  return (
    <Dialog
      open={route != null}
      onOpenChange={(o) => {
        if (!o && routed.current) onClose();
      }}
      placement="right"
      closeButton={false}
      className="drawer cap-detail"
      aria-labelledby="drawerTitle"
    >
      {body}
    </Dialog>
  );
}
