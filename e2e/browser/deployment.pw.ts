import { expect, type Page } from "@playwright/test";
import { eventually, test } from "./browserSupport.ts";

// Older releases installed a caching worker at /sw.js. One that fails to retire itself
// strands a returning reader on a stale application shell.

function registrations(page: Page): Promise<number> {
  return page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length);
}

test("Deployment · a returning browser's old service worker retires itself", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".home-card")).toBeVisible();
  expect(await registrations(page), "a fresh load registers no worker").toBe(0);

  await page.evaluate(() => navigator.serviceWorker.register("/sw.js"));

  await eventually
    .poll(() => registrations(page), { message: "the deployed /sw.js unregisters itself" })
    .toBe(0);

  await page.reload();
  await expect(page.locator(".home-card"), "the reloaded page is the current app").toBeVisible();
  expect(await page.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
});
