// What the site views share: a site's read, and a source's result shown as its own states. Their stylesheets load here, in the order they always did.
import "capsomer/log-view.css";
import "capsomer/summary-list.css";
import "capsomer/detail-panel.css";
import { type ReactNode } from "react";
import { SourceState, type SourceResult } from "capsomer/react/read-state";
import { get } from "../lib/api";
import { useAnswer } from "capsomer/react/data";
import type { SiteSource } from "../types";

// The text a source returns (queries, paths, commit messages, logs) is strangers' text, shown as text.

// A site's read, keyed and addressed by the same name.
export const useSiteRead = <T,>(path: string, ns: string) =>
  useAnswer([path, ns], () => get<T>(`/${path}`, { namespace: ns }));

export function Source<T>({
  src,
  children,
}: {
  src: SiteSource<T>;
  children: (data: T) => ReactNode;
}) {
  const result: SourceResult<T> = src.ok
    ? src
    : {
        ok: false,
        kind: src.kind === "empty" || src.kind === "error" ? src.kind : "nodata",
        reason: src.reason,
      };
  return <SourceState src={result}>{children}</SourceState>;
}
