// The registrations document as data: each "## " heading with a pipe table under it. A table whose
// first column holds any date (YYYY-MM-DD) is shown soonest first, rows without one last.

export interface RegistrationRow {
  date: string | null;
  cells: Array<{ label: string; text: string }>;
}

export interface RegistrationSection {
  title: string;
  dateLabel: string | null;
  rows: RegistrationRow[];
}

const DATE = /^(\d{4}-\d{2}-\d{2})\b\s*(.*)$/;

function cellsOf(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());
}

export function parseRegistrations(body: string): RegistrationSection[] {
  const out: RegistrationSection[] = [];
  for (const block of body.split(/^## /m).slice(1)) {
    const [title = "", ...lines] = block.split("\n");
    const [head, rule, ...rest] = lines.filter((l) => l.trim().startsWith("|")).map(cellsOf);
    if (!head || !rule) continue;
    const dated = rest.some((r) => DATE.test(r[0] ?? ""));
    const rows = rest.map((r) => {
      const found = dated ? DATE.exec(r[0] ?? "") : null;
      const [, date = null, note = ""] = found ?? [];
      return {
        date,
        cells: head
          .map((label, i) => ({ label, text: r[i] ?? "" }))
          .slice(found || (dated && !r[0]) ? 1 : 0)
          .concat(note ? [{ label: "Note", text: note }] : [])
          .filter((c) => c.text !== ""),
      };
    });
    if (dated) rows.sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999"));
    out.push({ title: title.trim(), dateLabel: dated ? head[0]! : null, rows });
  }
  return out;
}

export function daysUntil(date: string, now: number): number {
  return Math.round(
    (Date.parse(date) - Date.parse(new Date(now).toISOString().slice(0, 10))) / 864e5,
  );
}

const SOON_DAYS = 30;

/** How loudly a due date is flagged: overdue, within 30 days, or not at all. */
export function dueTone(date: string, now: number): "crit" | "warn" | null {
  const days = daysUntil(date, now);
  return days < 0 ? "crit" : days <= SOON_DAYS ? "warn" : null;
}
