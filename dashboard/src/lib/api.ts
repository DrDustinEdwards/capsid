import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  SignedOut,
  createFlag,
  createQueryClient as capsomerQueryClient,
  getAnswer,
  postAnswer,
  sessionEnded,
  useFlag,
  type Answer,
} from "capsomer/react/data";
import { useCallback, useEffect } from "react";
import { BASE } from "./base";
import type {
  OpsFeed,
  PortalActionRequest,
  PortalPerformed,
  PortalPreview,
  PortalPush,
} from "../types";

const FEED_URL = `${BASE}/api/ops`;
const PUSH_URL = `${BASE}/api/push`;
export const APP_URL = `${BASE}/`;
export const POLL_MS = 60_000;

async function asFeed(res: Response): Promise<OpsFeed> {
  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("json"))
    throw new Error(`The feed answered ${res.status} with ${type || "no content type"}, not JSON`);
  return (await res.json()) as OpsFeed;
}

const signedOut = createFlag();

// No retries and no refetch on focus except the feed: a failed read says why at once.
// staleTime above 0 keeps a read the server made fresh on hydration.
export function createQueryClient(): QueryClient {
  return capsomerQueryClient({
    staleTime: 60_000,
    retries: 0,
    refetchOnFocus: false,
    onError: (e) => e instanceof SignedOut && signedOut.set(true),
  });
}

// Never a click, so the feed and the reads each new feed repeats are marked background: the Worker's idle hour does not count them. The name is site-runtime ./access's BACKGROUND_HEADER, not bundled for one string.
const BACKGROUND = { "X-Background": "1" } as const;

async function readFeed(): Promise<OpsFeed> {
  const res = await fetch(FEED_URL, {
    credentials: "same-origin",
    redirect: "manual",
    cache: "no-store",
    headers: { accept: "application/json", ...BACKGROUND },
  });
  if (sessionEnded(res)) throw new SignedOut();
  if (!res.ok) throw new Error(`The feed answered ${res.status}`);
  return asFeed(res);
}

export const FEED_KEY = ["ops"];

export const LIVE = "live";

export function useOpsFeed() {
  const queryClient = useQueryClient();
  const q = useQuery({
    queryKey: FEED_KEY,
    queryFn: readFeed,
    refetchInterval: POLL_MS,
    staleTime: 5000,
    refetchOnWindowFocus: true,
  });
  const isSignedOut = useFlag(signedOut);
  const generated = q.data?.live.generated;
  useEffect(() => {
    if (q.dataUpdatedAt) signedOut.set(false);
  }, [q.dataUpdatedAt]);
  useEffect(() => {
    if (generated)
      void queryClient.refetchQueries(
        { queryKey: [LIVE], type: "active", stale: true },
        { cancelRefetch: false },
      );
  }, [generated, queryClient]);
  const accept = useCallback(
    (feed: OpsFeed) => queryClient.setQueryData(FEED_KEY, feed),
    [queryClient],
  );
  const signOut = useCallback(() => signedOut.set(true), []);
  return {
    feed: q.data ?? null,
    error: q.error && !(q.error instanceof SignedOut) ? q.error.message : null,
    signedOut: isSignedOut,
    nextPollAt: Math.max(q.dataUpdatedAt, q.errorUpdatedAt) + POLL_MS,
    accept,
    signOut,
  };
}

export type RefreshResult =
  | { kind: "ok"; feed: OpsFeed; warning: string | null }
  | { kind: "limited"; allowedAt: number | null }
  | { kind: "signed-out" }
  | { kind: "error"; message: string };

export async function requestRefresh(): Promise<RefreshResult> {
  try {
    const res = await fetch(`${BASE}/api/ops/refresh`, {
      method: "POST",
      credentials: "same-origin",
      redirect: "manual",
      headers: { "X-Capsid-Ops": "refresh", accept: "application/json" },
    });
    if (sessionEnded(res)) return { kind: "signed-out" };
    if (res.status === 429) {
      let allowedAt: number | null = null;
      const type = res.headers.get("content-type") ?? "";
      if (type.includes("json")) {
        const body = (await res.json()) as { refresh_allowed_at?: string | null };
        if (body.refresh_allowed_at) allowedAt = Date.parse(body.refresh_allowed_at);
      }
      const retry = Number(res.headers.get("retry-after"));
      if (allowedAt == null && Number.isFinite(retry) && retry > 0)
        allowedAt = Date.now() + retry * 1000;
      return { kind: "limited", allowedAt };
    }
    if (!res.ok) {
      const why = (await res.text().catch(() => "")).trim().slice(0, 300);
      return {
        kind: "error",
        message: why ? `${why} (HTTP ${res.status})` : `the server answered HTTP ${res.status}`,
      };
    }
    return { kind: "ok", feed: await asFeed(res), warning: res.headers.get("x-capsid-warning") };
  } catch (e) {
    return { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
}

const noAnswer = (seconds: number) =>
  `no answer within ${seconds} seconds. Check Activity to see whether anything changed before trying again.`;

function post<T>(url: string, csrf: string, body: unknown): Promise<Answer<T>> {
  return postAnswer<T>(url, body, {
    headers: { "X-Capsid-CSRF": csrf },
    timeoutMessage: noAnswer,
  });
}

export function previewAction(
  csrf: string,
  req: PortalActionRequest,
): Promise<Answer<PortalPreview>> {
  return post<PortalPreview>(`${BASE}/api/actions/preview`, csrf, req);
}

export function performAction(csrf: string, token: string): Promise<Answer<PortalPerformed>> {
  return post<PortalPerformed>(`${BASE}/api/actions/perform`, csrf, { token });
}

/** "/name?k=v" with the empty params left out: the path a view reads, and the server prefetches, under /portal/api. */
export function apiPath(
  path: string,
  params: Record<string, string | null | undefined> = {},
): string {
  const qs = new URLSearchParams(
    Object.entries(params).filter((e): e is [string, string] => !!e[1]),
  ).toString();
  return qs ? `${path}?${qs}` : path;
}

export function get<T>(
  path: string,
  params?: Record<string, string | null | undefined>,
): Promise<Answer<T>> {
  return getAnswer<T>(`${BASE}/api${apiPath(path, params)}`);
}

/** A read under a [LIVE] key: each new feed repeats it. */
export function getLive<T>(path: string): Promise<Answer<T>> {
  return getAnswer<T>(`${BASE}/api${path}`, { headers: BACKGROUND });
}

export type PushOp =
  | { op: "on"; subscription: PushSubscriptionJSON; label: string }
  | { op: "off"; id: number }
  | { op: "test" };

export function postPush(csrf: string, body: PushOp): Promise<Answer<PortalPush>> {
  return post<PortalPush>(PUSH_URL, csrf, body);
}

// A session that already ended counts as signed out; anything else is said, because a silent failure leaves the session open on a shared screen.
export async function signOutRequest(
  csrf: string,
): Promise<{ kind: "ok" } | { kind: "error"; message: string }> {
  try {
    const res = await fetch(`${BASE}/api/sign-out`, {
      method: "POST",
      credentials: "same-origin",
      redirect: "manual",
      cache: "no-store",
      headers: { "X-Capsid-CSRF": csrf, "Content-Type": "application/json" },
      body: "{}",
    });
    if (res.status === 204 || sessionEnded(res, false)) return { kind: "ok" };
    const text = (await res.text().catch(() => "")).trim();
    return { kind: "error", message: text || `The server answered ${res.status} with no text` };
  } catch (e) {
    return { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
}
