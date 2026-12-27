import { expect } from "@playwright/test";
import {
  authenticateContext,
  books,
  currentPage,
  openWorkspace,
  seedWorkspace,
  turnForward,
  test,
} from "./browserSupport.ts";

test("Reading position · a manual sync opens the same page in another browser", async ({
  browser,
  page,
}) => {
  const { ref, owner } = await seedWorkspace(page.context());
  await openWorkspace(page, ref);

  const syncedPage = await turnForward(page);

  const synced = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === "/me/reading-position" &&
      response.ok(),
  );
  await page.keyboard.press("Meta+s");
  const syncResponse = await synced;
  // SAFETY: the checked successful sync response returns the requested stored position.
  const stored = (await syncResponse.json()) as { position: { page: number } };
  expect(stored.position.page, "the server stores the page chosen in the first browser").toBe(
    syncedPage,
  );

  const secondContext = await browser.newContext();
  try {
    await authenticateContext(secondContext, "same-member", owner.email);
    const secondPage = await secondContext.newPage();
    const requested = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    await secondPage.route(/\/me\/reading-position\?/u, async (route) => {
      requested.resolve();
      await released.promise;
      await route.continue();
    });
    await secondPage.goto(`/clubs/${ref}`);
    await requested.promise;
    await expect(
      secondPage.locator(books.pdf.ready),
      "sync mode does not open the book before the server position arrives",
    ).toHaveCount(0);
    await expect(secondPage.locator(".loading--reader")).toBeVisible();
    released.resolve();
    await expect(secondPage.locator(books.pdf.ready)).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => currentPage(secondPage), {
        message: "the second browser restores the explicitly synced page",
        timeout: 30_000,
      })
      .toBe(syncedPage);
  } finally {
    await secondContext.close();
  }
});

test("Reading position · Local policy opens immediately without waiting for the server", async ({
  page,
}) => {
  const { ref } = await seedWorkspace(page.context());
  await openWorkspace(page, ref);
  await page.getByTitle("Next page").click();
  await expect.poll(() => currentPage(page)).toBeGreaterThan(1);
  const localPage = await currentPage(page);

  await page.getByTitle("Settings").click();
  const settings = page.getByRole("dialog", { name: "settings" });
  await settings.getByTitle("General settings").click();
  await settings.getByLabel("Opening reading position").click();
  await settings.getByTitle("Local").click();
  await settings.getByLabel("close").click();

  const requested = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  await page.route(/\/me\/reading-position\?/u, async (route) => {
    requested.resolve();
    await released.promise;
    await route.continue();
  });

  await page.reload();
  await requested.promise;
  await expect(
    page.locator(books.pdf.ready),
    "Local policy mounts the reader while the sync lookup is still blocked",
  ).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => currentPage(page), {
      message: "Local policy restores this browser's own page while the server is still blocked",
    })
    .toBe(localPage);
  released.resolve();
});
