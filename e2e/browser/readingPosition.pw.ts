import { expect, type Page } from "@playwright/test";
import { books, currentPage, eventually, openClub, turnForward, test } from "./browserSupport.ts";

/** The page the account holds once this browser's next save has been answered. */
async function savedPage(page: Page): Promise<number> {
  const saved = await page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === "/me/reading-position" &&
      response.ok(),
  );
  // SAFETY: the checked successful save returns the stored position.
  return ((await saved.json()) as { position: { page: number } }).position.page;
}

test("Reading position · a settled page opens in another browser, and reading there never moves this one", async ({
  newReader,
  page,
}) => {
  await page.clock.install();
  const { ref, owner } = await openClub(page);

  const settled = savedPage(page);
  const firstPage = await turnForward(page);
  await page.clock.runFor(5_000);
  expect(await settled, "the account hears where the reader stopped").toBe(firstPage);

  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  await page.clock.runFor(60_000);
  expect(
    requests.filter((path) => path.startsWith("/me/")),
    "a reader who is not moving asks the account for nothing",
  ).toEqual([]);

  const { page: secondPage } = await newReader("same-member", { email: owner.email });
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
  await eventually(secondPage.locator(books.pdf.ready)).toBeVisible();
  await eventually
    .poll(() => currentPage(secondPage), { message: "the second browser opens at the saved page" })
    .toBe(firstPage);

  const manual = savedPage(secondPage);
  const furtherPage = await turnForward(secondPage);
  await secondPage.keyboard.press("Meta+s");
  expect(await manual, "a manual sync saves the page at once").toBe(furtherPage);
  const bookmarked = secondPage.waitForResponse(
    (response) => response.request().method() === "PUT" && response.url().endsWith("/me/bookmarks"),
  );
  await secondPage.getByTitle("Bookmark this location").click();
  await bookmarked;

  const returned = savedPage(page);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await eventually(
    page.getByTitle("Jump to bookmark"),
    "returning to the tab brings the other browser's bookmark",
  ).toBeVisible();
  expect(await returned, "the later place stays the account's").toBe(furtherPage);
  expect(await currentPage(page), "and the open book stays where it was").toBe(firstPage);
});

test("Reading position · Local policy opens immediately without waiting for the server", async ({
  page,
}) => {
  await openClub(page);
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
  await eventually(
    page.locator(books.pdf.ready),
    "Local policy mounts the reader while the sync lookup is still blocked",
  ).toBeVisible();
  await expect
    .poll(() => currentPage(page), {
      message: "Local policy restores this browser's own page while the server is still blocked",
    })
    .toBe(localPage);
  released.resolve();
});
