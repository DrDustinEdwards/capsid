// The reviewer model's answer (review.ts): the verdict and finding shapes and reading them back.

export const MAX_FINDINGS = 5;

const VERDICTS = ["APPROVE", "CHANGES", "BLOCK"] as const;
export type Verdict = (typeof VERDICTS)[number];
const FINDING_KINDS = [
  "misread description",
  "skipped requirement",
  "weak test",
  "bug",
  "security",
] as const;
type FindingKind = (typeof FINDING_KINDS)[number];

export interface Finding {
  kind: FindingKind;
  file: string;
  line: number | null;
  note: string;
}

// The answer as a structured output (site-runtime ./anthropic structured), parsed whole. Anthropic's
// schemas take no array length, so parseVerdict keeps the first MAX_FINDINGS.
export const REPORT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: [...VERDICTS] },
    summary: { type: "string", description: "One or two plain sentences." },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...FINDING_KINDS] },
          file: { type: "string", description: "A path from the diff." },
          line: {
            anyOf: [{ type: "integer" }, { type: "null" }],
            description: "The line in the new file, or null.",
          },
          note: { type: "string", description: "What is wrong and why, in one or two sentences." },
        },
        required: ["kind", "file", "line", "note"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "summary", "findings"],
  additionalProperties: false,
};

export type Report = { verdict: Verdict; summary: string; findings: Finding[] };

/** The reports on the parts of one diff as one: the worst verdict any part got, with that part's summary and findings first. */
export function joinReports(reports: readonly Report[]): Report {
  const worst = [...reports].sort(
    (a, b) => VERDICTS.indexOf(b.verdict) - VERDICTS.indexOf(a.verdict),
  );
  return {
    verdict: worst[0].verdict,
    summary: worst[0].summary,
    findings: worst.flatMap((r) => r.findings).slice(0, MAX_FINDINGS),
  };
}

// The model's answer, held to the shape the check shows: a known verdict, at most five findings of
// a known kind on a file the pull request changed. Anything else is null.
export function parseVerdict(args: unknown, changed: ReadonlySet<string>): Report | null {
  if (!args || typeof args !== "object") return null;
  const raw = args as { verdict?: unknown; summary?: unknown; findings?: unknown };
  const verdict =
    typeof raw.verdict === "string" ? (raw.verdict.trim().toUpperCase() as Verdict) : null;
  if (!verdict || !VERDICTS.includes(verdict)) return null;
  const findings: Finding[] = [];
  for (const f of Array.isArray(raw.findings)
    ? (raw.findings as Array<Record<string, unknown>>)
    : []) {
    const kind = typeof f?.kind === "string" ? (f.kind.trim().toLowerCase() as FindingKind) : null;
    const file = typeof f?.file === "string" ? f.file.trim().replace(/^[ab]\//, "") : "";
    const note = typeof f?.note === "string" ? f.note.trim().slice(0, 600) : "";
    if (!kind || !FINDING_KINDS.includes(kind) || !changed.has(file) || !note) continue;
    const line =
      typeof f.line === "number" && Number.isInteger(f.line) && f.line > 0 ? f.line : null;
    findings.push({ kind, file, line, note });
    if (findings.length === MAX_FINDINGS) break;
  }
  const summary = typeof raw.summary === "string" ? raw.summary.trim().slice(0, 600) : "";
  return { verdict, summary, findings };
}
