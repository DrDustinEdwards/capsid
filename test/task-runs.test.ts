import assert from "node:assert/strict";
import { test } from "node:test";
import { REASON_MAX, runTask, taskStates, TASKS, type TaskId } from "../src/task-runs.ts";
import type { OpsTaskRun } from "../src/ops-types/feed.ts";
import { fakeEnv } from "./fakes.ts";

interface Bound {
  sql: string;
  args: unknown[];
}

function ledgerEnv(opts: { refuse?: string } = {}) {
  const batches: Bound[][] = [];
  const DB = {
    prepare: (sql: string) => ({ bind: (...args: unknown[]) => ({ sql, args }) }),
    batch: async (statements: Bound[]) => {
      if (opts.refuse) throw new Error(opts.refuse);
      batches.push(statements);
      return [];
    },
  };
  const inserts = () =>
    batches
      .map((b) => b[0])
      .map((s) => ({ task: s.args[0], outcome: s.args[3], reason: s.args[4] }));
  return { env: fakeEnv({ DB }), batches, inserts };
}

function capture(stream: "log" | "error") {
  const lines: string[] = [];
  const original = console[stream];
  console[stream] = (...args: unknown[]) => void lines.push(args.join(" "));
  return { lines, restore: () => void (console[stream] = original) };
}

test("a run the judge reports is written once, with an insert and a bounded prune in one batch", async () => {
  const { env, batches, inserts } = ledgerEnv();
  const value = await runTask(
    env,
    "backup",
    async () => 7,
    (n) => ({ outcome: "ok", reason: `dumped ${n} tables` }),
    { tag: "T", rethrow: true },
  );
  assert.equal(value, 7);
  assert.deepEqual(inserts(), [{ task: "backup", outcome: "ok", reason: "dumped 7 tables" }]);
  assert.equal(batches[0].length, 2);
});

test("a step that was not due records nothing", async () => {
  const { env, batches } = ledgerEnv();
  assert.equal(
    await runTask(
      env,
      "watcher",
      async () => "not due",
      () => null,
      { tag: "T", rethrow: false },
    ),
    "not due",
  );
  assert.equal(batches.length, 0);
});

test("a throw is recorded as threw with its message and logged with the tag, and rethrown only for a cron branch", async () => {
  const { env, inserts } = ledgerEnv();
  const errors = capture("error");
  try {
    await assert.rejects(
      runTask(
        env,
        "backup",
        async () => {
          throw new Error("R2 said no");
        },
        () => ({ outcome: "ok", reason: "never" }),
        { tag: "BACKUP_CRON_THREW", rethrow: true },
      ),
      /R2 said no/,
    );
    const value = await runTask(
      env,
      "site-repair",
      async () => {
        throw new Error("GitHub 502");
      },
      () => null,
      { tag: "SITE_REPAIR_THREW:", rethrow: false },
    );
    assert.equal(value, null);
  } finally {
    errors.restore();
  }
  assert.deepEqual(inserts(), [
    { task: "backup", outcome: "threw", reason: "R2 said no" },
    { task: "site-repair", outcome: "threw", reason: "GitHub 502" },
  ]);
  const messages = errors.lines.map((l) => JSON.parse(l).message as string);
  assert.ok(messages.some((m) => m.startsWith("BACKUP_CRON_THREW R2 said no")));
  assert.ok(messages.some((m) => m.startsWith("SITE_REPAIR_THREW: GitHub 502")));
});

test("a ledger that cannot be written never stops the task, and says so in the log", async () => {
  const { env } = ledgerEnv({ refuse: "no such table: task_runs" });
  const errors = capture("error");
  let value: number | null;
  try {
    value = await runTask(
      env,
      "tick",
      async () => 1,
      () => ({ outcome: "ok", reason: "x" }),
      { tag: "T", rethrow: true },
    );
  } finally {
    errors.restore();
  }
  assert.equal(value, 1);
  assert.deepEqual(
    errors.lines.map((l) => JSON.parse(l)),
    [
      {
        event: "TASK_RUN_UNRECORDED",
        message: "TASK_RUN_UNRECORDED tick ok: no such table: task_runs",
      },
    ],
  );
});

test("a reason is kept to one line of at most REASON_MAX characters", async () => {
  const { env, inserts } = ledgerEnv();
  await runTask(
    env,
    "tick",
    async () => 0,
    () => ({ outcome: "ok", reason: `a\n  b ${"x".repeat(900)}` }),
    { tag: "T", rethrow: true },
  );
  const reason = String(inserts()[0].reason);
  assert.equal(reason.length, REASON_MAX);
  assert.ok(reason.startsWith("a b x"));
  assert.ok(!reason.includes("\n"));
});

const NOW = new Date("2026-10-01T12:00:00Z");
const run = (minutesAgo: number, outcome: OpsTaskRun["outcome"] = "ok"): OpsTaskRun => {
  const at = new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
  return { started_at: at, finished_at: at, outcome, reason: "r" };
};
const flags = (runs: Partial<Record<TaskId, OpsTaskRun[]>>, cadence = 30) =>
  Object.fromEntries(
    taskStates(new Map(Object.entries(runs) as [TaskId, OpsTaskRun[]][]), NOW, cadence).map((t) => [
      t.id,
      t.flag,
    ]),
  );

test("task flags: failing, aged-out, quiet and the watcher's own cadence", () => {
  const f = flags({
    backup: [run(60, "threw"), run(1500)],
    "site-repair": [run(5, "refused")],
  });
  assert.equal(f.backup, "failing", "the newest run decides, whatever came before");
  assert.equal(f["site-repair"], "failing");

  assert.equal(flags({ "doc-index": [run(23 * 60, "refused")] })["doc-index"], "failing");
  assert.equal(flags({ "doc-index": [run(25 * 60, "refused")] })["doc-index"], null);
  assert.equal(flags({ backup: [run(6 * 60, "threw")] }).backup, "failing");

  assert.equal(flags({ tick: [run(9)] }).tick, null);
  assert.equal(flags({ tick: [run(11)] }).tick, "quiet");
  assert.equal(flags({ backup: [run(47 * 60)] }).backup, null);
  assert.equal(flags({ backup: [run(49 * 60)] }).backup, "quiet");

  assert.equal(flags({ watcher: [run(50)] }, 30).watcher, null);
  assert.equal(
    flags({ watcher: [run(3 * 24 * 60, "threw")] }, 30).watcher,
    "failing",
    "a watcher that stopped after a failed pass no longer showed it",
  );
  assert.equal(flags({ watcher: [run(61)] }, 30).watcher, "quiet");
  assert.equal(flags({ watcher: [run(61)] }, 60).watcher, null);
});

test("a task whose runs follow the work is never quiet, only failing", () => {
  for (const t of TASKS.filter((t) => t.period_ms === null && t.id !== "watcher")) {
    assert.equal(flags({ [t.id]: [run(60 * 24 * 30)] })[t.id], null, t.id);
  }
});
