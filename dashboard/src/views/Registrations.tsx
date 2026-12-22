import { Empty } from "capsomer/react/empty";
import { Spinner } from "capsomer/react/skeleton";
import { Panel } from "capsomer/react/panel";
import { Status } from "capsomer/react/status";
import { PageHead } from "capsomer/react/page-head";
import { useAnswer } from "capsomer/react/data";
import "./Memory.css";
import { useApp } from "../app/ctx";
import { get } from "../lib/api";
import { REGISTRATIONS } from "../lib/keys";
import { daysUntil, parseRegistrations, type RegistrationRow } from "../lib/registrations";
import { Link } from "../lib/router";
import { memoryDocHref } from "./memory-links";
import type { PortalLibrary } from "../types";

const SOON_DAYS = 30;
const MD_LINK = /^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/;

const dayName = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

function When({ date, due, now }: { date: string; due: boolean; now: number }) {
  const days = daysUntil(date, now);
  const left =
    days < 0
      ? `${-days} days overdue`
      : days === 0
        ? "today"
        : `in ${days.toLocaleString("en-US")} days`;
  const text = `${dayName(date)}, ${left}`;
  if (!due || days > SOON_DAYS) return <div className="cap-text">{text}</div>;
  return (
    <div>
      <Status tone={days < 0 ? "crit" : "warn"}>{text}</Status>
    </div>
  );
}

function Value({ text }: { text: string }) {
  const link = MD_LINK.exec(text);
  if (!link) return <>{text}</>;
  return (
    <a href={link[2]} target="_blank" rel="noreferrer">
      {link[1]}
    </a>
  );
}

function Row({ row, due, now }: { row: RegistrationRow; due: boolean; now: number }) {
  const [first, ...rest] = row.cells;
  return (
    <li>
      {row.date && <When date={row.date} due={due} now={now} />}
      {first && (
        <div>
          <strong>
            <Value text={first.text} />
          </strong>
        </div>
      )}
      {rest.map((c) => (
        <div key={c.label}>
          <span className="cap-text" data-tone="dim">
            {c.label}:
          </span>{" "}
          <Value text={c.text} />
        </div>
      ))}
    </li>
  );
}

export function Registrations() {
  const { now } = useApp();
  const { ns, path } = REGISTRATIONS;
  const load = useAnswer(["library", ns, path, ""], () =>
    get<PortalLibrary>("/library", REGISTRATIONS),
  );
  const doc = load.data?.kind === "document" ? load.data.doc : null;
  const sections = doc ? parseRegistrations(doc.body) : [];
  return (
    <div className="cap-admin-page">
      <PageHead title="Registrations" />
      {!load.data && load.loading ? (
        <Spinner layout="page" label="Reading registrations" />
      ) : load.error ? (
        <p role="alert">
          <Status tone="crit">Could not read registrations: {load.error}</Status>
        </p>
      ) : sections.length === 0 ? (
        <Empty kind="nothing-yet" title="No registrations recorded yet." />
      ) : (
        <>
          {sections.map((s, i) => (
            <Panel
              flush
              key={s.title}
              id={`registrations-${i}`}
              title={s.title}
              count={s.rows.length}
            >
              <ul className="lib-results">
                {s.rows.map((row, n) => (
                  <Row key={n} row={row} due={s.dateLabel === "Due"} now={now} />
                ))}
              </ul>
            </Panel>
          ))}
          <p className="cap-text">
            <Link href={memoryDocHref(ns, path)}>Open the source document</Link>
          </p>
        </>
      )}
    </div>
  );
}
