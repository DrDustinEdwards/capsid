import assert from "node:assert/strict";
import { test } from "node:test";
import { daysUntil, parseRegistrations } from "../dashboard/src/lib/registrations.ts";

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
  assert.deepEqual(
    due!.rows.map((r) => [r.date, r.cells.map((c) => c.text)]),
    [
      ["2027-01-20", ["Sooner", "[Site](https://example.com)", "(first one)"]],
      ["2027-05-17", ["Later"]],
    ],
  );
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
