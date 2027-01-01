import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import {
  authenticateContext,
  beginNote,
  books,
  createClub,
  eventually,
  finishUpload,
  openSettings,
  pickUpload,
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
  const file = fileURLToPath(books[kind].file);
  if (first) {
    const card = page.locator(".home-card");
    await card.locator('input[type="file"]').setInputFiles(file);
    await finishUpload(card, books[kind]);
    return;
  }
  await page.getByTitle("switch book").click();
  await page.getByTitle("Add a book").click();
  await finishUpload(await pickUpload(page, file), books[kind]);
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

  const settings = await openSettings(page, "Theme");
  await settings.getByRole("radio", { name: "Dark" }).click();
  await settings.getByRole("tab", { name: "You" }).click();
  await expect(page.locator(".settings-item-head").first()).toHaveCSS(
    "color",
    "rgb(242, 242, 242)",
  );
  await page.keyboard.press("Escape");

  await turnForward(page);

  await selectPdfText(page);
  await page.getByTitle("Highlight this selection").click();
  await expect(page.locator(".bc-highlight").first()).toBeVisible();
  await expect(
    page.locator(".note-passage mark"),
    "a highlight is listed as it looks in the book",
  ).toHaveCount(1);

  const { compose, editor } = await beginNote(page);
  await editor.fill("A smoke-tested reading note.");
  await compose.getByRole("button", { name: "Publish" }).click();
  await eventually(page.getByText("A smoke-tested reading note.", { exact: true })).toBeVisible();
  await expect(page.locator(".note-passage mark"), "and a written note's is not").toHaveCount(1);

  await uploadThroughUi(page, "epub", false);
  await expect(page.locator(".epub-container iframe")).toHaveCount(1);
  await expect(
    page.locator(".reader-title"),
    "the title read from the file names the book",
  ).toHaveText(books.epub.title);
  await turnForward(page);

  await selectEpubText(page);
  await eventually(page.locator(".selection-actions")).toBeVisible();
  await page.locator(".topbar").click({ position: { x: 2, y: 2 } });
  await expect(page.locator(".selection-actions")).toBeHidden();

  await page.goto("/");
  await expect(page).toHaveTitle("Bookclub");
  await assertNoUnexpectedFailures();
});
