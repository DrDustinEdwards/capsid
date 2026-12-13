// The rate limiter's own Worker (capsid-limiter, scripts/limiter-worker.jsonc). A Durable Object starts in an
// isolate that loads its Worker's whole script, so a limiter object inside the capsid Worker paid the
// capsid bundle's start-up (about 160 ms of CPU for 2.9 MB) every time it woke after idle: the first call of
// a burst spent about 300 ms in the limiter, against about 34 ms warm. Here it loads only this file. The
// capsid Worker reaches it through its RATE_LIMITER binding (wrangler.jsonc.example, `script_name`).
export { RateLimiter } from "@dustinedwards/site-runtime/rate-limit/durable-object";

export default {
  fetch: () => new Response("not found", { status: 404 }),
};
