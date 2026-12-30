import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OFFACCOUNT_DRILL_STALE_DAYS,
  OFFACCOUNT_LATE_HOURS,
  OFFACCOUNT_REPORT_STALE_HOURS,
  OFFACCOUNT_STALE_HOURS,
  offaccountCoverageFindings,
  offaccountDrillFindings,
  offaccountAgeHeld,
  offaccountFindings,
  type OffaccountReport,
} from "../src/watcher-offaccount.ts";
import {
  OFFACCOUNT_SITES,
  parseDumpStamp,
  parseOffaccountReport,
  type OffaccountSiteReport,
} from "../src/offaccount.ts";

// Age is the dump's own timestamp, so a green run that copies nothing still reads stale; a report that stops arriving is its own finding;
// a copy far off its usual size is a gutted or runaway dump that age alone would call healthy.

const NOW = new Date("2026-11-05T14:00:00Z");
const runId = (hoursAgo: number) =>
  new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString().replace(/[:.]/g, "-");
const line = (hoursAgo: number, bytes = 100, before: number[] = []): OffaccountSiteReport => ({
  newest: runId(hoursAgo),
  bytes,
  recent_bytes: [bytes, ...before],
  weekly: null,
  monthly: null,
});
const none: OffaccountSiteReport = {
  newest: null,
  bytes: null,
  recent_bytes: [],
  weekly: null,
  monthly: null,
};
const report = (sites: Record<string, OffaccountSiteReport>, hoursAgo = 1): OffaccountReport => ({
  received_at: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(),
  sites,
});
const prints = (r: OffaccountReport | null, sites = ["lorem", "ipsum"]) =>
  offaccountFindings("capsid", sites, r, null, NOW).map((f) => f.fingerprint);

test("a run id parses to its own time, and anything else to null", () => {
  assert.equal(
    parseDumpStamp("2026-09-12T09-00-11-132Z")?.toISOString(),
    "2026-09-12T09:00:11.132Z",
  );
  for (const name of [
    "",
    "_complete.json",
    "2026-09-12",
    "2026-09-12T09-00-11Z",
    "2026-13-45T99-99-99-999Z",
  ])
    assert.equal(parseDumpStamp(name), null, name);
});

test("each site is judged on its own copy's age: late at 30 hours, stale at 36, and a missing one is named", () => {
  assert.deepEqual(
    prints(report({ lorem: line(5), ipsum: line(OFFACCOUNT_LATE_HOURS - 0.1) })),
    [],
  );
  assert.deepEqual(prints(report({ lorem: line(5), ipsum: line(OFFACCOUNT_LATE_HOURS + 0.1) })), [
    "offaccount-late-ipsum",
  ]);
  assert.deepEqual(prints(report({ lorem: line(5), ipsum: line(OFFACCOUNT_STALE_HOURS + 0.1) })), [
    "offaccount-stale-ipsum",
  ]);
  // A site the report leaves out is not a healthy one.
  assert.deepEqual(prints(report({ lorem: none })), [
    "offaccount-no-copy-lorem",
    "offaccount-no-copy-ipsum",
  ]);
});

test("a copy run that finished after the report holds the age verdict until the next report", () => {
  const sites = ["lorem"];
  const stale = report({ lorem: line(OFFACCOUNT_STALE_HOURS + 0.1) }, 6);
  const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
  const run = (hoursAgo: number, conclusion: string, finishedHoursAgo = hoursAgo) => ({
    conclusion,
    created_at: at(hoursAgo),
    updated_at: at(finishedHoursAgo),
  });
  const judged = (copyRun: ReturnType<typeof run>) =>
    offaccountFindings("capsid", sites, stale, copyRun, NOW).map((f) => f.fingerprint);
  assert.deepEqual(judged(run(3, "success")), []);
  // Held, not judged clear: the pass must not clear a finding that is already open.
  const held = (r: typeof stale, copyRun: ReturnType<typeof run>) =>
    offaccountAgeHeld(sites, r, copyRun, NOW);
  assert.equal(held(stale, run(3, "success")), true);
  assert.equal(held(stale, run(3, "failure")), false);
  assert.equal(held(report({ lorem: line(2) }, 6), run(3, "success")), false);
  assert.deepEqual(judged(run(3, "failure")), ["offaccount-stale-lorem"]);
  assert.deepEqual(judged(run(8, "success")), ["offaccount-stale-lorem"]);
  // Started before the report (received 6 hours ago) and finished after it: the report
  // listed the bucket mid-upload, so it does not show this copy yet.
  assert.deepEqual(judged(run(6.5, "success", 5.5)), []);
  assert.deepEqual(judged(run(6.5, "success", 6.2)), ["offaccount-stale-lorem"]);
});

test("a copy under a quarter or over double the median of the copies before it is flagged, given three to compare", () => {
  const history = [100, 104, 96];
  assert.deepEqual(
    prints(report({ lorem: line(5, 30, history), ipsum: line(5, 190, history) })),
    [],
  );
  assert.deepEqual(prints(report({ lorem: line(5, 24, history), ipsum: line(5, 210, history) })), [
    "offaccount-size-lorem",
    "offaccount-size-ipsum",
  ]);
  // A jump that has stopped growing is the new normal (txasm after its data loads), not a runaway.
  const jumped = [200, 195, 100, 100, 100];
  assert.deepEqual(prints(report({ lorem: line(5, 205, jumped), ipsum: line(5, 300, jumped) })), [
    "offaccount-size-ipsum",
  ]);
  // Still climbing about 20% a night is a runaway even though each step is under 1.25x.
  const climbing = [200, 167, 139, 116, 100, 100];
  assert.deepEqual(
    prints(report({ lorem: line(5, 300, climbing), ipsum: line(5, 150, climbing) })),
    ["offaccount-size-lorem"],
  );
  // A young site that gains the same bytes every night is growing, not running away (indgamers, 12-14).
  const young = [1805, 1584, 1315, 1024, 809, 542, 340];
  assert.deepEqual(prints(report({ lorem: line(5, 2094, young), ipsum: line(5, 2900, young) })), [
    "offaccount-size-ipsum",
  ]);
  // Two earlier copies are not a median worth judging by.
  assert.deepEqual(prints(report({ lorem: line(5, 1, [100, 100]), ipsum: line(5) })), []);
});

test("no report, or one that stopped arriving, is a finding even when its copies look fresh", () => {
  assert.deepEqual(prints(null), ["offaccount-no-report"]);
  assert.deepEqual(
    prints(report({ lorem: line(5), ipsum: line(5) }, OFFACCOUNT_REPORT_STALE_HOURS + 0.1)),
    ["offaccount-report-stale"],
  );
});

test("the drill must have passed within 35 days; a newer failure does not count as a pass", () => {
  const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
  const pass = (d: number) => ({
    status: "completed",
    conclusion: "success",
    created_at: daysAgo(d),
  });
  assert.deepEqual(
    offaccountDrillFindings("capsid", [pass(OFFACCOUNT_DRILL_STALE_DAYS - 1)], NOW),
    [],
  );
  const stale = [
    { status: "completed", conclusion: "failure", created_at: daysAgo(1) },
    pass(OFFACCOUNT_DRILL_STALE_DAYS + 1),
  ];
  assert.deepEqual(
    offaccountDrillFindings("capsid", stale, NOW).map((f) => f.fingerprint),
    ["offaccount-drill-stale"],
  );
  assert.deepEqual(
    offaccountDrillFindings("capsid", [], NOW).map((f) => f.fingerprint),
    ["offaccount-drill-stale"],
  );
});

test("every D1 database a Worker binds needs a copy; a preview-only or unbound one does not", () => {
  const dbs = [
    { name: "lorem", used_by: [{ script: "lorem" }] },
    { name: "ipsum", used_by: [{ script: "ipsum-desk" }] },
    { name: "lorem-preview", used_by: [{ script: "lorem", binding: "DB (preview)" }] },
    { name: "leftover", used_by: [] },
  ];
  assert.deepEqual(
    offaccountCoverageFindings("capsid", ["lorem"], dbs).map((f) => f.fingerprint),
    ["offaccount-uncovered-ipsum"],
  );
});

test("a report must name every site and only known ones, each line well formed", () => {
  const site = {
    newest: "2026-11-05T09-00-48-001Z",
    bytes: 10,
    recent_bytes: [10],
    weekly: null,
    monthly: null,
  };
  const all = Object.fromEntries(OFFACCOUNT_SITES.map((s) => [s, site]));
  const body = (sites: unknown) => JSON.stringify({ jti: "a1b2c3d4e5", sites });
  const refusal = (sites: unknown) =>
    (parseOffaccountReport(body(sites)) as { refusal?: string }).refusal ?? "";
  assert.equal(parseOffaccountReport(body(all)).ok, true);
  assert.match(refusal({ ...all, lorem: site }), /unknown sites: lorem/);
  const { capsid: _left, ...short } = all;
  assert.match(refusal(short), /leaves out: capsid/);
  assert.match(refusal({ ...all, capsid: { ...site, newest: "yesterday" } }), /capsid: expected/);
  assert.match(refusal({ ...all, capsid: { ...site, bytes: null } }), /capsid: expected/);
  // A dump time that is not a real time, or is ahead of the clock, would read as a copy that never goes stale.
  for (const newest of [
    "2026-13-45T09-00-48-001Z",
    "2026-02-30T09-00-48-001Z",
    "2999-01-01T00-00-00-000Z",
  ])
    assert.match(refusal({ ...all, capsid: { ...site, newest } }), /capsid: expected/, newest);
});
