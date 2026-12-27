import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import {
  authenticateContext,
  beginNote,
  books,
  createClub,
  selectEpubText,
  selectPdfText,
  turnForward,
  watchForUnexpectedBrowserFailures,
  test,
} from "./browserSupport.ts";

async function uploadThroughUi(
  page: Page,
  kind: keyof typeof books,
  first: boolean,
): Promise<void> {
  if (first) {
    await page.getByTitle("Upload a book or PDF").click();
  } else {
    await page.getByTitle("switch book").click();
    await page.getByTitle("Add a book").click();
  }
  const dialog = page.getByRole("dialog", { name: "add a book" });
  await dialog.locator('input[type="file"]').setInputFiles(fileURLToPath(books[kind].file));
  await expect(dialog.getByRole("heading", { name: "upload info" })).toBeVisible({
    timeout: 30_000,
  });
  await dialog.getByTitle("Upload book").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(books[kind].ready).first()).toBeVisible({ timeout: 30_000 });
}

test("Smoke · common PDF and EPUB reading paths stay free of unexpected errors", async ({
  page,
}) => {
  const assertNoUnexpectedFailures = watchForUnexpectedBrowserFailures(page);
  await authenticateContext(page.context(), "common-paths");
  const { ref } = await createClub(page.context(), "Common Paths Club");

  await page.goto(`/clubs/${ref}`);
  await expect(page).toHaveTitle("Common Paths Club");
  await uploadThroughUi(page, "pdf", true);
  await expect(page.getByRole("heading", { name: "Notes" })).toBeVisible();

  const securityResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/me/passkeys",
  );
  await page.getByRole("button", { name: "settings" }).click();
  expect((await securityResponse).status()).toBe(200);
  await page.getByTitle("Reader settings").click();
  await page.getByRole("radio", { name: "Dark" }).click();
  await page.getByTitle("User settings").click();
  await expect(page.locator(".settings-item-head").first()).toHaveCSS(
    "color",
    "rgb(242, 242, 242)",
  );
  await page.keyboard.press("Escape");

  await turnForward(page);

  await selectPdfText(page);
  await page.getByTitle("Highlight this selection").click();
  await expect(page.locator(".bc-highlight").first()).toBeVisible();

  const { compose, editor } = await beginNote(page);
  await editor.fill("A smoke-tested reading note.");
  await compose.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("A smoke-tested reading note.", { exact: true })).toBeVisible({
    timeout: 30_000,
  });

  await uploadThroughUi(page, "epub", false);
  await expect(page.locator(".epub-container iframe")).toHaveCount(1);
  await expect(
    page.locator(".reader-title"),
    "the title read from the file names the book",
  ).toHaveText(books.epub.title);
  await turnForward(page);

  await selectEpubText(page);
  await expect(page.locator(".selection-actions")).toBeVisible({ timeout: 30_000 });
  await page.locator(".reader-bar").click({ position: { x: 2, y: 2 } });
  await expect(page.locator(".selection-actions")).toBeHidden();

  await page.goto("/");
  await expect(page).toHaveTitle("Bookclub");
  await assertNoUnexpectedFailures();
});
