import assert from "node:assert/strict";
import { test } from "node:test";
import { daysUntil, dueTone, parseRegistrations } from "../dashboard/src/lib/registrations.ts";

const shown = (s: { rows: ReturnType<typeof parseRegistrations>[number]["rows"] }) =>
  s.rows.map((r) => [r.date, r.cells.map((c) => c.text)]);

const body = `Intro.

## Due

| Due | What to do | Link |
| --- | --- | --- |
| 2027-05-17 | Later | |
| 2027-01-20 (first one) | Sooner | [Site](https://example.com) |

## Accounts

| Where | Login |
| --- | --- |
| Shop | a@example.com |
`;

test("a dated table is sorted soonest first, with a date's note kept", () => {
  const [due, accounts] = parseRegistrations(body);
  assert.equal(due!.dateLabel, "Due");
  assert.deepEqual(shown(due!), [
    ["2027-01-20", ["Sooner", "[Site](https://example.com)", "(first one)"]],
    ["2027-05-17", ["Later"]],
  ]);
  assert.equal(accounts!.dateLabel, null);
  assert.deepEqual(accounts!.rows[0]!.cells, [
    { label: "Where", text: "Shop" },
    { label: "Login", text: "a@example.com" },
  ]);
});

test("days left count whole UTC days", () => {
  const now = Date.parse("2027-01-19T23:00:00Z");
  assert.equal(daysUntil("2027-01-20", now), 1);
  assert.equal(daysUntil("2027-01-18", now), -1);
});

test("overdue is critical, the next 30 days a warning, later nothing", () => {
  const now = Date.parse("2027-01-01T12:00:00Z");
  assert.equal(dueTone("2026-12-31", now), "crit");
  assert.equal(dueTone("2027-01-01", now), "warn");
  assert.equal(dueTone("2027-01-31", now), "warn");
  assert.equal(dueTone("2027-02-01", now), null);
});

test("a row without a date keeps the table dated and sorts last", () => {
  const [due] = parseRegistrations(
    "## Due\n\n| Due | What |\n| --- | --- |\n| soon | Undated |\n| | Blank |\n| 2027-01-20 | Dated |\n",
  );
  assert.equal(due!.dateLabel, "Due");
  assert.deepEqual(shown(due!), [
    ["2027-01-20", ["Dated"]],
    [null, ["soon", "Undated"]],
    [null, ["Blank"]],
  ]);
});
