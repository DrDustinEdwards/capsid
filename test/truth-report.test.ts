import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildTruthReport,
  integrityOf,
  INTEGRITY_LINE,
  renderTruthReport,
  STALE_DECISION_DAYS,
  UNCONSOLIDATED_CADENCE,
  type ReportDoc,
  type ReportEdge,
} from "../src/truth-report.ts";

const NOW = new Date("2026-09-07T12:00:00Z");
const daysAgo = (n: number) =>
  new Date(NOW.getTime() - n * 86_400_000).toISOString().replace("T", " ").slice(0, 19);

const doc = (over: Partial<ReportDoc> & { path: string }): ReportDoc => ({
  type: "note",
  status: "published",
  title: "t",
  body: "",
  updated_at: daysAgo(1),
  ...over,
});

const base = {
  namespace: "capsid",
  now: NOW,
  docs: [] as ReportDoc[],
  edges: [] as ReportEdge[],
  danglingEdges: [] as ReportEdge[],
  countClaims: [] as never[],
};

test("integrity is null when nothing was checkable, not 100 percent", () => {
  const report = buildTruthReport({ ...base });
  assert.equal(report.integrity, null);
});

test("PLANT: a check that could not run is EXCLUDED from integrity, never counted as clean", () => {
  const docs = [doc({ path: "core.md", type: "core", body: "see src/gone.ts" })];
  const unrun = buildTruthReport({ ...base, docs });
  const drift = unrun.checks.find((c) => c.check === "doc_vs_code_drift")!;
  assert.equal(drift.subjects, 0, "an unrun check contributes no subjects");
  assert.match(
    drift.findings[0].detail,
    /NOT RUN/,
    "and it says so, rather than reporting zero findings",
  );

  const ran = buildTruthReport({ ...base, docs, repoPaths: new Set(["src/server.ts"]) });
  const ranDrift = ran.checks.find((c) => c.check === "doc_vs_code_drift")!;
  assert.equal(ranDrift.subjects, 1);
  assert.equal(ranDrift.ok, 0);
  assert.match(ranDrift.findings[0].subject, /src\/gone\.ts/);
  assert.ok(
    ran.integrity! < 100,
    "a real drift finding must move the number; if it does not, the check is decorative",
  );
});

test("a backlog at or under the lint cadence neither finds nor lowers integrity; over it, both", () => {
  const episodics = (n: number) =>
    Array.from({ length: n }, (_, i) => doc({ path: `sessions/s${i}.md`, type: "episodic" }));
  const core = doc({ path: "core.md", type: "core" });

  const under = buildTruthReport({
    ...base,
    docs: [core, ...episodics(UNCONSOLIDATED_CADENCE)],
    repoPaths: new Set<string>(),
  });
  assert.deepEqual(
    under.findings,
    [],
    "no finding at the cadence, so this proves nothing if one appears",
  );
  assert.equal(under.integrity, 100, "integrity fell with no finding to explain it");
  assert.equal(
    under.documents.unconsolidated,
    UNCONSOLIDATED_CADENCE,
    "the backlog is still counted",
  );

  const over = buildTruthReport({
    ...base,
    docs: [core, ...episodics(UNCONSOLIDATED_CADENCE + 1)],
    repoPaths: new Set<string>(),
  });
  assert.deepEqual(
    over.findings.map((f) => f.check),
    ["unconsolidated"],
  );
  assert.ok(over.integrity! < 100, "a real backlog finding must move the number");
});

test("PLANT: a stored report is not a subject of the next report", () => {
  const docs = [
    doc({ path: "core.md", type: "core", body: "the tools count is right here" }),
    doc({
      path: "reports/lint-2026-09-11.md",
      type: "reference",
      body: "- **capsid/concept.md**: states 13 of 26 tools; the artifact says 32. Also src/gone.ts",
    }),
  ];
  const countClaims = [
    {
      path: "reports/lint-2026-09-11.md",
      noun: "tools",
      states: "13",
      authoritative: "32",
      quote: "13 of 26",
    },
  ];
  const report = buildTruthReport({
    ...base,
    docs,
    countClaims,
    repoPaths: new Set(["src/server.ts"]),
  });

  const contradictions = report.checks.find((c) => c.check === "contradictions")!;
  assert.deepEqual(
    contradictions.findings,
    [],
    "a report quoting a contradiction does not re-flag it",
  );
  assert.equal(contradictions.subjects, 1, "and the report is not a subject either");

  const drift = report.checks.find((c) => c.check === "doc_vs_code_drift")!;
  assert.deepEqual(
    drift.findings,
    [],
    "nor is a path the report merely listed re-attributed to it",
  );

  assert.equal(
    report.documents.archived,
    0,
    "reports are excluded from the scan without being counted as archived",
  );
  assert.equal(
    report.integrity,
    100,
    "a clean store reads clean however many reports are stored beside it",
  );
});

test("only a path of this namespace's repo that is missing counts as drift", () => {
  const repoPaths = new Set([
    "src/server.ts",
    ".github/workflows/ci.yml",
    ".claude/settings.local.json",
    "improve/README.md",
  ]);
  const cases: Array<[string, ReportDoc[], string[]]> = [
    [
      "dotfiles keep their dot",
      [
        doc({
          path: "core.md",
          body: "see .github/workflows/ci.yml and .claude/settings.local.json and .github/workflows/gone.yml",
        }),
      ],
      [".github/workflows/gone.yml"],
    ],
    [
      "a Capsid document path is not a repo path",
      [
        doc({
          path: "core.md",
          body: "see capsid/conventions.md and germomics/core.md and src/server.ts",
        }),
      ],
      [],
    ],
    [
      "an unprefixed document of this namespace is not a repo file",
      [
        doc({ path: "core.md", body: "at jobs/job_cf19ede44f34.md and improve/scores.md" }),
        doc({ path: "jobs/job_cf19ede44f34.md", type: "task" }),
        doc({ path: "improve/scores.md", type: "reference" }),
      ],
      [],
    ],
    [
      "another repo's path and a section number are not repo paths",
      [
        doc({
          path: "audit.md",
          body: "sections 5a-1/5a-3/1.5 and 2/2.1, plus apps/web/x.tsx, capsid-backups/.github/workflows/mirror.yml, api.github.com/repos/x/contents/secrets.env, and src/gone.ts",
        }),
      ],
      ["src/gone.ts"],
    ],
  ];
  for (const [name, docs, expected] of cases) {
    const report = buildTruthReport({ ...base, docs, repoPaths });
    const drift = report.checks.find((c) => c.check === "doc_vs_code_drift")!;
    assert.deepEqual(
      drift.findings.map((f) => f.subject),
      expected,
      name,
    );
  }
});

test("a decision older than the threshold is stale, and one inside it is not", () => {
  const docs = [
    doc({ path: "decisions.md", type: "decision", updated_at: daysAgo(STALE_DECISION_DAYS + 1) }),
    doc({ path: "recent.md", type: "decision", updated_at: daysAgo(1) }),
    doc({
      path: "superseded.md",
      type: "decision",
      status: "superseded",
      updated_at: daysAgo(400),
    }),
  ];
  const report = buildTruthReport({ ...base, docs });
  const check = report.checks.find((c) => c.check === "stale_decisions")!;
  assert.equal(check.subjects, 2, "a superseded decision is not held to the freshness rule");
  assert.equal(check.ok, 1);
  assert.equal(check.findings.length, 1);
  assert.match(check.findings[0].subject, /decisions\.md/);
});

test("a spec with an edge in EITHER direction is bound", () => {
  const docs = [
    doc({ path: "spec-a.md", type: "spec" }),
    doc({ path: "spec-b.md", type: "spec" }),
    doc({ path: "spec-c.md", type: "spec" }),
  ];
  const edges: ReportEdge[] = [
    {
      from_ns: "capsid",
      from_path: "spec-a.md",
      type: "governs",
      to_ns: "capsid",
      to_path: "core.md",
    },
    {
      from_ns: "capsid",
      from_path: "core.md",
      type: "references",
      to_ns: "capsid",
      to_path: "spec-b.md",
    },
  ];
  const report = buildTruthReport({ ...base, docs, edges });
  const check = report.checks.find((c) => c.check === "unbound_specs")!;
  assert.equal(check.subjects, 3);
  assert.equal(check.ok, 2);
  assert.equal(check.findings.length, 1);
  assert.match(check.findings[0].subject, /spec-c\.md/);
});

test("archived documents are counted but held to nothing", () => {
  const docs = [
    doc({ path: "archive/old.md", type: "decision", updated_at: daysAgo(999) }),
    doc({ path: "archive/spec.md", type: "spec" }),
  ];
  const report = buildTruthReport({ ...base, docs });
  assert.equal(report.documents.total, 2);
  assert.equal(report.documents.archived, 2);
  assert.equal(report.checks.find((c) => c.check === "stale_decisions")!.subjects, 0);
  assert.equal(report.checks.find((c) => c.check === "unbound_specs")!.subjects, 0);
});

test("a broken link is counted against the whole edge population", () => {
  const edges: ReportEdge[] = [
    { from_ns: "capsid", from_path: "a.md", type: "references", to_ns: "capsid", to_path: "b.md" },
    {
      from_ns: "capsid",
      from_path: "a.md",
      type: "references",
      to_ns: "capsid",
      to_path: "gone.md",
    },
  ];
  const report = buildTruthReport({
    ...base,
    docs: [doc({ path: "a.md" }), doc({ path: "b.md" })],
    edges,
    danglingEdges: [{ ...edges[1], target_missing: 1 }],
  });
  const check = report.checks.find((c) => c.check === "broken_links")!;
  assert.equal(check.subjects, 2);
  assert.equal(check.ok, 1);
  assert.match(check.findings[0].detail, /target document no longer exists/);
});

test("PLANT: the integrity number survives a render and a read-back", () => {
  const report = buildTruthReport({
    ...base,
    docs: [doc({ path: "core.md", type: "core" }), doc({ path: "spec.md", type: "spec" })],
  });
  const body = renderTruthReport(report);
  assert.match(body, INTEGRITY_LINE);
  assert.equal(integrityOf(body), report.integrity);
  assert.equal(integrityOf("no integrity line here"), null);
  assert.equal(integrityOf(null), null, "a missing body reads as no report, never as zero");
});
