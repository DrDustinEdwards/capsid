import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { readSiteConfig } from "../src/ops-sites";
import type { OpsSiteConfig } from "../src/ops-types/sites";
import { previewControl, performControl } from "../src/controls";
import { watchSites } from "../src/site-watch";
import { handlePortalConvergence } from "../src/site-convergence";
import {
  backupSites,
  backupTargetsDigest,
  readSiteBackups,
  runSiteBackups,
} from "../src/site-backup";
import { portalSessionCookie } from "../src/portal-auth";
import type { PortalConvergence } from "../src/ops-types/views";

// Real D1 and KV with every migration applied: the watcher's repair step, its rate limit, and the control refusing what the Worker must never call.
// The site's operator API and health route are a fake fetch; no request leaves the test.

const EMAIL = "admin@example.com";
const TOKEN = "integration-operator-token-0000000000000";
const NOW = new Date("2026-10-10T12:00:00.000Z");
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const HEALTH = "https://dustinedwards.info/health";
const OPERATOR = "https://dustinedwards.info/api/operator";

type Mail = { to: string; from: string; subject: string; text?: string };

// A fresh limiter per env: the real Durable Object keeps its counts across tests and runs on the real clock.
function freshLimiter() {
  const used = new Map<string, number>();
  return {
    idFromName: (name: string) => name,
    get: (key: string) => ({
      peek: async ([rule]: Array<{ limit: number; windowSeconds: number }>) => {
        const count = used.get(key) ?? 0;
        return {
          ok: count < rule.limit,
          used: count,
          limit: rule.limit,
          retryAfterSeconds: rule.windowSeconds,
          window: rule.windowSeconds,
        };
      },
      hit: async ([rule]: Array<{ limit: number; windowSeconds: number }>) => {
        const count = used.get(key) ?? 0;
        if (count < rule.limit) used.set(key, count + 1);
        return {
          ok: count < rule.limit,
          used: Math.min(count + 1, rule.limit),
          limit: rule.limit,
          retryAfterSeconds: rule.windowSeconds,
          window: rule.windowSeconds,
        };
      },
    }),
  };
}

function siteEnv(over: Record<string, unknown> = {}): { env: Env; mails: Mail[] } {
  const mails: Mail[] = [];
  const e = {
    ...(env as unknown as Env),
    RATE_LIMITER: freshLimiter(),
    DUSTINEDWARDS_OPERATOR_TOKEN: TOKEN,
    COOKIE_ENCRYPTION_KEY: "integration-site-repair-key",
    ADMIN_EMAIL: EMAIL,
    EMAIL: { send: async (m: Mail) => void mails.push(m) },
    ALERT_EMAIL: "seat@example.com",
    ALERT_FROM: "capsid@example.com",
    ...over,
  } as unknown as Env;
  return { env: e, mails };
}

function fakeSite(opts: { drift?: string[]; repairs?: boolean } = {}) {
  let drift = opts.drift ?? ["pages-drift"];
  const calls: string[] = [];
  const impl = async (url: string, init: RequestInit = {}) => {
    if (url === HEALTH) {
      calls.push("health");
      return Response.json(
        {
          ok: drift.length === 0,
          checks: [
            { name: "pages-drift", ok: !drift.includes("pages-drift") },
            { name: "media-backup-drift", ok: !drift.includes("media-backup-drift") },
          ],
        },
        { status: drift.length ? 503 : 200 },
      );
    }
    if (url === OPERATOR) {
      const tool = JSON.parse(String(init.body)).tool as string;
      calls.push(tool);
      if (tool === "sync_pages" && opts.repairs !== false)
        drift = drift.filter((d) => d !== "pages-drift");
      if (tool === "refresh_citations") return Response.json({ ok: true, data: { refreshed: 3 } });
      return Response.json({
        ok: true,
        data: {
          expected: 14,
          present: opts.repairs === false ? 12 : 14,
          converged: opts.repairs !== false,
        },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { calls, impl };
}

async function config(): Promise<OpsSiteConfig[]> {
  return (await readSiteConfig(env.DB)).filter((c) => c.namespace === "dustinedwards");
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM audit_log").run();
  await env.DB.prepare("DELETE FROM task_runs").run();
  for (const prefix of ["site-weekly:"]) {
    for (const key of (await env.APP_KV.list({ prefix })).keys) await env.APP_KV.delete(key.name);
  }
});

describe("the watcher's site repairs", () => {
  it("repairs a mapped drift, re-checks, records the call, and raises nothing when it settles", async () => {
    const { env: e, mails } = siteEnv();
    await env.APP_KV.put("site-weekly:dustinedwards:refresh_citations", NOW.toISOString());
    const site = fakeSite();
    const report = await watchSites(e, await config(), "agent:watcher", site.impl, NOW);
    expect(site.calls).toEqual(["health", "sync_pages", "health"]);
    expect(report.findings).toEqual([]);
    expect(report.complete).toBe(true);
    expect(mails).toEqual([]);
    const audit = await env.DB.prepare("SELECT actor, action, params FROM audit_log").all<{
      actor: string;
      action: string;
      params: string;
    }>();
    expect(
      audit.results.map((r) => [
        r.actor,
        r.action,
        JSON.parse(r.params).tool,
        JSON.parse(r.params).via,
      ]),
    ).toEqual([["agent:watcher", "site-repair", "sync_pages", "watcher"]]);
    const runs = await env.DB.prepare("SELECT task, outcome FROM task_runs").all<{
      task: string;
      outcome: string;
    }>();
    expect(runs.results).toEqual([{ task: "site-repair", outcome: "ok" }]);
  });

  it("repairs nothing when a failing check maps to no repair, and opens the incident without a mail of its own", async () => {
    const { env: e, mails } = siteEnv();
    await env.APP_KV.put("site-weekly:dustinedwards:refresh_citations", NOW.toISOString());
    const site = fakeSite({ drift: ["pages-drift", "media-backup-drift"] });
    const first = await watchSites(e, await config(), "agent:watcher", site.impl, NOW);
    expect(site.calls).toEqual(["health"]);
    expect(first.findings.map((f) => f.fingerprint)).toEqual(["site-health-dustinedwards"]);
    expect(first.findings[0].evidence.join(" ")).toMatch(/media-backup-drift maps to no repair/);
    expect(mails, "the push is the alert").toEqual([]);
  });

  it("stops repairing a stuck check at the watcher's limit, keeps the incident open, and says why", async () => {
    const { env: e } = siteEnv();
    await env.APP_KV.put("site-weekly:dustinedwards:refresh_citations", NOW.toISOString());
    const stuck = fakeSite({ repairs: false });
    let last = null as Awaited<ReturnType<typeof watchSites>> | null;
    for (let pass = 0; pass < 6; pass++)
      last = await watchSites(e, await config(), "agent:watcher", stuck.impl, later(pass * 31));
    expect(stuck.calls.filter((c) => c === "sync_pages")).toHaveLength(1);
    expect(last?.findings[0].evidence.join(" ")).toMatch(/limit of 1 per 30 minute\(s\) is spent/);
  });

  it("runs the weekly tool once, and not again an hour later", async () => {
    const { env: e } = siteEnv();
    const site = fakeSite({ drift: [] });
    await watchSites(e, await config(), "agent:watcher", site.impl, NOW);
    await watchSites(e, await config(), "agent:watcher", site.impl, later(60));
    expect(site.calls.filter((c) => c === "refresh_citations")).toHaveLength(1);
  });

  it("reads a site with no operator API too, and a sign-in spike alert under ok: true opens the incident", async () => {
    const { env: e } = siteEnv();
    const plain = (await config()).map((c) => ({ ...c, operator: null }));
    const calls: string[] = [];
    const spike = async (url: string) => {
      calls.push(url);
      return Response.json({
        status: "warn",
        ok: true,
        alerts: ["auth-spike"],
        checks: [
          { name: "db", status: "pass" },
          { name: "auth-spike", status: "warn", alert: true },
        ],
      });
    };
    const report = await watchSites(e, plain, "agent:watcher", spike, NOW);
    expect(calls).toEqual([HEALTH]);
    expect(report.findings.map((f) => [f.fingerprint, f.headline])).toEqual([
      ["site-health-dustinedwards", "dustinedwards.info raised an alert: auth-spike"],
    ]);
    expect(report.findings[0].evidence.join(" ")).toMatch(/failing: auth-spike/);
  });

  it("with the token unset, calls nothing and says so in the incident", async () => {
    const { env: e } = siteEnv({ DUSTINEDWARDS_OPERATOR_TOKEN: undefined });
    await env.APP_KV.put("site-weekly:dustinedwards:refresh_citations", NOW.toISOString());
    const site = fakeSite();
    const report = await watchSites(e, await config(), "agent:watcher", site.impl, NOW);
    expect(site.calls).toEqual(["health"]);
    expect(report.findings[0].evidence.join(" ")).toMatch(
      /DUSTINEDWARDS_OPERATOR_TOKEN is not set/,
    );
  });
});

describe("GET /portal/api/convergence", () => {
  it("reads the operator API and the health route live, maps each check to its repair, and lists the last repair", async () => {
    const { env: e } = siteEnv();
    await env.APP_KV.put("site-weekly:dustinedwards:refresh_citations", NOW.toISOString());
    const site = fakeSite();
    await watchSites(e, await config(), "agent:watcher", site.impl, NOW);
    const status = async (url: string, init?: RequestInit) =>
      url === OPERATOR && JSON.parse(String(init?.body)).tool === "sync_status"
        ? Response.json({
            ok: true,
            data: { headSha: "abc1234", d1Posts: 42, divergences: { known: true, list: [] } },
          })
        : site.impl(url, init);
    const session = (
      await portalSessionCookie({ email: EMAIL }, "integration-site-repair-key", new Date())
    ).split(";")[0];
    const request = new Request("https://capsid.test/portal/api/convergence", {
      headers: { Cookie: session, "Sec-Fetch-Site": "same-origin" },
      redirect: "manual",
    });
    const response = await handlePortalConvergence(request, e, new Date(), status as typeof fetch);
    expect(response.status).toBe(200);
    const body = (await response.json()) as PortalConvergence;
    expect(body.sites.map((s) => s.namespace)).toEqual(["dustinedwards"]);
    const s = body.sites[0];
    expect(s.operator?.secret_set).toBe(true);
    expect(s.status?.fields).toEqual([
      { key: "headSha", value: "abc1234" },
      { key: "d1Posts", value: "42" },
      { key: "divergences", value: "none" },
    ]);
    expect(s.health?.checks.map((c) => [c.name, c.ok, c.repair])).toEqual([
      ["pages-drift", true, "sync_pages"],
      ["media-backup-drift", true, null],
    ]);
    expect(s.recent.map((r) => [r.tool, r.actor, r.converged])).toEqual([
      ["sync_pages", "agent:watcher", true],
    ]);
    expect(Number.isNaN(Date.parse(s.recent[0].at))).toBe(false);
    expect(s.secrets?.state).toBe("none");
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });
});

describe("the site_repair control", () => {
  it("PLANT: refuses run_job and a tool outside the site's list at preview, and a token for either at perform, writing nothing", async () => {
    const { env: e } = siteEnv();
    for (const tool of ["run_job", "save_post", "sync_unlisted"]) {
      const previewed = await previewControl(
        e,
        EMAIL,
        "site_repair",
        { namespace: "dustinedwards", tool },
        NOW,
        "chat",
      );
      expect(previewed.ok, `${tool} was previewed`).toBe(false);
    }
    // A token for a tool the site allows, performed after the site's list dropped it.
    const previewed = await previewControl(
      e,
      EMAIL,
      "site_repair",
      { namespace: "dustinedwards", tool: "sync_pages" },
      NOW,
      "chat",
    );
    expect(previewed.ok).toBe(true);
    const row = await env.DB.prepare(
      "SELECT operator FROM ops_sites WHERE namespace = 'dustinedwards'",
    ).first<{ operator: string }>();
    const narrowed = JSON.parse(row!.operator);
    delete narrowed.repairs["pages-drift"];
    await env.DB.prepare("UPDATE ops_sites SET operator = ?1 WHERE namespace = 'dustinedwards'")
      .bind(JSON.stringify(narrowed))
      .run();
    try {
      const performed = await performControl(
        e,
        EMAIL,
        previewed.ok ? previewed.preview.token : "",
        null,
        NOW,
        "chat",
      );
      expect(performed.ok).toBe(false);
      expect(performed.ok ? "" : performed.refusal).toMatch(
        /sync_pages is not in this site's allowlist/,
      );
      expect(
        (
          await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'site-repair'",
          ).first<{ n: number }>()
        )?.n,
      ).toBe(0);
    } finally {
      await env.DB.prepare("UPDATE ops_sites SET operator = ?1 WHERE namespace = 'dustinedwards'")
        .bind(row!.operator)
        .run();
    }
  });
});

describe("a control that ran and failed", () => {
  it.each([
    [
      "site_repair",
      { namespace: "dustinedwards", tool: "sync_pages" },
      { expected: 14, present: 9, converged: false },
    ],
    [
      "run_job",
      { namespace: "dustinedwards", name: "media-backup" },
      { runs: [{ job: "media-backup", status: "failed", ms: 9, error: "boom" }] },
    ],
  ] as const)(
    "%s is a done action marked failed, so the tool's answer does not refresh the step-up clock",
    // A backup job runs only on a site that sets backup: true.
    async (control, params, data) =>
      withBackupOn(async () => {
        const { env: e } = siteEnv();
        const previewed = await previewControl(e, EMAIL, control, params, NOW, "chat");
        expect(previewed.ok).toBe(true);
        const answers = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValue(Response.json({ ok: true, data }));
        try {
          const performed = await performControl(
            e,
            EMAIL,
            previewed.ok ? previewed.preview.token : "",
            null,
            NOW,
            "chat",
          );
          expect(performed.ok && performed.result.failed).toBe(true);
        } finally {
          answers.mockRestore();
        }
      }),
  );
});

// Turns backup: true on for the one site while `run` runs, and puts its row back after.
async function withBackupOn(run: () => Promise<void>) {
  const row = await env.DB.prepare(
    "SELECT operator FROM ops_sites WHERE namespace = 'dustinedwards'",
  ).first<{ operator: string }>();
  await env.DB.prepare("UPDATE ops_sites SET operator = ?1 WHERE namespace = 'dustinedwards'")
    .bind(JSON.stringify({ ...JSON.parse(row!.operator), backup: true }))
    .run();
  try {
    await run();
  } finally {
    await env.DB.prepare("UPDATE ops_sites SET operator = ?1 WHERE namespace = 'dustinedwards'")
      .bind(row!.operator)
      .run();
  }
}

describe("the backups (check, and back up now)", () => {
  it("backs up only a site with backup: true, records each call once, holds the rate limit, and reads its status live", async () => {
    const { env: e } = siteEnv();
    const tools: string[] = [];
    const impl = async (url: string, init: RequestInit = {}) => {
      if (url !== OPERATOR) throw new Error(`unexpected fetch ${url}`);
      const tool = JSON.parse(String(init.body)).tool as string;
      tools.push(tool);
      return tool === "run_job"
        ? Response.json({
            ok: true,
            data: { runs: [{ job: "media-backup", status: "ok", ms: 40 }] },
          })
        : Response.json({
            ok: true,
            data: {
              last_ok: "2026-10-10T05:00:00.000Z",
              age_hours: 7,
              files: { media: { last_ok: "2026-10-10T05:01:00.000Z", age_hours: 7 } },
            },
          });
    };
    expect(
      await runSiteBackups(e, { actor: EMAIL, via: "chat", targets: undefined }, impl),
    ).toEqual({
      ok: false,
      refusal: expect.stringMatching(/no site sets backup: true/),
    });
    await withBackupOn(async () => {
      // What a click carries from its preview: the digest of the sites the preview listed.
      const targets = await backupTargetsDigest(await backupSites(e));
      const ran = await runSiteBackups(e, { actor: EMAIL, via: "chat", targets }, impl);
      expect(
        ran.ok && ran.runs.map((r) => (r.ran ? [r.namespace, r.line] : [r.namespace, r.refusal])),
      ).toEqual([["dustinedwards", "run_job { backup: true } ran: media-backup ok in 40 ms"]]);
      const again = await runSiteBackups(
        e,
        { namespace: "dustinedwards", actor: EMAIL, via: "chat", targets },
        impl,
      );
      expect(again.ok && again.runs[0].ran).toBe(false);
      expect(tools).toEqual(["run_job"]);
      expect(
        (
          await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'site-backup'",
          ).first<{ n: number }>()
        )?.n,
      ).toBe(1);
      expect(
        (
          await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM task_runs WHERE task = 'site-backup'",
          ).first<{ n: number }>()
        )?.n,
      ).toBe(1);
      const read = await readSiteBackups(e, impl);
      expect(
        read.sites.map((s) => [
          s.namespace,
          s.status?.age_hours,
          s.status?.files?.media?.age_hours,
        ]),
      ).toEqual([["dustinedwards", 7, 7]]);
      expect(JSON.stringify(read)).not.toContain(TOKEN);

      // The control end to end: its preview binds where it would call, and a click after that moved is refused.
      const previewed = await previewControl(
        e,
        EMAIL,
        "site_backup",
        { namespace: "dustinedwards" },
        NOW,
        "portal",
      );
      expect(previewed.ok).toBe(true);
      await env.DB.prepare(
        "UPDATE ops_sites SET operator = json_set(operator, '$.path', '/api/elsewhere') WHERE namespace = 'dustinedwards'",
      ).run();
      const clicked = await performControl(
        e,
        EMAIL,
        previewed.ok ? previewed.preview.token : "",
        null,
        NOW,
        "portal",
      );
      expect(clicked.ok ? "" : clicked.refusal).toMatch(/changed after the preview/);
    });
  });
  it("records a backup whose job failed as failed, though the site answered the call", async () => {
    const { env: e } = siteEnv();
    await withBackupOn(async () => {
      const targets = await backupTargetsDigest(await backupSites(e));
      const ran = await runSiteBackups(e, { actor: EMAIL, via: "chat", targets }, async () =>
        Response.json({
          ok: true,
          data: { runs: [{ job: "d1-dump", status: "failed", ms: 9, error: "boom" }] },
        }),
      );
      expect(ran.ok && ran.runs[0].ran).toBe(true);
      expect(
        await env.DB.prepare(
          "SELECT outcome FROM task_runs WHERE task = 'site-backup' ORDER BY id DESC LIMIT 1",
        ).first(),
      ).toEqual({ outcome: "refused" });
      expect(
        await env.DB.prepare(
          "SELECT json_extract(params, '$.ok') AS ok FROM audit_log WHERE action = 'site-backup' ORDER BY id DESC LIMIT 1",
        ).first(),
      ).toEqual({ ok: 0 });
    });
  });
});
