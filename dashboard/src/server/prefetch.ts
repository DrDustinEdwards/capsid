import { QueryClient, dehydrate, type DehydratedState } from "@tanstack/react-query";
import { createContext, type RouterContextProvider } from "react-router";
import { answerOf, ask, type Answer } from "capsomer/react/data";
import { FEED_KEY, LIVE, apiPath } from "../lib/api";
import type { FigureSet, OpsFeed } from "../types";
import { figuresKey } from "../lib/trends";
import type { ViewId } from "../app/ctx";
import { PUSH_KEY, REGISTRATIONS, parseDocParam } from "../lib/keys";

// A new QueryClient per request, dehydrated into the HTML so the first render carries every read.
// Keys must match the views' useAnswer calls, or the view will not find the prefetched read.

export type PortalRead = (path: string) => Promise<Response>;

export interface PortalServer {
  read: PortalRead;
  nonce: string;
}

// One key for the whole process on globalThis: src/worker.ts sets it and the server build reads it, and each carries its own copy of this module.
const KEY = Symbol.for("capsid-portal.server");
const shared = globalThis as { [KEY]?: ReturnType<typeof createContext<PortalServer | null>> };
export const portalServer = (shared[KEY] ??= createContext<PortalServer | null>(null));

function serverFor(context: Readonly<RouterContextProvider>, request: Request): PortalServer {
  const given = context.get(portalServer);
  if (given) return given;
  const cookie = request.headers.get("cookie");
  return {
    nonce: "",
    read: (path) =>
      fetch(new URL(`/portal/api${path}`, request.url), {
        headers: cookie ? { cookie, accept: "application/json" } : { accept: "application/json" },
      }),
  };
}

export function nonceFor(context: Readonly<RouterContextProvider>): string {
  return context.get(portalServer)?.nonce ?? "";
}

interface Spec {
  key: readonly unknown[];
  path: string;
}

function specsFor(
  view: ViewId,
  url: URL,
  drawer: { type: string; id: string } | null,
  site: string | null,
): Spec[] {
  const p = url.searchParams;
  const tab = p.get("tab");
  const trends: Spec = { key: [LIVE, "trends"], path: "/trends" };
  const prs: Spec = { key: ["prs"], path: "/prs" };
  const figures = (set: FigureSet): Spec => ({ key: figuresKey(set), path: `/figures?set=${set}` });
  const out: Spec[] = [];
  switch (view) {
    case "board":
      out.push({ key: [LIVE, "board"], path: "/board" }, prs);
      break;
    case "health":
      if (!tab || tab === "problems") out.push({ key: ["maintenance"], path: "/maintenance" });
      if (tab === "backups") out.push(trends, { key: ["backups"], path: "/backups" });
      if (tab === "ci") out.push(trends);
      if (tab === "resources") out.push({ key: ["resources"], path: "/resources" });
      break;
    case "sites": {
      if (!site) {
        if (tab === "deploys") out.push(trends);
        break;
      }
      if (tab === "sync" || tab === "setup")
        out.push({ key: ["convergence"], path: "/convergence" });
      if (tab === "setup") out.push({ key: ["resources"], path: "/resources" });
      const ns = { namespace: site };
      if (tab === "deploys")
        out.push({ key: ["workers-builds", site], path: apiPath("/workers-builds", ns) });
      if (tab === "traffic") {
        out.push(
          { key: ["site-search", site], path: apiPath("/site-search", ns) },
          { key: ["site-traffic", site], path: apiPath("/site-traffic", ns) },
        );
        if (site === "capsid") out.push({ key: ["not-found"], path: "/not-found" });
      }
      break;
    }
    case "projects":
      out.push({ key: [LIVE, "namespaces"], path: "/namespaces" });
      break;
    case "prs":
      out.push(prs);
      break;
    case "agents": {
      if (!tab || tab === "roster") out.push(figures("roster"));
      if (tab === "activity") {
        const namespace = p.get("namespace") ?? "";
        const actor = p.get("actor") ?? "";
        out.push(
          figures("agents"),
          {
            key: ["activity", namespace, actor],
            path: apiPath("/activity", { namespace, actor }),
          },
          trends,
        );
      }
      break;
    }
    case "packages":
      out.push(
        tab === "complete"
          ? { key: ["completeness"], path: "/completeness" }
          : { key: ["shared-code"], path: "/shared-code" },
      );
      break;
    case "memory": {
      const q = p.get("q")?.trim() || "";
      const doc = parseDocParam(p.get("doc"));
      out.push({
        key: ["library", doc?.ns ?? null, doc?.path ?? null, q],
        path: apiPath("/library", doc ? { ns: doc.ns, path: doc.path } : { q }),
      });
      if (!doc && !q && (!tab || tab === "handoffs")) out.push(figures("memory"));
      break;
    }
    case "registrations":
      out.push({
        key: ["library", REGISTRATIONS.ns, REGISTRATIONS.path, ""],
        path: apiPath("/library", REGISTRATIONS),
      });
      break;
    case "settings":
      out.push({ key: PUSH_KEY, path: "/push" });
      break;
  }
  if (drawer?.type === "audit")
    out.push({
      key: ["activity", "row", drawer.id],
      path: apiPath("/activity", { id: drawer.id }),
    });
  return out;
}

async function readInto(client: QueryClient, server: PortalServer, spec: Spec): Promise<void> {
  // prefetchQuery never throws: a failed read is left out and the view reads it in the browser.
  await client.prefetchQuery({
    queryKey: spec.key,
    queryFn: async () =>
      ask<unknown>(async (): Promise<Answer<unknown>> =>
        answerOf(await server.read(spec.path), true),
      ),
  });
}

const feeds = new WeakMap<object, Promise<OpsFeed | null>>();
function feedOf(
  context: Readonly<RouterContextProvider>,
  request: Request,
): Promise<OpsFeed | null> {
  let feed = feeds.get(context);
  if (!feed) {
    feed = (async () => {
      const client = new QueryClient();
      await readInto(client, serverFor(context, request), { key: FEED_KEY, path: "/ops" });
      return (client.getQueryData(FEED_KEY) as OpsFeed | undefined) ?? null;
    })();
    feeds.set(context, feed);
  }
  return feed;
}

export async function prefetchFeed(
  context: Readonly<RouterContextProvider>,
  request: Request,
): Promise<DehydratedState> {
  const client = new QueryClient();
  const feed = await feedOf(context, request);
  if (feed) client.setQueryData(FEED_KEY, feed);
  return dehydrate(client);
}

export async function prefetchView(
  context: Readonly<RouterContextProvider>,
  request: Request,
  view: ViewId,
  drawer: { type: string; id: string } | null = null,
  site: string | null = null,
): Promise<DehydratedState> {
  const server = serverFor(context, request);
  const url = new URL(request.url);
  const client = new QueryClient();
  await Promise.all(specsFor(view, url, drawer, site).map((s) => readInto(client, server, s)));
  return dehydrate(client);
}
