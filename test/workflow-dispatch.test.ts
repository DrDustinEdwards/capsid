import assert from "node:assert/strict";
import { test } from "node:test";
import { offaccountDispatchTick, releaseDispatchTick } from "../src/workflow-dispatch.ts";
import { fakeEnv, fakeKv, withFetch, type Route } from "./fakes.ts";
import { testPem } from "./test-pem.ts";

// GitHub's schedule can be hours late, so the tick starts the workflow itself, once a day. A daily probe asks for a missing
// branch: GitHub answers 422 to an App that may dispatch and 403 to one that may not, and starts nothing.

const RUNS = "GET /repos/DrDustinEdwards/capsid-backups/actions/workflows/offaccount.yml/runs";
const DISPATCH =
  "POST /repos/DrDustinEdwards/capsid-backups/actions/workflows/offaccount.yml/dispatches";
const LATE = new Date("2026-11-08T11:30:00.000Z");

const PROBE_REF = "permission-probe-no-such-ref";
const dispatch =
  (real: number, probe = 422): Route =>
  (body) => ({ status: (body as { ref?: string }).ref === PROBE_REF ? probe : real });

function setup() {
  const kv = fakeKv({ seedToken: true });
  return { kv, env: fakeEnv({ APP_KV: kv.kv }) };
}

test("starts the copy once when no run exists today, and not before 11:25", async () => {
  const { env } = setup();
  await withFetch(
    { [RUNS]: { body: { total_count: 0 } }, [DISPATCH]: dispatch(204) },
    async (calls) => {
      const early = await offaccountDispatchTick(env, new Date("2026-11-08T11:20:00.000Z"));
      assert.equal(early.ran && early.ok, true, "the probe passes, nothing is started");
      assert.equal(calls.filter((c) => (c.body as { ref?: string })?.ref === "master").length, 0);
      const report = await offaccountDispatchTick(env, LATE);
      assert.equal(report.ran && report.ok, true);
      assert.equal(calls.filter((c) => (c.body as { ref?: string })?.ref === "master").length, 1);
      const again = await offaccountDispatchTick(env, new Date("2026-11-08T11:35:00.000Z"));
      assert.deepEqual(again, { ran: false });
      assert.equal(calls.filter((c) => c.method === "POST").length, 2, "one probe, one start");
    },
  );
});

test("leaves the copy alone when the schedule or a person already started it today", async () => {
  const { env } = setup();
  await withFetch(
    { [RUNS]: { body: { total_count: 1 } }, [DISPATCH]: dispatch(204) },
    async (calls) => {
      const report = await offaccountDispatchTick(env, LATE);
      assert.equal(report.ran && report.ok, true);
      assert.equal(calls.filter((c) => (c.body as { ref?: string })?.ref === "master").length, 0);
    },
  );
});

test("asks for runs since the 11:23 slot, so a schedule run GitHub started after midnight for yesterday does not count", async () => {
  const { env } = setup();
  await withFetch(
    { [RUNS]: { body: { total_count: 0 } }, [DISPATCH]: dispatch(204) },
    async (calls) => {
      await offaccountDispatchTick(env, LATE);
      const asked = calls.find((c) => c.method === "GET" && c.path.endsWith("/runs"));
      assert.equal(new URLSearchParams(asked?.search).get("created"), ">=2026-11-08T11:23:00Z");
    },
  );
});

test("a forbidden dispatch is a failure the ledger shows, tried again an hour later, not at once", async () => {
  const { kv, env } = setup();
  await withFetch(
    { [RUNS]: { body: { total_count: 0 } }, [DISPATCH]: dispatch(403, 403) },
    async (calls) => {
      const report = await offaccountDispatchTick(env, LATE);
      assert.equal(report.ran && !report.ok, true);
      assert.match(report.ran ? report.note : "", /may not dispatch.*403/);
      assert.equal(kv.puts.find((p) => p.key === "offaccount-dispatch:probe-retry")?.ttl, 3600);
      // The probe waits an hour; the copy itself is still tried, and its refusal waits an hour too.
      const next = await offaccountDispatchTick(env, new Date("2026-11-08T11:35:00.000Z"));
      assert.equal(next.ran && !next.ok, true);
      assert.match(next.ran ? next.note : "", /dispatching.*refused.*403/);
      assert.deepEqual(await offaccountDispatchTick(env, new Date("2026-11-08T11:40:00.000Z")), {
        ran: false,
      });
      assert.equal(calls.filter((c) => c.method === "POST").length, 2);
    },
  );
});

test("an installation that leaves capsid-backups out is one refused run an hour, not a throw every tick", async () => {
  const kv = fakeKv({ seed: { "gh:install:v2:DrDustinEdwards": "144" } });
  const env = fakeEnv({
    APP_KV: kv.kv,
    GITHUB_APP_CLIENT_ID: "Iv1.test",
    GITHUB_APP_PRIVATE_KEY: await testPem(),
  });
  const MINT = "POST /app/installations/144/access_tokens";
  const refused: Route = {
    status: 422,
    body: {
      message:
        "There is at least one repository that does not exist or is not accessible to the parent installation.",
    },
  };
  await withFetch({ [MINT]: refused }, async (calls) => {
    const report = await offaccountDispatchTick(env, new Date("2026-11-28T06:00:00.000Z"));
    assert.equal(report.ran && !report.ok, true);
    assert.match(
      report.ran ? report.note : "",
      /could not reach capsid-backups.*422.*installation must include/,
    );
    assert.equal(kv.puts.find((p) => p.key === "offaccount-dispatch:probe-retry")?.ttl, 3600);
    const next = await offaccountDispatchTick(env, new Date("2026-11-28T06:05:00.000Z"));
    assert.deepEqual(next, { ran: false });
    assert.equal(calls.filter((c) => c.path.endsWith("/access_tokens")).length, 1);
  });
});

test("starts devkit's release batch on main once a day after its 14:23 slot, and not when a run since that slot exists", async () => {
  const runs = "GET /repos/DrDustinEdwards/devkit/actions/workflows/release-batch.yml/runs";
  const post = "POST /repos/DrDustinEdwards/devkit/actions/workflows/release-batch.yml/dispatches";
  const starts = (calls: Array<{ body?: unknown }>) =>
    calls.filter((c) => (c.body as { ref?: string } | undefined)?.ref === "main").length;
  for (const [total, started] of [
    [0, 1],
    [1, 0],
  ]) {
    const { env } = setup();
    await withFetch(
      { [runs]: { body: { total_count: total } }, [post]: dispatch(204) },
      async (calls) => {
        await releaseDispatchTick(env, new Date("2026-12-22T14:20:00.000Z"));
        assert.equal(starts(calls), 0, "not before 14:25");
        await releaseDispatchTick(env, new Date("2026-12-22T14:30:00.000Z"));
        assert.equal(starts(calls), started);
        await releaseDispatchTick(env, new Date("2026-12-22T14:40:00.000Z"));
        assert.equal(starts(calls), started, "once a day");
        const asked = calls.find((c) => c.method === "GET" && c.path.endsWith("/runs"));
        assert.equal(new URLSearchParams(asked?.search).get("created"), ">=2026-12-22T14:23:00Z");
      },
    );
  }
});
