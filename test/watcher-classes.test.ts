import assert from "node:assert/strict";
import test from "node:test";
import { CLASS_PATTERNS, OWNER_PATTERNS, findingClass } from "../src/watcher-checks.ts";

test("an unclassed fingerprint is an alert", () => {
  assert.equal(findingClass("something-new-entirely"), "alert");
});

test("every OWNERS pattern has a class and every class names an owner", () => {
  assert.deepEqual(CLASS_PATTERNS, OWNER_PATTERNS);
});
