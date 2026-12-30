import assert from "node:assert/strict";
import { test } from "node:test";
import { assembleBody, narrowWrite } from "../src/write-modes.ts";

test("append, patch and meta refuse a document that does not exist", () => {
  for (const mode of ["append", "patch", "meta"] as const) {
    const r = assembleBody({ mode, exists: false, priorBody: null, find: "a", replace_with: "b" });
    assert.match((r as { error: string }).error, /does not exist/);
  }
});

test("meta preserves an empty body rather than inventing one", () => {
  const r = assembleBody({ exists: true, priorBody: null, mode: "meta" });
  assert.deepEqual(r, { body: "" });
});

test("append normalizes leading and trailing whitespace across repeated appends", () => {
  const once = assembleBody({
    exists: true,
    priorBody: "# Doc\n\nFirst.\n\n\n",
    mode: "append",
    body: "\n\nSecond.\n",
  });
  assert.deepEqual(once, { body: "# Doc\n\nFirst.\n\nSecond.\n" });
  let body = "# Doc\n";
  for (const line of ["One.", "Two.", "Three."]) {
    const r = assembleBody({ exists: true, priorBody: body, mode: "append", body: line });
    body = (r as { body: string }).body;
  }
  assert.equal(body, "# Doc\n\nOne.\n\nTwo.\n\nThree.");
});

test("append to an empty body adds no leading blank lines", () => {
  const r = assembleBody({ exists: true, priorBody: "", mode: "append", body: "\n\nFirst.\n" });
  assert.deepEqual(r, { body: "First.\n" });
  assert.deepEqual(assembleBody({ exists: true, priorBody: "\n\n", mode: "append", body: "x" }), {
    body: "x",
  });
});

test("patch REFUSES a missing, empty, ambiguous or CRLF-missed anchor and writes nothing", () => {
  const cases: Array<[string, string, string, RegExp]> = [
    ["# Doc\n\nFirst section.\n", "Nonexistent.", "x", /anchor not found/],
    ["# Doc\n", "", "x", /non-empty find/],
    ["alpha\nbeta\nalpha\n", "alpha", "gamma", /occurs 2 times/],
    // Overlapping matches are two places a patch could land.
    ["aaa", "aa", "b", /occurs 2 times/],
    ["line one\r\nline two\r\n", "line one\nline two", "x", /CRLF/],
  ];
  for (const [priorBody, find, replace_with, expected] of cases) {
    const r = assembleBody({ exists: true, priorBody, mode: "patch", find, replace_with });
    assert.match((r as { error: string }).error, expected);
    assert.ok(!("body" in r));
  }
});

test("patch replaces only the single occurrence, even when replace_with contains the anchor", () => {
  const r = assembleBody({
    exists: true,
    priorBody: "keep A end",
    mode: "patch",
    find: "A",
    replace_with: "A and more A",
  });
  assert.deepEqual(r, { body: "keep A and more A end" });
});

test("patch treats find and every $ substitution sequence in replace_with literally", () => {
  assert.deepEqual(
    assembleBody({
      exists: true,
      priorBody: "cost is $5.00 (approx)",
      mode: "patch",
      find: "$5.00 (approx)",
      replace_with: "$6.00 (exact)",
    }),
    { body: "cost is $6.00 (exact)" },
  );
  const cases: Array<[string, string]> = [
    ["$&", "$&"],
    ["$`", "$`"],
    ["$'", "$'"],
    ["$$", "$$"],
    ["a $& b $` c $' d $$ e", "a $& b $` c $' d $$ e"],
    ["$1 $2 $<name>", "$1 $2 $<name>"],
  ];
  for (const [replacement, expected] of cases) {
    const result = assembleBody({
      mode: "patch",
      exists: true,
      priorBody: "before ANCHOR after",
      find: "ANCHOR",
      replace_with: replacement,
    });
    assert.deepEqual(
      result,
      { body: `before ${expected} after` },
      `replace_with ${JSON.stringify(replacement)} was rewritten`,
    );
  }
});

test("narrowWrite is where a mode/field mismatch is refused, not assembly", () => {
  const cases: Array<[Parameters<typeof narrowWrite>[0], RegExp]> = [
    [{ mode: "meta", exists: true, priorBody: "x", body: "nope" }, /does not take body/],
    [
      { mode: "append", exists: true, priorBody: "x", body: "a", find: "f" },
      /belong to mode 'patch', not 'append'/,
    ],
    [
      { mode: "patch", exists: true, priorBody: "x", find: "f", replace_with: "r", body: "b" },
      /takes find and replace_with, not body/,
    ],
    [{ mode: "replace", exists: true, priorBody: "x", body: "b" }, /needs both title and body/],
    [
      { mode: "replace", exists: true, priorBody: "x", title: "t", body: "b", find: "f" },
      /belong to mode 'patch', not 'replace'/,
    ],
    [
      { mode: "meta", exists: true, priorBody: "x", find: "a", replace_with: "b" },
      /belong to mode 'patch'/,
    ],
  ];
  for (const [req, expected] of cases) {
    const result = narrowWrite(req);
    assert.ok("error" in result, `${req.mode} accepted an illegal field combination`);
    assert.match(result.error, expected);
  }
});
