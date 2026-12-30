import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { readDeployOutcomes } from "../src/deploy-outcomes";

// The deploy-outcome reader against real D1 (migrations/0038) with GitHub stubbed: a rolled-back run is recorded once with where
// production went, its PR and time to restore, and a second pass reads D1, not GitHub.

const A = "a".repeat(40);
const B = "b".repeat(40);
const API = "https://api.github.com/repos/example/capsid";
const calls: string[] = [];
// Which attempt of run 501 GitHub reports; the second one's live gate passes.
let attempt = 1;
const passThrough = globalThis.fetch;

beforeEach(async () => {
  calls.length = 0;
  attempt = 1;
  await env.DB.prepare("DELETE FROM deploy_outcomes").run();
  await env.DB.prepare("INSERT OR IGNORE INTO namespaces (namespace, repos) VALUES (?1, ?2)")
    .bind("capsid", JSON.stringify([{ repo: "example/capsid", label: "primary" }]))
    .run();
  await env.APP_KV.put("gh:token:v3:example/capsid", "test-token");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(API)) return passThrough(input, init);
    const path = url.slice(API.length);
    calls.push(path.split("?")[0]!);
    if (path === "") return Response.json({ default_branch: "master" });
    if (path.startsWith("/actions/runs?")) {
      expect(path).toContain("branch=master&event=push&status=completed");
      return Response.json({
        workflow_runs: [
          {
            id: 501,
            head_sha: A,
            created_at: "2026-10-10T10:00:00Z",
            html_url: "https://github.com/example/capsid/actions/runs/501",
            run_attempt: attempt,
          },
        ],
      });
    }
    if (path === "/actions/runs/501/jobs?per_page=100" && attempt > 1)
      return Response.json({
        jobs: [
          { id: 78, name: "deploy", conclusion: "success" },
          { id: 79, name: "live gate", conclusion: "success", steps: [] },
        ],
      });
    if (path === "/actions/runs/501/jobs?per_page=100") {
      return Response.json({
        jobs: [
          { id: 76, name: "deploy", conclusion: "success", completed_at: "2026-10-10T10:03:00Z" },
          {
            id: 77,
            name: "live gate",
            conclusion: "failure",
            steps: [
              { name: "verify:live", conclusion: "failure" },
              {
                name: "Roll back the deploy this run shipped",
                conclusion: "success",
                completed_at: "2026-10-10T10:05:30Z",
              },
            ],
          },
        ],
      });
    }
    if (path === "/check-runs/77/annotations?per_page=100")
      return Response.json([
        {
          message: `rolled back: was ${A} (this run's commit ${A}), now ${B}. master still points at the bad commit.`,
        },
      ]);
    if (path === `/commits/${A}/pulls`) return Response.json([{ number: 312 }]);
    return new Response("not stubbed", { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = passThrough;
  await env.APP_KV.delete("gh:token:v3:example/capsid");
});

describe("readDeployOutcomes", () => {
  it("records a rolled-back deploy once, with its pull request, and reads it from D1 on the next pass", async () => {
    const first = await readDeployOutcomes(env as unknown as Env, "capsid");
    expect(first).toMatchObject({
      outcome: "rolled_back",
      run_id: 501,
      head_sha: A,
      pr: 312,
      rollback_from: A,
      rollback_to: B,
      restore_seconds: 150,
    });
    const row = await env.DB.prepare(
      "SELECT repo, namespace, run_id, outcome, pr, restore_seconds FROM deploy_outcomes",
    ).first();
    // Time to restore: the deploy job ended 10:03:00, the rollback step 10:05:30.
    expect(row).toEqual({
      repo: "example/capsid",
      namespace: "capsid",
      run_id: 501,
      outcome: "rolled_back",
      pr: 312,
      restore_seconds: 150,
    });
    calls.length = 0;
    const second = await readDeployOutcomes(env as unknown as Env, "capsid");
    expect(second).toMatchObject({ outcome: "rolled_back", run_id: 501 });
    expect(
      calls.filter((c) => c.includes("/jobs") || c.includes("/annotations")),
      "a known run was read from GitHub again",
    ).toEqual([]);
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM deploy_outcomes").first<{ n: number }>())?.n,
    ).toBe(1);
  });

  it("reads a re-run again and replaces the first attempt's outcome", async () => {
    await readDeployOutcomes(env as unknown as Env, "capsid");
    attempt = 2;
    expect(await readDeployOutcomes(env as unknown as Env, "capsid")).toMatchObject({
      outcome: "verified",
      run_id: 501,
    });
    expect(
      await env.DB.prepare("SELECT outcome, run_attempt, rollback_to FROM deploy_outcomes").all(),
    ).toMatchObject({ results: [{ outcome: "verified", run_attempt: 2, rollback_to: null }] });
    calls.length = 0;
    await readDeployOutcomes(env as unknown as Env, "capsid");
    expect(calls.filter((c) => c.includes("/jobs"))).toEqual([]);
  });
});
