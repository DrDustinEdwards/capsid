import type { Env } from "./env";
import { offaccountDispatchTick } from "./offaccount-dispatch";
import { runTask, type TaskId } from "./task-runs";
import { watcherTick } from "./watcher";
import { gatherFindings } from "./watcher-gather";
import { maintenanceTick } from "./maintenance";
import { publicBuildTick } from "./public-data";
import { systemFactsTick } from "./system-facts";
import { docIndexTick } from "./doc-index";
import { pushTick } from "./push";
import { sitePulseTick } from "./site-pulse";
import { type Fetch, signedInCrawlTick } from "./signed-in-crawl";
import { digestTick } from "./digest";
import { logEvent } from "@dustinedwards/site-runtime/log";

// One tick step as its own task in the run ledger. A throw is recorded and logged, never rethrown, so one
// step cannot stop the rest; a step that did not run records nothing; `failed` makes the run refused.
type Ran<T> = T extends { ran: true } ? T : T extends { ran: false } ? never : T;

async function step<T extends { ran: boolean }>(
  env: Env,
  id: TaskId,
  body: () => Promise<T>,
  failed: (report: Ran<T>) => boolean = () => false,
): Promise<void> {
  const tag = id.toUpperCase().replaceAll("-", "_");
  await runTask(
    env,
    id,
    body,
    (value) => {
      if (!value.ran) return null;
      const report = value as Ran<T> & { note: string };
      const bad = failed(report);
      logEvent(tag, { message: `${tag} ${report.note}` }, { level: bad ? "error" : "log" });
      return { outcome: bad ? "refused" : "ok", reason: report.note };
    },
    { tag: `${tag}_THREW:`, rethrow: false },
  );
}

// In order: the push step runs after the watcher, so a rollback it just recorded is alerted this tick.
export async function runTick(env: Env, now: Date, self?: Fetch): Promise<void> {
  await step(env, "watcher", () => watcherTick(env, now, () => gatherFindings(env, now)));
  await step(
    env,
    "offaccount-dispatch",
    () => offaccountDispatchTick(env, now),
    (r) => !r.ok,
  );
  await step(env, "maintenance", () => maintenanceTick(env, now));
  // A code map that would not parse is refused; the model was still built.
  await step(
    env,
    "public-build",
    () => publicBuildTick(env, now),
    (r) => "codeFailed" in r,
  );
  await step(
    env,
    "system-facts",
    () => systemFactsTick(env, now),
    (r) => r.failed,
  );
  await step(
    env,
    "doc-index",
    () => docIndexTick(env),
    (r) => r.failed > 0,
  );
  await step(env, "site-pulse", () => sitePulseTick(env, now));
  if (self) await step(env, "signed-in-crawl", () => signedInCrawlTick(env, now, self));
  await step(
    env,
    "push",
    () => pushTick(env, now),
    (r) => r.sent.length === 0,
  );
  await step(
    env,
    "digest",
    () => digestTick(env, now),
    (r) => !r.sent,
  );
}
