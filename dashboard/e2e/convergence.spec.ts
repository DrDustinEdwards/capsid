import { expect, test } from "@playwright/test";

// A drifted check's Run previews site_repair with that check's tool, and the panel reads the check converged after.

test("Run on a drifted check previews site_repair with its tool, performs it, and the panel reads the check converged", async ({
  page,
}) => {
  await page.goto("sites/sample-b?tab=sync");
  const panel = page.locator('[data-convergence="sample-b"]').locator("xpath=ancestor::section[1]");
  const drifted = panel.locator('tr[data-check="pages-drift"]');
  await expect(drifted).toContainText("drifted");

  await drifted.getByRole("button", { name: "Run" }).click();
  const dialog = page.locator("dialog.confirm");
  await dialog.getByText("Details", { exact: true }).click();
  await expect(dialog.getByText("What changes")).toBeVisible();
  await expect(dialog).toContainText('tool: "sync_pages"');
  await dialog.getByRole("button", { name: "Run sync_pages" }).click();

  await expect(drifted).toContainText("ok");
  await expect(panel.getByText("sync_pages", { exact: true }).last()).toBeVisible();
});
