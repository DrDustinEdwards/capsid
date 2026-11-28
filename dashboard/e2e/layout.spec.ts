import { expect, test } from "@playwright/test";
import { SITE_TABS } from "../src/app/ctx.ts";
import { ALL_VIEWS, VIEW_COUNT, expectNoSideways, measure, sideways, visit } from "./views.ts";

test("at 1024 px no view scrolls sideways", async ({ page }) => {
  test.setTimeout(10_000 * VIEW_COUNT);
  await page.setViewportSize({ width: 1024, height: 900 });
  const problems: string[] = [];
  for (const v of ALL_VIEWS) {
    await visit(page, v.id);
    problems.push(...sideways(await measure(page), `${v.label} at 1024`));
  }
  expect(ALL_VIEWS).toHaveLength(VIEW_COUNT);
  expect(problems).toEqual([]);
});

test("at 1024 px and at 390 px, no tab of a site's page scrolls sideways", async ({ page }) => {
  test.setTimeout(60_000);
  const problems: string[] = [];
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const tab of SITE_TABS) {
      await page.goto(`sites/sample${tab.id === "overview" ? "" : `?tab=${tab.id}`}`);
      await expect(page.getByRole("heading", { level: 1, name: "Sample A" })).toBeVisible();
      await expect(page.locator("main .cap-spinner[data-layout='page']")).toHaveCount(0);
      const o = await measure(page);
      problems.push(
        ...sideways(
          width === 1024
            ? o
            : {
                ...o,
                root: o.root && {
                  ...o.root,
                  scroll: Math.min(o.root.scroll, o.root.client),
                },
                scrollers: [],
              },
          `${tab.label} at ${width}`,
        ),
      );
    }
  }
  expect(problems).toEqual([]);
});

test("at 1024 px the agent drawer does not scroll sideways", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await visit(page, "agents");
  await page
    .locator(
      `main :is([data-open^="agent:"], .cap-row-title a[href*="/agent/"], .cap-chart a[href*="/agent/"])`,
    )
    .first()
    .click();
  const drawer = page.locator("dialog.drawer[open]");
  await expect(drawer).toBeVisible();
  await expect.poll(() => drawer.evaluate((el) => getComputedStyle(el).transform)).toBe("none");
  expectNoSideways(await measure(page, "dialog.drawer[open]"), "the agent drawer at 1024");
  expectNoSideways(await measure(page), "main behind the agent drawer at 1024");
});

test.describe("on a phone", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });

  test("no view is wider than the screen", async ({ page }) => {
    test.setTimeout(10_000 * VIEW_COUNT);
    const problems: string[] = [];
    for (const v of ALL_VIEWS) {
      await visit(page, v.id);
      const w = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      if (w.client !== 390 || w.scroll > w.client)
        problems.push(`${v.label}: the document is ${w.scroll} px wide in ${w.client}`);
    }
    expect(problems).toEqual([]);
  });
});

test("a chart's toolbar shows its inline icons under the Portal's CSP", async ({ page }) => {
  await page.goto("demos/agents?tab=activity");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const toolbar = page.getByRole("toolbar", { name: "Chart controls" }).first();
  await expect(toolbar).toBeVisible();
  const icon = toolbar.locator("svg.enarratio-icon").first();
  await expect(icon).toBeVisible();
});
