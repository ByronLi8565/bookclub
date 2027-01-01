import { expect, type FrameLocator, type Locator, type Page } from "@playwright/test";
import {
  type Book,
  books,
  connectNotes,
  currentPage,
  epubFrame,
  eventually,
  openClub,
  openViewControls,
  openWorkspace,
  paintedHighlights,
  seedWorkspace,
  selectEpubText,
  selectPdfText,
  turnForward,
  test,
} from "./browserSupport.ts";

// The reader inside a real club, against real PDF.js and epub.js. jsdom renders
// neither, so painted highlights, search matches, spreads, pagination, and the
// reader's keyboard all have to be checked here.

async function openBook(page: Page, book: Book): Promise<void> {
  await openClub(page, book);
  await eventually.poll(() => currentPage(page)).not.toBeNull();
}

/** How much of the visible book one page fills. epub.js lays a whole chapter out
 * as one wide document, so a page is one column measured against the part of the
 * book the reader can see. */
function epubPageWidthShare(frame: FrameLocator): Promise<number> {
  return (
    frame
      .locator("body")
      .evaluate((element) => {
        const columnWidth = Number(getComputedStyle(element).columnWidth.replace(/px$/u, ""));
        const visible = window.frameElement?.closest(".epub-container")?.clientWidth ?? 0;
        return Number.isFinite(columnWidth) && visible > 0
          ? Math.round((columnWidth / visible) * 100) / 100
          : 1;
      })
      // A layout change replaces the frame, which then has no page to measure.
      .catch(() => Number.NaN)
  );
}

async function selectText(page: Page, book: Book, passage: number): Promise<void> {
  if (book === books.epub) await selectEpubText(page, passage);
  else await selectPdfText(page);
}

async function stepPdfZoom(page: Page, direction: "in" | "out"): Promise<number> {
  await openViewControls(page);
  const label = page.locator(".font-size");
  const before = await label.textContent();
  await page.getByTitle(`Zoom ${direction}`, { exact: true }).click();
  await expect(label, "every zoom step changes the displayed size").not.toHaveText(before ?? "");
  const displayed = Number((await label.textContent())?.replace("%", ""));
  const scroller = page.locator(".pdf-scroller");
  await expect
    .poll(async () =>
      Number(Number(await scroller.getAttribute("data-rendered-zoom")).toPrecision(4)),
    )
    .toBe(displayed);
  return Number(await scroller.getAttribute("data-rendered-zoom"));
}

/** Every match the search overlay paints must sit on the matching words of the
 * PDF text layer, not merely somewhere on the page. */
function searchHighlightsOnText(page: Page, query: string): Promise<boolean> {
  return page.locator(".pdf-underlines .bc-search").evaluateAll((highlights, needle) => {
    const textRects: DOMRect[] = [];
    for (const span of document.querySelectorAll(".textLayer span")) {
      const node = span.firstChild;
      const text = node?.textContent ?? "";
      if (!node) continue;
      for (let at = text.toLowerCase().indexOf(needle); at >= 0; ) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        textRects.push(range.getBoundingClientRect());
        at = text.toLowerCase().indexOf(needle, at + needle.length);
      }
    }
    return highlights.some((highlight) => {
      const overlay = highlight.getBoundingClientRect();
      return textRects.some(
        (text) =>
          Math.abs(overlay.left - text.left) < 1 &&
          Math.abs(overlay.width - text.width) < 1 &&
          Math.abs(overlay.top - text.top) < 5,
      );
    });
  }, query);
}

for (const book of [books.pdf, books.epub]) {
  const kind = book === books.pdf ? "PDF" : "EPUB";

  test(`Reader · a ${kind} pages back and forth and search walks its matches`, async ({ page }) => {
    await openBook(page, book);
    const first = await currentPage(page);

    if (book === books.pdf) {
      await expect(
        page.getByTitle("Previous page"),
        "the first page offers nothing to turn back to",
      ).toHaveCount(0);
    }
    await turnForward(page);
    await expect(page.getByTitle("Previous page")).toBeVisible();
    await page.getByTitle("Previous page").click();
    await eventually.poll(() => currentPage(page)).toBe(first);

    await page.keyboard.press("Meta+f");
    const find = page.getByRole("textbox", { name: "Find in book" });
    await expect(find).toBeFocused();
    await find.fill("the");
    await find.press("Enter");
    const results = page.getByRole("option");
    await expect.poll(() => results.count(), { timeout: 60_000 }).toBeGreaterThan(3);
    await expect(page.locator(".reader-search-count")).not.toHaveText("0 / 0");
    await expect(results.first().locator("mark"), "each result marks the query").toHaveText(
      /the/iu,
    );
    await results.nth(1).click();
    await expect(results.nth(1)).toHaveAttribute("aria-selected", "true");
    if (book === books.pdf) {
      await eventually
        .poll(() => searchHighlightsOnText(page, "the"), {
          message: "the chosen match is painted over its words on the page",
        })
        .toBe(true);
    }

    await page.keyboard.press("Meta+f");
    await expect(find).toBeFocused();
    await find.press("Enter");
    await expect(results.nth(2), "Enter steps to the following match").toHaveAttribute(
      "aria-selected",
      "true",
    );
    await page.getByLabel("Next match").click();
    await expect(results.nth(3)).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Meta+f");
    await page.keyboard.type("whale");
    await expect(find, "reopening search selects the query, so typing replaces it").toHaveValue(
      "whale",
    );

    await page.keyboard.press("Escape");
    await expect(find).toBeHidden();
  });

  test(`Reader · a ${kind} keeps the match search jumped to marked until Escape or a page turn`, async ({
    page,
  }) => {
    await openBook(page, book);
    const find = page.getByRole("textbox", { name: "Find in book" });
    const mark = page.locator(".reader-surface .bc-search");

    await page.keyboard.press("Meta+f");
    await find.fill("the");
    await find.press("Enter");
    await expect(mark.first()).toBeAttached({ timeout: 60_000 });

    await page.keyboard.press("Escape");
    await expect(find, "the first Escape closes the search bar").toBeHidden();
    await expect(mark.first(), "and leaves the match it found marked").toBeAttached();
    await page.keyboard.press("Escape");
    await expect(mark, "a second Escape lets the mark go").toHaveCount(0);

    await page.keyboard.press("Meta+f");
    await find.press("Enter");
    await expect(mark.first()).toBeAttached({ timeout: 60_000 });
    await page.getByLabel("Close search").click();
    await expect(find).toBeHidden();
    await expect(mark.first(), "closing with the button keeps the mark too").toBeAttached();
    await page.getByTitle("Next page").click();
    await expect(mark, "turning the page moves on from the match").toHaveCount(0);
  });

  test(`Reader · a ${kind} selection can be let go, or kept as a highlight through a spread change`, async ({
    page,
  }) => {
    await openBook(page, book);
    // A PDF cover stands alone, so the highlight must live on a page a spread still shows.
    if (book === books.pdf) await turnForward(page);

    const popup = page.locator(".selection-actions");
    await selectText(page, book, 0);
    await eventually(popup).toBeVisible();
    await page.locator(".topbar").click({ position: { x: 2, y: 2 } });
    await expect(popup, "a press outside the popup lets the selection go").toBeHidden();

    if (book === books.epub) {
      await selectText(page, book, 1);
      await eventually(popup).toBeVisible();
      await (await epubFrame(page)).locator("body").click({ force: true });
      await expect(popup, "a press inside the book dismisses the reader's popup").toBeHidden();
    }

    await selectText(page, book, 2);
    await eventually(popup).toBeVisible();
    await expect(popup.getByTitle("Add a note on this selection")).toBeVisible();
    await popup.getByTitle("Highlight this selection").click();
    await expect(popup, "committing the highlight closes the popup").toBeHidden();
    await eventually.poll(() => paintedHighlights(page)).toBeGreaterThan(0);

    await page.keyboard.press("d");
    if (book === books.pdf) {
      await eventually(page.locator(".pdf-pane"), "d shows two pages side by side").toHaveCount(2);
    } else {
      // The old paint would satisfy the check below, so wait for the new layout.
      const frame = await epubFrame(page);
      await eventually
        .poll(() => epubPageWidthShare(frame), { message: "d shows two pages side by side" })
        .toBeLessThan(0.75);
    }
    await eventually
      .poll(() => paintedHighlights(page), {
        message: "the highlight is repainted in the new spread",
      })
      .toBeGreaterThan(0);
  });
}

test("Reader · the bars hide and come back together, from the keyboard or the handle left behind", async ({
  page,
}) => {
  await openBook(page, books.pdf);
  const bar = page.locator(".topbar");
  const progress = page.getByRole("group", { name: "Progress" });
  await page.keyboard.press("p");
  await expect(progress).toBeVisible();

  await page.keyboard.press("Shift+ArrowUp");
  await expect(bar).toBeHidden();
  await expect(progress).toBeHidden();
  await page.keyboard.press("Shift+ArrowDown");
  await expect(bar).toBeVisible();
  await expect(progress, "the progress bar comes back as it was").toBeVisible();

  await page.keyboard.press("z");
  await expect(bar).toBeHidden();
  await page.getByTitle("Show controls").click();
  await expect(bar).toBeVisible();
});

test("Reader · a fitted PDF grows into the height the bars leave, with even room above and below", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openBook(page, books.pdf);
  for (let turn = 0; turn < 12; turn++) await turnForward(page);
  const text = () =>
    page.evaluate(() => {
      const view = document.querySelector(".pdf-scroller")!.getBoundingClientRect();
      const words = [...document.querySelectorAll(".textLayer span")]
        .map((span) => span.getBoundingClientRect())
        .filter(({ width }) => width > 0);
      const top = Math.min(...words.map((rect) => rect.top)) - view.top;
      const bottom = view.bottom - Math.max(...words.map((rect) => rect.bottom));
      return { height: view.height - top - bottom, uneven: Math.abs(top - bottom) };
    });
  await expect(page.locator(".textLayer span").first()).toBeVisible();
  const before = await text();
  expect(before.uneven).toBeLessThan(16);
  await page.keyboard.press("z");
  await eventually.poll(async () => (await text()).height).toBeGreaterThan(before.height + 30);
  expect((await text()).uneven).toBeLessThan(16);
});

test("Reader · the progress bar opens from its handle and goes to pages, chapters, notes and bookmarks", async ({
  page,
}) => {
  await openBook(page, books.pdf);
  const progress = page.getByRole("group", { name: "Progress" });
  const field = progress.getByRole("textbox", { name: "Page" });
  const places = page.getByRole("navigation", { name: "Places in this book" });
  await expect(progress, "a book opens without it").toHaveCount(0);

  await page.getByTitle("Show progress bar").click();
  await field.fill("200");
  await field.press("Enter");
  await eventually.poll(() => currentPage(page)).toBe(200);
  await page.getByTitle("Bookmark this location").click();
  await selectPdfText(page);
  await page.getByTitle("Highlight this selection").click();

  await progress.getByRole("slider", { name: "Place in book" }).press("ArrowRight");
  await eventually.poll(() => currentPage(page)).toBe(201);
  await progress.getByTitle("Previous page").click();
  await eventually.poll(() => currentPage(page)).toBe(200);

  await progress.getByTitle("Contents, bookmarks and notes").click();
  await eventually(places.getByRole("button", { name: /The carpet-bag 13/u })).toBeVisible();
  await places.getByRole("button", { name: /The carpet-bag 13/u }).click();
  await eventually.poll(() => currentPage(page)).toBe(13);
  await expect(places, "choosing a place closes the list").toHaveCount(0);

  await progress.getByTitle("Contents, bookmarks and notes").click();
  await places.getByRole("button", { name: "Red 200" }).click();
  await eventually.poll(() => currentPage(page)).toBe(200);
  await turnForward(page);
  await page.getByTitle(/^Page 200: /u).click();
  await eventually
    .poll(() => currentPage(page), { message: "a note's mark on the line" })
    .toBe(200);

  await page.keyboard.press("p");
  await expect(progress).toHaveCount(0);
  const { prefs } = await (await page.context().request.get("/me/prefs")).json();
  await page
    .context()
    .request.put("/me/prefs", {
      data: { prefs: { ...prefs, reader: { ...prefs.reader, showProgress: true } } },
    });
  await page.reload();
  await eventually(progress, "the preference decides how a book opens").toBeVisible();
});

test("Reader · an EPUB's progress bar goes to a counted page and a chapter", async ({ page }) => {
  await openBook(page, books.epub);
  await page.keyboard.press("p");
  const progress = page.getByRole("group", { name: "Progress" });
  const field = progress.getByRole("textbox", { name: "Page" });
  await eventually(field).toBeEnabled();
  // Showing the bar resizes the page, and the pages are counted again for that.
  await expect(async () => {
    await field.fill("120");
    await field.press("Enter");
    await expect.poll(() => currentPage(page), { timeout: 2000 }).toBe(120);
  }).toPass();

  await progress.getByTitle("Contents, bookmarks and notes").click();
  const places = page.getByRole("navigation", { name: "Places in this book" });
  const chapter = places.locator(".place").last();
  await chapter.click();
  await expect(places).toHaveCount(0);
  // A count still under way renumbers the list and the page, so they are read together.
  await expect(async () => {
    await progress.getByTitle("Contents, bookmarks and notes").click();
    const shown = Number(await chapter.locator("span").last().textContent());
    await progress.getByTitle("Contents, bookmarks and notes").click();
    expect(await currentPage(page)).toBe(shown);
  }).toPass();
});

test("Reader · with every bookmark in use, asking for another says so and offers the five", async ({
  page,
}) => {
  await openBook(page, books.pdf);
  for (let count = 0; count < 5; count++) {
    await page.getByTitle("Bookmark this location").click();
    await eventually(page.getByTitle(/^Edit \w+ bookmark$/u)).toBeVisible();
    await turnForward(page);
  }
  await page.getByTitle("Bookmark this location").click();
  await expect(page.getByRole("alert")).toHaveText("All five bookmarks are in use.");
  await page.getByRole("button", { name: /^Red \d+$/u }).click();
  await eventually(page.getByTitle("Edit red bookmark")).toBeVisible();
});

test("Reader · PDF marks stay on their words at any size, and pressing one finds its note", async ({
  page,
}) => {
  await openBook(page, books.pdf);
  await turnForward(page);
  await turnForward(page);
  await selectPdfText(page);
  await eventually(page.locator(".selection-actions")).toBeVisible();
  await page.getByTitle("Highlight this selection").click();
  const highlight = page.locator(".bc-highlight").first();
  await eventually(highlight).toBeVisible();

  /** How far below its words the mark sits, against the height of the words. */
  const sag = () =>
    page.evaluate(() => {
      const mark = document.querySelector(".bc-highlight")!.getBoundingClientRect();
      const words = [...document.querySelectorAll(".textLayer span")]
        .map((span) => span.getBoundingClientRect())
        .filter(({ left, right }) => left <= mark.left + 1 && right >= mark.right - 1)
        .toSorted((a, b) => Math.abs(a.top - mark.top) - Math.abs(b.top - mark.top))[0]!;
      return (mark.top - words.top) / words.height;
    });
  await eventually(page.locator(".textLayer span").first()).toBeVisible();
  const atFit = await sag();
  for (let step = 0; step < 24; step++) await stepPdfZoom(page, "out");
  await eventually(page.locator(".textLayer span").first()).toBeAttached();
  await eventually
    .poll(sag, { message: "zoomed out, the mark has not slipped" })
    .toBeLessThan(atFit + 0.1);

  await page.keyboard.press("Escape");
  await page.keyboard.press("f");
  await eventually(page.locator(".textLayer span").first()).toBeVisible();
  await expect(async () => {
    const box = (await highlight.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator('.note-panel [aria-current="true"]')).toBeVisible({ timeout: 1000 });
  }).toPass();
});

test("Reader · a selection's actions leave the line read next in sight", async ({ page }) => {
  await openBook(page, books.pdf);
  for (let turn = 0; turn < 12; turn++) await turnForward(page);
  await eventually(page.locator(".textLayer span").nth(20)).toBeVisible();
  const selected = await page.evaluate(() => {
    const text = document.querySelectorAll(".textLayer span")[20]!;
    getSelection()!.selectAllChildren(text);
    return text.getBoundingClientRect().bottom;
  });
  const popup = page.locator(".selection-actions");
  await eventually(popup).toBeVisible();
  const { y, height } = (await popup.boundingBox())!;
  expect(y + height).toBeLessThanOrEqual(selected);
});

test("Reader · an EPUB answers reader keys from inside the book and steps text size by two points", async ({
  page,
}) => {
  await openBook(page, books.epub);
  const frame = await epubFrame(page);
  const body = frame.locator("body");
  const pageWidthShare = () => epubPageWidthShare(frame);

  const before = await currentPage(page);
  await body.press("ArrowRight");
  await eventually.poll(() => currentPage(page)).not.toBe(before);

  // A click gives the keyboard to the book's frame, where WebKit runs no listener.
  const focused = () => page.evaluate(() => document.activeElement?.tagName);
  const { x, y } = (await page.locator(".epub-container").boundingBox())!;
  await page.mouse.click(x + 60, y + 60);
  await eventually.poll(focused, { message: "a click hands the keyboard back" }).toBe("BODY");
  const clicked = await currentPage(page);
  await page.keyboard.press("ArrowRight");
  await eventually.poll(() => currentPage(page)).not.toBe(clicked);

  await expect
    .poll(pageWidthShare, { message: "a book opens on the default one-page layout" })
    .toBeGreaterThan(0.75);
  // A spread change replaces the content document, so the keyboard has to
  // follow each replacement rather than the one the rendition first opened.
  await body.press("d");
  await eventually
    .poll(pageWidthShare, { message: "d shows two pages side by side" })
    .toBeLessThan(0.75);
  await body.press("d");
  await eventually.poll(pageWidthShare).toBeGreaterThan(0.75);

  const paragraphSize = () =>
    frame
      .locator("p")
      .first()
      .evaluate((paragraph) => Number(getComputedStyle(paragraph).fontSize.replace(/px$/u, "")));
  await openViewControls(page);
  await expect(page.locator(".font-size")).toHaveText("16 pt");
  const atSixteen = await paragraphSize();
  await page.getByTitle("Increase text size").click();
  await expect(page.locator(".font-size")).toHaveText("18 pt");
  await expect
    .poll(paragraphSize, { message: "the book's own text grows in proportion" })
    .toBeCloseTo(atSixteen * (18 / 16), 1);
});

/** The page total the reader shows, e.g. 12 in "3 / 12". */
function totalPages(page: Page): Promise<number | null> {
  return page.locator(".page-count").evaluate((element) => {
    const match = element.textContent?.match(/\d+\s*\/\s*(\d+)/u);
    return match ? Number(match[1]) : null;
  });
}

/** How far the painted highlight sits from the words it marks, in pixels.
 * epub.js lays its marks over the book's iframe in the page, so the words'
 * position inside the content document is offset by the iframe's own. */
function highlightDrift(page: Page, passage: string): Promise<number | null> {
  return page
    .locator(books.epub.ready)
    .first()
    .evaluate((frame, text) => {
      // SAFETY: the locator matches the reader's book <iframe> and nothing else.
      const content = (frame as HTMLIFrameElement).contentDocument;
      const marks = [...document.querySelectorAll(".bc-highlight")].map((mark) =>
        mark.getBoundingClientRect(),
      );
      if (!content || marks.length === 0) return null;
      const walker = content.createTreeWalker(content.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.textContent?.indexOf(text) ?? -1;
        if (at < 0) continue;
        const range = content.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + text.length);
        const words = range.getBoundingClientRect();
        const offset = frame.getBoundingClientRect();
        const top = Math.min(...marks.map((mark) => mark.top));
        const left = Math.min(...marks.map((mark) => mark.left));
        return Math.round(
          Math.hypot(top - (offset.top + words.top), left - (offset.left + words.left)),
        );
      }
      return null;
    }, passage);
}

/** A search match, found again by the paragraph it sits in: epub.js rebuilds
 * the book's iframe when the reader resizes, so no node outlives a reflow. */
interface EpubTextPoint {
  paragraph: string;
  at: number;
}

/** The words under the painted search match, and how far through the spread on
 * screen they sit: columns left to right, each top to bottom. */
function paintedSearchMatch(
  page: Page,
  query: string,
): Promise<{ point: EpubTextPoint; depth: number } | null> {
  return page
    .locator(books.epub.ready)
    .first()
    .evaluate((frame, needle) => {
      // SAFETY: the locator matches the reader's book <iframe> and nothing else.
      const content = (frame as HTMLIFrameElement).contentDocument;
      const mark = document.querySelector(".reader-surface .bc-search rect");
      const stage = document.querySelector(".reader-surface .epub-container");
      if (!content || !mark || !stage) return null;
      const box = mark.getBoundingClientRect();
      const offset = frame.getBoundingClientRect();
      const caret = content.caretRangeFromPoint(
        box.left - offset.left + 1,
        box.top - offset.top + box.height / 2,
      );
      const paragraph = caret?.startContainer.textContent ?? "";
      const at = paragraph.toLowerCase().lastIndexOf(needle, caret?.startOffset ?? 0);
      if (at < 0) return null;
      const view = stage.getBoundingClientRect();
      const columns = Math.max(1, Math.round(view.width / (view.height * 0.75)));
      const column = Math.min(
        columns - 1,
        Math.floor(((box.left - view.left) / view.width) * columns),
      );
      return {
        point: { paragraph, at },
        depth: (column + (box.top - view.top) / view.height) / columns,
      };
    }, query.toLowerCase());
}

/** Where the given words sit relative to the spread on screen. */
function placeOfWords(
  page: Page,
  point: EpubTextPoint,
  length: number,
): Promise<"on screen" | "off screen" | "not laid out"> {
  return page
    .locator(books.epub.ready)
    .first()
    .evaluate(
      (frame, { paragraph, at, span }) => {
        // SAFETY: the locator matches the reader's book <iframe> and nothing else.
        const content = (frame as HTMLIFrameElement).contentDocument;
        const stage = document.querySelector(".reader-surface .epub-container");
        if (!content || !stage) return "not laid out";
        const walker = content.createTreeWalker(content.body, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && node.textContent !== paragraph) node = walker.nextNode();
        if (!node) return "not laid out";
        const range = content.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + span);
        const words = range.getBoundingClientRect();
        const offset = frame.getBoundingClientRect();
        const view = stage.getBoundingClientRect();
        const inside =
          offset.left + words.left >= view.left - 1 &&
          offset.left + words.right <= view.right + 1 &&
          offset.top + words.top >= view.top - 1 &&
          offset.top + words.bottom <= view.bottom + 1;
        return inside ? "on screen" : "off screen";
      },
      { ...point, span: length },
    );
}

test("Reader · closing an EPUB search keeps the match it jumped to on screen as the text reflows", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const query = "Dorian";
  await openBook(page, books.epub);
  await page.keyboard.press("Meta+f");
  const find = page.getByRole("textbox", { name: "Find in book" });
  await find.fill(query);
  await find.press("Enter");
  const results = page.getByRole("option");
  await expect.poll(() => results.count(), { timeout: 60_000 }).toBeGreaterThan(20);

  // The match most likely to be pushed onto the next page is the one nearest
  // the end of the spread, so walk the first results and keep the deepest.
  const mark = page.locator(".reader-surface .bc-search");
  let deepest: { index: number; point: EpubTextPoint; depth: number } | null = null;
  for (let index = 0; index < 20; index++) {
    const previous = index === 0 ? null : await mark.getAttribute("data-epubcfi");
    await results.nth(index).click();
    await expect(results.nth(index)).toHaveAttribute("aria-selected", "true");
    await eventually.poll(() => mark.getAttribute("data-epubcfi")).not.toBe(previous);
    // A match on a title page epub.js lays out off the page is no candidate.
    const found = await paintedSearchMatch(page, query);
    if (found && found.depth > (deepest?.depth ?? -1)) deepest = { index, ...found };
  }
  if (!deepest) throw new Error("No search match landed on a readable page");
  await results.nth(deepest.index).click();
  const jumpedTo = deepest.point;
  await expect.poll(() => placeOfWords(page, jumpedTo, query.length)).toBe("on screen");

  const pagesWithSearchOpen = await totalPages(page);
  await page.keyboard.press("Escape");
  await expect(find).toBeHidden();
  await eventually
    .poll(() => totalPages(page), {
      message: "the reader grows into the space search gave up and lays its text out again",
    })
    .toBeLessThan(pagesWithSearchOpen ?? 0);
  await expect
    .poll(() => placeOfWords(page, jumpedTo, query.length), {
      message: "the words search jumped to are still on the page after the reflow",
      timeout: 10_000,
    })
    .toBe("on screen");
});

test("Reader · an EPUB highlight and page count follow the text through text-size and window changes", async ({
  page,
}) => {
  await openBook(page, books.epub);
  await eventually
    .poll(async () => (await currentPage(page)) ?? Infinity, {
      message: "titles hidden far off the page before the first chapter are not pages",
    })
    .toBeLessThan(15);
  await selectEpubText(page, 2);
  const passage = await (
    await epubFrame(page)
  )
    .locator("body")
    .evaluate(() => window.getSelection()?.toString().trim() ?? "");
  await page.locator(".selection-actions").getByTitle("Highlight this selection").click();
  await eventually.poll(() => highlightDrift(page, passage)).toBeLessThanOrEqual(4);

  const atSixteen = await totalPages(page);
  await openViewControls(page);
  await page.getByTitle("Increase text size").click();
  await page.getByTitle("Increase text size").click();
  await expect(page.locator(".font-size")).toHaveText("20 pt");
  await eventually
    .poll(() => totalPages(page), { message: "larger text is counted again at the new size" })
    .toBeGreaterThan(atSixteen ?? 0);
  await eventually
    .poll(() => highlightDrift(page, passage), {
      message: "the highlight is redrawn on its words after the text reflows",
    })
    .toBeLessThanOrEqual(4);

  const atFullWidth = await totalPages(page);
  await page.setViewportSize({ width: 900, height: 900 });
  await eventually
    .poll(() => totalPages(page), { message: "a narrower reader is counted again" })
    .toBeGreaterThan(atFullWidth ?? 0);
  await eventually
    .poll(() => highlightDrift(page, passage), {
      message: "the highlight follows its words through a resize",
    })
    .toBeLessThanOrEqual(4);
});

test("Reader · an EPUB stays inside the reader as the window narrows, in one- and two-page layouts", async ({
  page,
}) => {
  await openBook(page, books.epub);
  const frame = await epubFrame(page);
  const surface = page.locator(".reader-surface");
  const book = surface.locator(".epub-container");
  const overflow = async (): Promise<number | null> => {
    const [surfaceBox, bookBox] = await Promise.all([surface.boundingBox(), book.boundingBox()]);
    if (!surfaceBox || !bookBox) return null;
    const left = Math.max(0, surfaceBox.x - bookBox.x);
    const right = Math.max(0, bookBox.x + bookBox.width - (surfaceBox.x + surfaceBox.width));
    return Math.round(left + right);
  };

  // At 860px the page is too narrow for two columns, so the two-page setting still shows one.
  for (const { width, whenTwoPage } of [
    { width: 1100, whenTwoPage: "spread" },
    { width: 860, whenTwoPage: "single page" },
  ]) {
    await page.setViewportSize({ width, height: 900 });
    for (const layout of ["single page", whenTwoPage]) {
      await eventually
        .poll(async () => ((await epubPageWidthShare(frame)) < 0.75 ? "spread" : "single page"), {
          message: `the ${width}px reader shows a ${layout}`,
        })
        .toBe(layout);
      await expect
        .poll(overflow, { message: `a ${width}px ${layout} stays inside the reader` })
        .toBeLessThanOrEqual(1);
      await page.keyboard.press("d");
    }
  }
});

test("Reader · PDF fit and zoom hold across page turns, and a turn starts at the left edge", async ({
  page,
}) => {
  await openBook(page, books.pdf);
  const scroller = page.locator(".pdf-scroller");
  const zoom = page.locator(".font-size");
  /** How far the view is from resting on its text: just above it, or around it if it is short. */
  const distanceFromFit = () =>
    page.evaluate(() => {
      const viewport = document.querySelector<HTMLElement>(".pdf-scroller");
      const spans = [...document.querySelectorAll<HTMLElement>(".textLayer span")];
      if (!viewport || spans.length === 0) return Infinity;
      const viewportTop = viewport.getBoundingClientRect().top;
      const textTop = Math.min(...spans.map((span) => span.getBoundingClientRect().top));
      const textBottom = Math.max(...spans.map((span) => span.getBoundingClientRect().bottom));
      const room = Math.max(24, (viewport.clientHeight - (textBottom - textTop)) / 2);
      const expected = Math.min(
        viewport.scrollHeight - viewport.clientHeight,
        Math.max(0, viewport.scrollTop + textTop - viewportTop - room),
      );
      return Math.round(Math.abs(viewport.scrollTop - expected));
    });
  const scrollToBottom = () =>
    scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop;
    });

  await eventually(page.locator(".textLayer span").first()).toBeVisible();
  await eventually
    .poll(distanceFromFit, { message: "a newly opened PDF starts fitted" })
    .toBeLessThanOrEqual(10);
  const displaced = await scrollToBottom();
  expect(displaced, "the fitted page is taller than the viewport").toBeGreaterThan(0);
  await page.keyboard.press("f");
  await eventually
    .poll(() => scroller.evaluate((element) => element.scrollTop))
    .toBeLessThan(displaced);

  await turnForward(page);
  await eventually
    .poll(distanceFromFit, { message: "fit is a mode: the next page lands at its own text top" })
    .toBeLessThanOrEqual(10);

  await openViewControls(page);
  for (let step = 0; step < 20; step++) {
    const previous = (await zoom.textContent()) ?? "";
    await page.getByTitle("Zoom in").click();
    await expect(zoom, "zooming in leaves fit mode").not.toHaveText(previous);
  }
  const manualZoom = await zoom.textContent();
  await eventually
    .poll(() => scroller.evaluate((element) => element.scrollWidth - element.clientWidth), {
      message: "the zoomed page is wider than the reader",
    })
    .toBeGreaterThan(100);
  await scroller.evaluate((element) => {
    element.scrollLeft = 100;
    element.scrollTop = element.scrollHeight;
  });

  await turnForward(page);
  await openViewControls(page);
  await expect(zoom, "a manual zoom holds across a page turn").toHaveText(manualZoom ?? "");
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollLeft), {
      message: "the new page does not inherit the old page's horizontal pan",
    })
    .toBe(0);
});

test("Reader · PDF zoom takes small steps beyond the old limits and keeps the reading position", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openBook(page, books.pdf);
  const scroller = page.locator(".pdf-scroller");
  const canvas = page.locator(".pdf-pane canvas").first();
  const firstPage = await currentPage(page);
  let zoom = Number(await scroller.getAttribute("data-rendered-zoom"));
  const initial = zoom;
  zoom = await stepPdfZoom(page, "in");
  expect(zoom - initial, "a click makes a fine adjustment instead of a 25-point jump").toBeLessThan(
    10,
  );

  while (zoom >= 40) zoom = await stepPdfZoom(page, "out");
  expect(await canvas.evaluate((element) => element.getBoundingClientRect().width)).toBeLessThan(
    await scroller.evaluate((element) => element.clientWidth / 2),
  );
  const smaller = await stepPdfZoom(page, "out");
  expect(smaller, "zoom keeps shrinking below the former 50% floor").toBeLessThan(zoom);
  zoom = smaller;

  while (zoom <= 800) zoom = await stepPdfZoom(page, "in");
  expect(await canvas.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(
    await scroller.evaluate((element) => element.clientWidth * 8),
  );
  expect(
    await canvas.evaluate((element: HTMLCanvasElement) => {
      const context = element.getContext("2d");
      if (!context) return false;
      const pixels = context.getImageData(0, 0, element.width, element.height).data;
      for (let at = 4; at < pixels.length; at += 4) {
        if (
          pixels[at] !== pixels[0] ||
          pixels[at + 1] !== pixels[1] ||
          pixels[at + 2] !== pixels[2]
        )
          return true;
      }
      return false;
    }),
    "large zooms still paint the PDF content instead of a blank canvas",
  ).toBe(true);

  await scroller.evaluate((element) => element.scrollTo({ left: 300, top: 600 }));
  const readingPoint = () =>
    scroller.evaluate((element) => {
      const spread = element.querySelector<HTMLElement>(".pdf-page");
      return {
        x: element.scrollLeft / (spread?.getBoundingClientRect().width ?? 1),
        y: element.scrollTop / (spread?.getBoundingClientRect().height ?? 1),
      };
    });
  const before = await readingPoint();
  expect(before.x).toBeGreaterThan(0);
  expect(before.y).toBeGreaterThan(0);
  await stepPdfZoom(page, "in");
  const after = await readingPoint();
  expect(after.x, "horizontal panning stays on the same part of the page").toBeCloseTo(before.x, 3);
  expect(after.y, "vertical scrolling stays on the same passage").toBeCloseTo(before.y, 3);
  expect(await currentPage(page), "zooming does not turn the page").toBe(firstPage);
});

test("Reader · jumping to a highlight on the right-hand page scrolls to it, and only when it is out of view", async ({
  page,
}) => {
  await page.setViewportSize({ width: 2600, height: 900 });
  const { group, sourceId, ref } = await seedWorkspace(page.context());
  const rightHandPage = 5;
  const notes = await connectNotes(page.context(), group.groupId);
  await notes.addNote(sourceId, "on the facing page", [
    {
      id: "facing-passage",
      sourceId,
      anchor: {
        kind: "pdf-text",
        page: rightHandPage,
        rects: [{ x: 0.3, y: 0.75, width: 0.2, height: 0.02 }],
      },
      quote: { type: "TextQuoteSelector", exact: "a facing passage", prefix: "", suffix: "" },
      createdAt: new Date().toISOString(),
    },
  ]);
  notes.close();
  await openWorkspace(page, ref);

  const jump = page.getByTitle("Jump to highlight");
  const highlight = page.locator(".bc-highlight");
  await jump.click();
  await expect.poll(() => currentPage(page)).toBe(rightHandPage);
  await page.keyboard.press("d");
  await eventually(page.locator(".pdf-pane"), "both pages are on screen").toHaveCount(2);
  await expect.poll(() => currentPage(page)).toBe(rightHandPage - 1);

  for (let step = 0; step < 12; step++) await stepPdfZoom(page, "in");
  const scroller = page.locator(".pdf-scroller");
  const place = () => scroller.evaluate(({ scrollLeft, scrollTop }) => [scrollLeft, scrollTop]);
  await scroller.evaluate((element) => element.scrollTo(0, 0));
  await expect(highlight).not.toBeInViewport();

  await jump.click();
  await expect(highlight, "the passage is brought into view").toBeInViewport({ ratio: 0.95 });
  expect(await currentPage(page)).toBe(rightHandPage - 1);

  await scroller.evaluate((element) => element.scrollBy(10, 20));
  const reading = await place();
  await jump.click();
  // A jump on the spread already shown scrolls before the next paint.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  expect(await place(), "a passage already in view leaves the reader where they were").toEqual(
    reading,
  );
});

test("Reader · reopening a PDF shows the last rendered page while the book downloads", async ({
  page,
}) => {
  const { ref } = await openClub(page);
  await turnForward(page);
  await eventually(page.locator(".pdf-scroller")).toHaveAttribute(
    "data-snapshot-status",
    "persisted",
  );

  const { promise: bookHeld, resolve: releaseBook } = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === `/groups/${ref}/book`,
    async (route) => {
      if (route.request().method() === "GET") await bookHeld;
      await route.continue();
    },
  );
  await page.reload();
  await eventually(
    page.locator(".reader-snapshot img"),
    "the remembered page is on screen before the book's bytes arrive",
  ).toBeVisible();
  releaseBook();
  await eventually(page.locator(books.pdf.ready)).toBeVisible();
  await expect(page.locator(".reader-snapshot img")).toHaveCount(0);
});

/** WebKit has no Touch constructor and Playwright's touchscreen only taps, so a
 * swipe is plain Events carrying touch-shaped objects, dispatched in one turn. */
async function swipe(target: Locator, direction: "left" | "right" | "up" | "down"): Promise<void> {
  await target.evaluate((element, dir) => {
    const travel = 160;
    const rect = element.getBoundingClientRect();
    const startX = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;
    const stepX = dir === "left" ? -1 : dir === "right" ? 1 : 0;
    const stepY = dir === "up" ? -1 : dir === "down" ? 1 : 0;
    const fire = (type: string, x: number, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const touches = [{ clientX: x, clientY: y, target: element }];
      // A lifted finger leaves no live touches but reports where it ended.
      const lifted = type === "touchend";
      Object.defineProperty(event, "touches", { value: lifted ? [] : touches });
      Object.defineProperty(event, "targetTouches", { value: lifted ? [] : touches });
      Object.defineProperty(event, "changedTouches", { value: touches });
      element.dispatchEvent(event);
    };
    fire("touchstart", startX, startY);
    for (let step = 1; step <= 8; step++) {
      fire("touchmove", startX + (stepX * travel * step) / 8, startY + (stepY * travel * step) / 8);
    }
    fire("touchend", startX + stepX * travel, startY + stepY * travel);
  }, direction);
}

test("Reader · on a phone, the words fill the page, swipes turn it, and a tap hides the bars @mobile", async ({
  page,
}) => {
  await openBook(page, books.pdf);
  const surface = page.locator(".reader-surface");
  const scroller = page.locator(".pdf-scroller");
  const showReader = page.getByTitle("Show reader");
  const bar = page.locator(".topbar");
  const tabs = page.locator(".pager-tabs");
  const first = await currentPage(page);

  await swipe(surface, "left");
  await eventually
    .poll(() => currentPage(page), { message: "a swipe turns the page" })
    .not.toBe(first);
  await expect(showReader, "and never leaves the book").toHaveAttribute("aria-pressed", "true");
  await swipe(surface, "right");
  await eventually.poll(() => currentPage(page)).toBe(first);

  await page.getByTitle("Show progress bar").tap();
  await page.getByRole("textbox", { name: "Page" }).fill("14");
  await page.keyboard.press("Enter");
  await eventually.poll(() => currentPage(page)).toBe(14);
  const wordsAcross = () =>
    page.evaluate(() => {
      const spans = [...document.querySelectorAll(".textLayer span")].map((span) =>
        span.getBoundingClientRect(),
      );
      return (
        (Math.max(...spans.map(({ right }) => right)) -
          Math.min(...spans.map(({ left }) => left))) /
        innerWidth
      );
    });
  await eventually(page.locator(".textLayer span").first()).toBeAttached();
  await expect.poll(wordsAcross).toBeGreaterThan(0.85);
  expect(
    await scroller.evaluate((element) => element.scrollWidth - element.clientWidth),
    "nothing is left to pan sideways",
  ).toBeLessThanOrEqual(1);

  const middle = (await surface.boundingBox())!;
  const tapMiddle = () =>
    page.touchscreen.tap(middle.x + middle.width / 2, middle.y + middle.height / 2);
  await tapMiddle();
  await expect(bar).toBeHidden();
  await expect(tabs).toBeHidden();
  await expect(page.locator(".page-count"), "the handle still says where this is").toBeVisible();
  await tapMiddle();
  await expect(bar).toBeVisible();
  await expect(tabs).toBeVisible();

  for (let step = 0; step < 4; step++) await stepPdfZoom(page, "in");
  await page.keyboard.press("Escape");
  await expect(page.locator(".view-controls")).toBeHidden();
  await eventually
    .poll(() => scroller.evaluate((element) => element.scrollWidth - element.clientWidth))
    .toBeGreaterThan(1);
  await swipe(scroller, "left");
  await tapMiddle();
  await expect(bar).toBeHidden();
  expect(await currentPage(page), "a pan inside a zoomed page turns nothing").toBe(14);
});

test("Reader · on a phone, a selection is highlighted in place, from one pair of buttons @mobile", async ({
  page,
}) => {
  await openBook(page, books.pdf);
  await selectPdfText(page);
  const highlight = page.getByRole("button", { name: "Highlight" });
  await eventually(highlight).toHaveCount(1);
  await highlight.tap();
  await eventually(page.locator(".bc-highlight").first()).toBeVisible();
  await expect(page.getByTitle("Show reader")).toHaveAttribute("aria-pressed", "true");
});

// WebKit keeps every touch on an EPUB's text to itself: only the page's edges are heard.
test("Reader · on a phone, an EPUB turns by a swipe from its edge, and the menu hides its bars @mobile", async ({
  page,
}) => {
  await openBook(page, books.epub);
  const first = await currentPage(page);
  await swipe(page.locator(".reader-page-turn--next"), "left");
  await eventually.poll(() => currentPage(page)).not.toBe(first);

  await page.getByTitle("More", { exact: true }).tap();
  await page.getByRole("menuitem", { name: "Hide bars" }).tap();
  await expect(page.locator(".topbar")).toBeHidden();
  await page.getByTitle("Show controls").tap();
  await expect(page.locator(".topbar")).toBeVisible();
});

test("Reader · where an EPUB's text passes touches on, swipes and taps on it work too @chromium", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openBook(page, books.epub);
  const first = await currentPage(page);
  const text = page.frameLocator(".epub-container iframe").locator("body");
  const touch = (travel: number) =>
    text.evaluate((body, across) => {
      const at = (clientX: number) => [
        new Touch({ identifier: 1, target: body, clientX, clientY: 300 }),
      ];
      const fire = (type: string, touches: Touch[], changedTouches: Touch[]) =>
        body.dispatchEvent(new TouchEvent(type, { bubbles: true, touches, changedTouches }));
      fire("touchstart", at(200), at(200));
      fire("touchend", [], at(200 + across));
    }, travel);
  await touch(-120);
  await eventually.poll(() => currentPage(page)).not.toBe(first);
  await touch(0);
  await expect(page.locator(".topbar")).toBeHidden();
});
