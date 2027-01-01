import { expect, type Locator, type Page } from "@playwright/test";
import {
  eventually,
  authenticateContext,
  books,
  createClub,
  openClub,
  openNoteFilter,
  openViewControls,
  openWorkspace,
  seedWorkspace,
  turnForward,
  uploadBook,
  watchForUnexpectedBrowserFailures,
  test,
} from "./browserSupport.ts";

const palette = (page: Page) => page.getByRole("dialog", { name: "Command palette" });
const search = (page: Page) => page.getByRole("combobox", { name: "Search commands" });

async function runCommand(page: Page, query: string, title: string): Promise<void> {
  await page.keyboard.press("Meta+k");
  await expect(search(page)).toBeFocused();
  await search(page).fill(query);
  await expect(palette(page).getByRole("option").first()).toHaveAccessibleName(title);
  await search(page).press("Enter");
  await expect(palette(page)).toHaveCount(0);
}

test("Commands · books from every accessible club are searchable from home and switch clubs", async ({
  page,
  browser,
}) => {
  const { ref } = await seedWorkspace(page.context());
  const { ref: otherRef } = await createClub(page.context(), "Astronomy Readers");
  await uploadBook(page.context(), otherRef, books.pdf);
  await uploadBook(page.context(), otherRef, books.epub);
  const outsider = await browser.newContext();
  try {
    await seedWorkspace(outsider, books.epub);
  } finally {
    await outsider.close();
  }
  const assertHealthy = watchForUnexpectedBrowserFailures(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Bookclub", exact: true })).toBeVisible();
  await page.keyboard.press("Meta+k");
  await search(page).fill("astronomy dorian");
  const target = palette(page).getByRole("option").first();
  await expect(target).toHaveAccessibleName(books.epub.title);
  await expect(target).toHaveAccessibleDescription("Books · Astronomy Readers");
  await expect(target, "each book identifies its club").toContainText("Astronomy Readers");
  await search(page).press("Enter");
  await expect(page).toHaveURL(`/clubs/${otherRef}`);
  await expect(page.locator(books.epub.ready)).toBeVisible();
  await expect(page.locator(".reader-title")).toHaveText(books.epub.title);

  await page.keyboard.press("Meta+k");
  await search(page).fill("moby dick");
  const copies = palette(page).getByRole("option");
  await expect(copies, "the same book in two clubs has two distinct destinations").toHaveCount(2);
  await copies.filter({ hasText: "Workspace Regression Club" }).click();
  await expect(page).toHaveURL(`/clubs/${ref}`);
  await expect(page.locator(books.pdf.ready).first()).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(`/clubs/${otherRef}`);
  await expect(page.locator(books.epub.ready)).toBeVisible();
  await page.keyboard.press("Meta+k");
  await search(page).fill("dorian");
  await expect(
    palette(page).getByRole("option"),
    "another user's private club contributes no book commands",
  ).toHaveCount(1);
  await assertHealthy();
});

test("Commands · cached books remain available while the catalog refreshes and after a failed reload", async ({
  page,
}) => {
  const { ref } = await seedWorkspace(page.context());
  const { ref: otherRef } = await createClub(page.context(), "Astronomy Readers");
  const sourceId = await uploadBook(page.context(), otherRef, books.epub);
  const catalog = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/groups",
  );
  await openWorkspace(page, ref);
  await catalog;
  const renamed = await page
    .context()
    .request.put(`/groups/${otherRef}/book/title`, {
      data: { sourceId, title: "A newly renamed book" },
    });
  expect(renamed.status()).toBe(200);

  const { promise: refreshGate, resolve: releaseRefresh } = Promise.withResolvers<void>();
  await page.route("**/groups", async (route) => {
    await refreshGate;
    await route.continue();
  });
  try {
    await page.keyboard.press("Meta+k");
    await expect(search(page)).toBeFocused();
    await search(page).fill("astronomy dorian");
    await expect(palette(page).getByRole("option").first()).toHaveAccessibleName(books.epub.title);
    await expect(palette(page).getByRole("status")).toHaveText("Updating clubs and books…");
  } finally {
    releaseRefresh();
  }
  await search(page).fill("newly renamed astronomy");
  await expect(palette(page).getByRole("option").first()).toHaveAccessibleName(
    "A newly renamed book",
  );
  await page.keyboard.press("Escape");
  await page.unroute("**/groups");
  await page.route("**/groups", (route) => route.abort());
  await page.reload();
  await expect(page.locator(books.pdf.ready).first()).toBeVisible();
  await page.keyboard.press("Meta+k");
  await search(page).fill("newly renamed astronomy");
  await expect(palette(page).getByRole("option").first()).toHaveAccessibleName(
    "A newly renamed book",
  );
  await expect(palette(page).getByRole("status")).toContainText("Showing saved commands");
  await search(page).press("Enter");
  await expect(page).toHaveURL(`/clubs/${otherRef}`);
  await expect(page.locator(books.epub.ready)).toBeVisible();
  await expect(page.locator(".reader-title")).toHaveText("A newly renamed book");
});

test("Commands · keyboard navigation, empty search, dismissal, and focus preserve the workspace", async ({
  page,
}) => {
  await openClub(page);
  const assertHealthy = watchForUnexpectedBrowserFailures(page);
  const previousControl = page.getByTitle("More", { exact: true });
  await previousControl.focus();
  await previousControl.press("Meta+k");
  await expect(search(page)).toBeFocused();
  const options = palette(page).getByRole("option");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await search(page).press("ArrowUp");
  await expect(options.last(), "up wraps to the last command").toHaveAttribute(
    "aria-selected",
    "true",
  );
  await search(page).press("ArrowDown");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await search(page).press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");

  await search(page).fill("this-command-does-not-exist");
  await expect(palette(page).getByRole("status")).toHaveText("No matching commands");
  await search(page).press("ArrowDown");
  await search(page).press("Enter");
  await expect(palette(page)).toBeVisible();
  await search(page).press("Tab");
  await expect(palette(page).getByRole("button", { name: "close" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(search(page)).toBeFocused();
  await search(page).press("Escape");
  await expect(palette(page)).toHaveCount(0);
  await expect(previousControl, "dismissal restores the previous control").toBeFocused();

  await page.keyboard.press("Control+k");
  await expect(search(page)).toBeFocused();
  await page.keyboard.press("Control+k");
  await expect(palette(page)).toHaveCount(0);
  await page.keyboard.press("Meta+k");
  await expect(search(page)).toHaveValue("");
  await page.locator(".modal-backdrop").click({ position: { x: 5, y: 5 } });
  await expect(palette(page)).toHaveCount(0);
  const filter = await openNoteFilter(page);
  await filter.fill("keep this draft");
  await filter.press("Meta+k");
  await expect(search(page), "the shortcut works from a typing control").toBeFocused();
  await page.keyboard.press("Escape");
  await expect(filter).toBeFocused();
  await expect(filter).toHaveValue("keep this draft");
  await expect(page.locator(books.pdf.ready).first()).toBeVisible();
  await assertHealthy();
});

test("Commands · usage ranking survives reload while a search still finds the relevant command", async ({
  page,
}) => {
  await authenticateContext(page.context(), "command-history");
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  const assertHealthy = watchForUnexpectedBrowserFailures(page);
  for (let count = 0; count < 2; count += 1) {
    await runCommand(page, "settings", "Settings");
    await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
  }
  await runCommand(page, "release log", "About and release log");
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  await page.keyboard.press("Meta+k");
  await expect(palette(page).getByRole("option").first()).toHaveAccessibleName("Settings");
  await search(page).fill("release log");
  await expect(palette(page).getByRole("option").first()).toHaveAccessibleName(
    "About and release log",
  );
  await search(page).press("Enter");
  await expect(palette(page)).toHaveCount(0);
  await assertHealthy();
});

test("Commands · discover clubs and books and execute the same reader, settings, upload, and invite actions", async ({
  page,
}) => {
  const { ref } = await seedWorkspace(page.context());
  await uploadBook(page.context(), ref, books.epub);
  const { ref: astronomyRef } = await createClub(page.context(), "Café Astronomy Circle");
  await openWorkspace(page, ref);
  const assertHealthy = watchForUnexpectedBrowserFailures(page);

  await page.getByTitle("Next page", { exact: true }).click();
  await runCommand(page, "double page", "Double page layout");
  await expect(page.locator(".pdf-pane"), "double-page layout renders a spread").toHaveCount(2);
  await runCommand(page, "hide notes", "Hide notes");
  await expect(page.locator(".split-pane--notes")).toHaveAttribute("aria-hidden", "true");
  await runCommand(page, "show notes", "Show notes");
  await expect(page.locator(".split-pane--notes")).toHaveAttribute("aria-hidden", "false");
  await runCommand(page, "hide reader", "Hide reader");
  await expect(page.locator(".split-pane--reader")).toHaveAttribute("aria-hidden", "true");
  await runCommand(page, "show reader", "Show reader");
  await expect(page.locator(".split-pane--reader")).toHaveAttribute("aria-hidden", "false");
  await runCommand(page, "dorian", books.epub.title);
  await expect(page.locator(books.epub.ready)).toBeVisible();
  await runCommand(page, "moby dick", books.pdf.title);
  await expect(page.locator(books.pdf.ready).first()).toBeVisible();

  await runCommand(page, "note settings", "Note settings");
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Notes", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Meta+k");
  await expect(palette(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("tab", { name: "Notes", exact: true }),
    "Escape restores the previous settings page",
  ).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await runCommand(page, "upload book", "Add a book");
  await expect(page.getByRole("dialog", { name: "add a book" })).toBeVisible();
  await page.keyboard.press("Escape");
  await runCommand(page, "invite", "Invite people");
  await expect(page.getByRole("dialog", { name: /invite/iu })).toBeVisible();
  await page.keyboard.press("Escape");

  await runCommand(page, "cafe astronomy", "Café Astronomy Circle");
  await expect(page).toHaveURL(`/clubs/${astronomyRef}`);
  await expect(
    page.getByRole("heading", { name: "Café Astronomy Circle", exact: true }),
  ).toBeVisible();
  await runCommand(page, "workspace regression club", "Workspace Regression Club");
  await expect(page).toHaveURL(`/clubs/${ref}`);
  await expect(page.locator(books.pdf.ready).first()).toBeVisible();
  await runCommand(page, "home", "Go to home");
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { name: "Bookclub", exact: true })).toBeVisible();
  await assertHealthy();
});

test("Commands · only commands chosen from the search are remembered, under one selected row", async ({
  page,
}) => {
  await openClub(page);
  await turnForward(page);
  await turnForward(page);
  await page.keyboard.press("Meta+k");
  const options = palette(page).getByRole("option");
  await expect(options.first(), "turning pages is not a search").not.toHaveAccessibleName(
    "Next page",
  );
  await expect(palette(page).getByRole("group", { name: "Recent" })).toHaveCount(0);

  const row = await options.nth(5).boundingBox();
  await page.keyboard.press("Escape");
  await page.mouse.move(row!.x + 200, row!.y + 10);
  await page.keyboard.press("Meta+k");
  await search(page).fill("show");
  await search(page).fill("");
  await options.nth(5).dispatchEvent("pointermove", { screenX: 9, screenY: 9 });
  await options.nth(5).dispatchEvent("pointermove", { screenX: 9, screenY: 9 });
  await expect(options.first(), "a pointer at rest leaves the selection alone").toHaveAttribute(
    "aria-selected",
    "true",
  );

  await options.nth(2).hover();
  await options.nth(3).hover();
  await expect(palette(page).locator('[aria-selected="true"]')).toHaveCount(1);
  await expect(options.nth(3), "the pointer moves the selection").toHaveAttribute(
    "aria-selected",
    "true",
  );
  await search(page).press("ArrowDown");
  await expect(options.nth(4), "the keyboard goes on from there").toHaveAttribute(
    "aria-selected",
    "true",
  );
  await search(page).fill("workspace regression club");
  await expect(
    palette(page).getByRole("option", { name: "Workspace Regression Club" }),
    "the open club is not somewhere to switch to",
  ).toHaveCount(0);
  await page.keyboard.press("Escape");

  await runCommand(page, "note settings", "Note settings");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+k");
  await expect(
    palette(page).getByRole("group", { name: "Recent" }).getByRole("option"),
  ).toHaveAccessibleName("Note settings");
});

test("Commands · the palette follows the theme while reading an EPUB", async ({ page }) => {
  await openClub(page, books.epub);
  const assertHealthy = watchForUnexpectedBrowserFailures(page);
  await runCommand(page, "dark theme", "Use Dark theme");
  const body = page.locator(books.epub.ready).first().contentFrame().locator("body");
  await expect(body).toHaveCSS("background-color", "rgb(36, 36, 36)");
  await page.keyboard.press("Meta+k");
  await expect(search(page)).toBeFocused();
  await expect(palette(page)).toHaveCSS("background-color", "rgb(36, 36, 36)");
  await expect(palette(page)).toHaveCSS("color", "rgb(242, 242, 242)");
  await search(page).fill("fit to text");
  await expect(
    palette(page).getByRole("option"),
    "PDF fitting is unavailable for an EPUB",
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await runCommand(page, "text size", "Increase text size");
  await openViewControls(page);
  await expect(page.locator(".font-size")).toContainText("18 pt");
  await assertHealthy();
});

test("Theme · a dark theme chosen elsewhere arrives on tab return and keeps every text field legible", async ({
  page,
}) => {
  await openClub(page);
  const { prefs } = await (await page.context().request.get("/me/prefs")).json();
  await page
    .context()
    .request.put("/me/prefs", { data: { prefs: { ...prefs, appearance: { themeId: "dark" } } } });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const expectLegible = async (field: Locator) => {
    await expect(field).toHaveCSS("color", "rgb(242, 242, 242)");
    await expect(field).toHaveCSS("background-color", "rgb(36, 36, 36)");
  };

  await expectLegible(await openNoteFilter(page));
  const paper = () =>
    page
      .locator(".pdf-pane canvas")
      .first()
      .evaluate((canvas: HTMLCanvasElement) => [
        ...canvas.getContext("2d")!.getImageData(2, 2, 1, 1).data,
      ]);
  await eventually
    .poll(paper, { message: "a PDF's paper takes the theme's color" })
    .toEqual([36, 36, 36, 255]);
  await page.getByTitle("Switch book").click();
  await page.getByRole("menuitem", { name: "Rename club" }).click();
  await expectLegible(page.getByRole("textbox", { name: "club name" }));
  await page.keyboard.press("Escape");
  await page.getByTitle("Switch book").click();
  await page.getByRole("menuitem", { name: "Rename book" }).click();
  await expectLegible(page.getByRole("textbox", { name: "book title" }));
  await page.keyboard.press("Escape");

  await runCommand(page, "home", "Go to home");
  await page.getByRole("button", { name: "+ new club" }).click();
  await expectLegible(page.getByRole("textbox", { name: "Club name" }));
});

test("Commands · signed-out visitors discover global actions without member-only upload or invite", async ({
  page,
}) => {
  const { ref } = await seedWorkspace(page.context());
  await page.context().clearCookies();
  await page.goto(`/clubs/${ref}`);
  await expect(page.getByRole("form", { name: "sign in" })).toBeVisible();
  await page.keyboard.press("Meta+k");
  await search(page).fill("upload book");
  await expect(palette(page).getByRole("option")).toHaveCount(0);
  await search(page).fill("invite");
  await expect(palette(page).getByRole("option")).toHaveCount(0);
  await search(page).fill("settings");
  await expect(palette(page).getByRole("option").first()).toHaveAccessibleName("Settings");
});

// WebKit blocks parent-installed keyboard listeners inside script-disabled frames
// (https://bugs.webkit.org/show_bug.cgi?id=218086). Keep books script-disabled.
test("Commands · Command+K opens from focused EPUB content @chromium", async ({ page }) => {
  await openClub(page, books.epub);
  const body = page.locator(books.epub.ready).first().contentFrame().locator("body");
  await body.click();
  await body.press("Meta+k");
  await expect(search(page)).toBeFocused();
  await search(page).fill("reading settings");
  await search(page).press("Enter");
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
});
