import { expect } from "@playwright/test";
import { books, currentPage, openClub, rename, test } from "./browserSupport.ts";

test("Workspace · a global toast is rendered exactly once", async ({ page }) => {
  const { ref } = await openClub(page);
  await page.route(`**/groups/${ref}/title`, (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"failed"}' }),
  );

  await rename(page, "club", "A rename that will fail");

  await expect(page.locator(".toast-viewport")).toHaveCount(1);
  await expect(page.locator(".toast").filter({ hasText: "Something went wrong" })).toHaveCount(1);
});

test("Workspace · resize and pane-removal controls preserve a usable layout", async ({ page }) => {
  await openClub(page);

  const split = page.locator(".split");
  const readerPane = split.locator(".split-pane").first();
  const notesPane = split.locator(".split-pane").last();
  const divider = split.locator(".split-divider");
  const splitBox = await split.boundingBox();
  const dividerBox = await divider.boundingBox();
  if (!splitBox || !dividerBox) throw new Error("Workspace split pane has no layout box");

  // The divider is intentionally a zero-width border, so dispatch the press
  // directly and drive the subsequent window-level drag with the real mouse.
  await divider.dispatchEvent("pointerdown", {
    button: 0,
    clientX: dividerBox.x,
    clientY: dividerBox.y + dividerBox.height / 2,
    pointerId: 1,
    pointerType: "mouse",
  });
  await page.mouse.move(splitBox.x + splitBox.width * 0.45, dividerBox.y + dividerBox.height / 2);
  await page.mouse.up();

  await expect
    .poll(async () => {
      const reader = await readerPane.boundingBox();
      const container = await split.boundingBox();
      return reader && container ? reader.width / container.width : null;
    })
    .toBeCloseTo(0.45, 1);
  await expect(readerPane, "dragging keeps the reader available").toHaveAttribute(
    "aria-hidden",
    "false",
  );
  await expect(notesPane, "dragging keeps notes available").toHaveAttribute("aria-hidden", "false");

  await page.keyboard.press("Shift+ArrowLeft");
  await expect(readerPane, "removing the left pane expands notes").toHaveAttribute(
    "aria-hidden",
    "true",
  );
  await expect(page.getByRole("heading", { name: "Notes" })).toBeVisible();

  await page.keyboard.press("Shift+ArrowRight");
  await expect(readerPane, "stepping back restores the reader").toHaveAttribute(
    "aria-hidden",
    "false",
  );
  await expect(notesPane, "stepping back restores notes").toHaveAttribute("aria-hidden", "false");

  await page.keyboard.press("Shift+ArrowRight");
  await expect(notesPane, "removing the right pane expands the reader").toHaveAttribute(
    "aria-hidden",
    "true",
  );
  await expect(page.locator(".pdf-page canvas")).toBeVisible();

  await page.keyboard.press("Shift+ArrowLeft");
  await expect(readerPane, "the split can be restored from reader-only mode").toHaveAttribute(
    "aria-hidden",
    "false",
  );
  await expect(notesPane).toHaveAttribute("aria-hidden", "false");
});

// An EPUB repaginates to its new width, so the same place may land one page number away.
for (const { kind, book, drift } of [
  { kind: "a PDF", book: books.pdf, drift: 0 },
  { kind: "an EPUB", book: books.epub, drift: 1 },
]) {
  test(`Workspace · ${kind} stays open at the reader's page while crossing the mobile breakpoint`, async ({
    page,
  }) => {
    await openClub(page, book);
    const rendition = page.locator(book.ready);

    await page.getByTitle("Next page").click();
    await expect.poll(() => currentPage(page)).toBeGreaterThan(1);
    const readingPage = await currentPage(page);
    const expectSamePlace = async (message: string) => {
      const shown = await currentPage(page);
      expect(shown, "the layout still reports a reading page").not.toBeNull();
      expect(Math.abs(shown! - readingPage!), message).toBeLessThanOrEqual(drift);
    };

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".split"), "the desktop shell is removed on a phone").toHaveCount(0);
    await expect(page.locator(".pager"), "the mobile pager replaces it").toBeVisible();
    await expect(page.getByTitle("Show reader")).toHaveAttribute("aria-pressed", "true");
    await expect(rendition, "the open book remains rendered").toBeVisible();
    await expectSamePlace("the reading page survives the layout change");

    await page.getByTitle("Show notes").click();
    await expect(page.getByTitle("Show notes")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTitle("Note filters")).toBeVisible();
    await page.getByTitle("Show reader").click();
    await expect(rendition).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(page.locator(".split"), "returning to desktop restores both panes").toBeVisible();
    await expect(page.locator(".split-pane")).toHaveCount(2);
    await expect(rendition, "the open book survives desktop restore").toBeVisible();
    // The phone's count of the pages can still be showing until this layout has its own.
    await expect(() => expectSamePlace("desktop restoration keeps the same reading page")).toPass({
      timeout: 15_000,
    });
  });
}
