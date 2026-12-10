import assert from "node:assert/strict";
import { test } from "node:test";
import { mcpCallerKey, mcpRateLimited } from "../src/mcp-handler";
import { fakeD1, fakeEnv } from "./fakes";

const INFO = { name: "capsid-mcp", version: "0" };

test("the admin route is counted apart from /mcp, so a thread fan-out cannot lock the coordinator out", async () => {
  const env = fakeEnv({ DB: fakeD1({}).db });
  const regular = mcpCallerKey("dustin@example.com", false);
  const admin = mcpCallerKey("dustin@example.com", true);
  assert.notEqual(regular, admin);
  let refused: Response | null = null;
  for (let i = 0; i < 1000 && !refused; i++) refused = await mcpRateLimited(env, regular, INFO);
  assert.equal(refused?.status, 429, "the brake no longer stops a runaway loop");
  assert.equal(await mcpRateLimited(env, admin, INFO), null, "the admin route shares the bucket");
  // And the admin route is still braked on its own count.
  let adminRefused: Response | null = null;
  for (let i = 0; i < 1000 && !adminRefused; i++)
    adminRefused = await mcpRateLimited(env, admin, INFO);
  assert.equal(adminRefused?.status, 429);
});
