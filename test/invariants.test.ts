import assert from "node:assert/strict";
import { test } from "node:test";
import { TOOL_GRANTS } from "../src/scope.ts";
import { CAPSID_ADMIN_TOOLS, CAPSID_TOOLS, TOOLS } from "../src/tools/surface.ts";

test("every served tool has a stated requirement, and every entry a served tool", () => {
  const served = [...CAPSID_TOOLS, ...CAPSID_ADMIN_TOOLS].sort();
  assert.deepEqual(Object.keys(TOOL_GRANTS).sort(), served);
  assert.deepEqual(Object.keys(TOOLS).sort(), served);
});
