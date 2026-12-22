// The registrations document as data: each "## " heading with a pipe table under it. A table whose
// first column holds dates (YYYY-MM-DD) is shown soonest first.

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
    const dated = rest.length > 0 && rest.every((r) => DATE.test(r[0] ?? ""));
    const rows = rest.map((r) => {
      const [, date = null, note = ""] = dated ? (DATE.exec(r[0]!) ?? []) : [];
      return {
        date,
        cells: head
          .map((label, i) => ({ label, text: r[i] ?? "" }))
          .slice(dated ? 1 : 0)
          .concat(note ? [{ label: "Note", text: note }] : [])
          .filter((c) => c.text !== ""),
      };
    });
    if (dated) rows.sort((a, b) => a.date!.localeCompare(b.date!));
    out.push({ title: title.trim(), dateLabel: dated ? head[0]! : null, rows });
  }
  return out;
}

export function daysUntil(date: string, now: number): number {
  return Math.round(
    (Date.parse(date) - Date.parse(new Date(now).toISOString().slice(0, 10))) / 864e5,
  );
}
