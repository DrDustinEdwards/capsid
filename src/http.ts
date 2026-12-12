import type { limit } from "@dustinedwards/site-runtime/rate-limit";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// A Durable Object lives where its first caller was when it was created, and a call to it costs the round trip
// to there (measured from a Worker in Virginia, 12-12: 20 ms to an object in ENAM, 115 ms WNAM, 140 ms WEUR,
// 230 ms APAC). Capsid's counters had been created by callers all over, and every MCP request waited on one for
// ~100 ms. The hint puts a new one next to the Worker (placement aws:us-east-1, D1 primary in EWR); the name
// prefix gives each key a fresh object, since a hint does not move one that exists.
export const LIMITER_PREFIX = "enam:";

export function rateLimiter(env: {
  RATE_LIMITER?: DurableObjectNamespace;
}): NonNullable<Parameters<typeof limit>[0]> {
  const namespace = env.RATE_LIMITER;
  if (!namespace) return undefined as unknown as NonNullable<Parameters<typeof limit>[0]>;
  return {
    idFromName: (name: string) => namespace.idFromName(LIMITER_PREFIX + name),
    get: (id: DurableObjectId) => namespace.get(id, { locationHint: "enam" }),
  } as unknown as NonNullable<Parameters<typeof limit>[0]>;
}

/**
 * The X-Capsid-Warning header for a warning, cut to the printable ASCII a header can carry; none
 * without one.
 */
export function warningHeaders(warning: string | null | undefined): Record<string, string> {
  return warning ? { "X-Capsid-Warning": warning.replace(/[^\x20-\x7e]+/g, " ") } : {};
}
