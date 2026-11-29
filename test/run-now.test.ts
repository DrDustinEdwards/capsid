import assert from "node:assert/strict";
import { test } from "node:test";
import { runQueuedCapsidJobs, runSiteJob } from "../src/site-jobs.ts";
import { captureErrors, fakeD1, fakeEnv, fakeKv, fakeR2 } from "./fakes.ts";

const DOCS = [{ namespace: "capsid", path: "core.md", body: "core" }];
const ASK = "capsid:run-now:backup";

// A CronLock namespace whose held leases are the names in `held`.
function fakeCronLock(held = new Set<string>()) {
  return {
    held,
    idFromName: (name: string) => name,
    get: (name: string) => ({
      acquire: async () => (held.has(name) ? null : (held.add(name), name)),
      release: async () => void held.delete(name),
    }),
  };
}

function makeEnv(seedKv: Record<string, string> = {}) {
  const r2 = fakeR2();
  const kv = fakeKv({ seed: seedKv });
  const { db } = fakeD1({ documents: DOCS });
  const lock = fakeCronLock();
  return {
    env: fakeEnv({ DB: db, MEDIA: r2.bucket, APP_KV: kv.kv, CRON_LOCK: lock }),
    r2,
    kv,
    lock,
  };
}

test("PLANT: run now of Capsid's backup answers at once and dumps nothing in the request", async () => {
  const { env, r2, kv, lock } = makeEnv();
  const run = await runSiteJob(
    env,
    { namespace: "capsid", name: "backup", actor: "access:admin@example.com", via: "chat" },
    new Date(),
  );
  assert.equal(run.ran, true);
  if (!run.ran) return;
  assert.equal(run.ok, true);
  assert.match(run.line, /^capsid backup: started; it runs within five minutes/);
  assert.equal(r2.objects.size, 0, "the click dumped inside its own request");
  assert.equal(lock.held.size, 0, "the click took the lease");
  assert.match(kv.store.get(ASK) ?? "", / access:admin@example\.com$/);
});

test("the next tick runs an asked backup once, and frees its lease", async () => {
  const { env, r2, kv, lock } = makeEnv({
    [ASK]: "2026-11-25T16:00:00.000Z access:admin@example.com",
  });
  await captureErrors(() => runQueuedCapsidJobs(env));
  assert.ok(
    [...r2.objects.keys()].some((k) => k.startsWith("backups/json/")),
    "no dump was written",
  );
  assert.equal(kv.store.has(ASK), false, "the ask outlived its run");
  assert.equal(lock.held.size, 0, "the lease outlived the run");

  const before = r2.objects.size;
  await captureErrors(() => runQueuedCapsidJobs(env));
  assert.equal(r2.objects.size, before, "one ask ran twice");
});

test("an ask made while the lease is held waits for the tick after it frees", async () => {
  const { env, r2, kv, lock } = makeEnv({
    [ASK]: "2026-11-25T16:20:00.000Z access:admin@example.com",
  });
  lock.held.add("backup");
  await captureErrors(() => runQueuedCapsidJobs(env));
  assert.equal(r2.objects.size, 0);
  assert.ok(lock.held.has("backup"), "a run released a lease it never held");
  assert.ok(kv.store.has(ASK), "the ask was dropped while the lease was held");

  lock.held.delete("backup");
  await captureErrors(() => runQueuedCapsidJobs(env));
  assert.ok(r2.objects.size > 0, "the ask never ran once the lease freed");
  assert.equal(kv.store.has(ASK), false);
});
