import { expect, test } from "@playwright/test";

// A failed sign-out must be said: a session left open on a shared screen is the case the button exists for.

const SIGN_OUT_URL = "**/api/sign-out";

test("Sign out posts with the feed's CSRF value and shows the signed-out page", async ({
  page,
}) => {
  const sent: Array<{ method: string; csrf: string | null }> = [];
  await page.route(SIGN_OUT_URL, (route) => {
    const req = route.request();
    sent.push({ method: req.method(), csrf: req.headers()["x-capsid-csrf"] ?? null });
    return route.continue();
  });
  await page.goto("");
  await page.getByRole("button", { name: "Your account" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Signed out" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute("href", "/");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.method).toBe("POST");
  expect(sent[0]?.csrf, "the sign-out carried no CSRF header").toBeTruthy();
});

test("a refused sign-out is said, and the session stays on screen", async ({ page }) => {
  await page.route(SIGN_OUT_URL, (route) =>
    route.fulfill({
      status: 403,
      contentType: "text/plain",
      body: "csrf validation failed: reload Capsid Portal and try again.",
    }),
  );
  await page.goto("");
  await page.getByRole("button", { name: "Your account" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText(/Sign out failed: csrf validation failed/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Signed out" })).toBeHidden();
});

test("a session that ends takes the open drawer and the command menu with it", async ({ page }) => {
  await page.route("**/api/actions/preview", (route) => route.fulfill({ status: 401, body: "" }));
  await page.goto("agents/agent/sample-d-driver");
  await page.locator("dialog.drawer[open]").getByRole("button", { name: "Revoke" }).click();
  await expect(
    page.getByRole("heading", { name: "Your Capsid Portal session ended" }),
  ).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await page.waitForTimeout(500);
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});

for (const [view, path] of [
  ["./", "/api/board"],
  ["sites?tab=deploys", "/api/trends"],
  ["projects", "/api/namespaces"],
] as const)
  test(`PLANT: a page left open rereads ${path} in the background, so the idle hour still ends it`, async ({
    page,
  }) => {
    await page.clock.install();
    await page.goto(view);
    await expect(page.locator("h1")).toBeVisible();
    const marks: Array<string | null> = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.endsWith(path)) marks.push(r.headers()["x-background"] ?? null);
    });
    await expect(async () => {
      await page.clock.runFor(61_000);
      expect(marks.length).toBeGreaterThan(0);
    }).toPass();
    expect(new Set(marks)).toEqual(new Set(["1"]));
  });
