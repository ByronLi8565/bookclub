import { expect } from "@playwright/test";
import {
  books,
  currentPage,
  eventually,
  openClub,
  openSettings,
  turnForward,
  test,
} from "./browserSupport.ts";

test("Settings · beside the book, from the keyboard, a theme shows as it is chosen", async ({
  page,
}) => {
  await openClub(page);
  await page.getByTitle("More", { exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings" }).focus();
  await page.keyboard.press("Enter");
  const settings = page.getByRole("dialog", { name: "Settings" });
  const tab = (name: string) => settings.getByRole("tab", { name });
  await expect(tab("You")).toBeFocused();
  for (const name of ["Notes", "Reading", "Theme"]) {
    await page.keyboard.press("ArrowRight");
    await expect(tab(name)).toBeFocused();
    await expect(settings.getByRole("tabpanel", { name })).toBeVisible();
  }

  await settings.getByRole("radio", { name: "Default" }).focus();
  const firstPage = await currentPage(page);
  await page.keyboard.press("ArrowRight");
  await expect(settings.getByRole("radio", { name: "Dark" })).toBeChecked();
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(36, 36, 36)");
  await expect(page.locator(books.pdf.ready).first(), "the book stays in view").toBeVisible();
  expect(await currentPage(page), "the arrow chose a theme and turned no page").toBe(firstPage);
  await expect(page.getByRole("menu", { name: "More" }), "their menu is gone").toHaveCount(0);
  await turnForward(page);
  await expect(settings, "the book can be used beside them").toBeVisible();

  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Notes" })).toBeVisible();
});

test("Settings · leaving returns the keyboard to what opened them", async ({ page }) => {
  await openClub(page);
  const opener = page.getByTitle("More", { exact: true });
  await opener.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Settings" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: "You" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("Settings · a custom colour can be typed, and only a real one is taken", async ({ page }) => {
  await openClub(page);
  const settings = await openSettings(page, "Theme");
  await settings.getByRole("radio", { name: "Custom" }).click();
  const background = settings.getByRole("textbox", { name: "background", exact: true });
  await background.fill("#12345");
  await expect(background).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await background.fill("#123456");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(18, 52, 86)");
  await expect(settings.getByLabel("Pick background")).toHaveValue("#123456");
  await page.reload();
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(18, 52, 86)");
});

test("Settings · on a phone they open as a dialog that keeps Tab inside @mobile", async ({
  page,
}) => {
  await openClub(page);
  const settings = await openSettings(page, "Reading");
  await expect(settings).toHaveAttribute("aria-modal", "true");
  const progress = settings.getByRole("switch", { name: "Show progress bar" });
  await expect(progress).not.toBeChecked();
  await progress.click();
  await expect(progress).toBeChecked();
  for (let press = 0; press < 12; press += 1) {
    await page.keyboard.press("Tab");
    await expect(settings.locator(":focus")).toHaveCount(1);
  }
  await settings.getByLabel("close").click();
  await expect(settings).toHaveCount(0);
});

test("Notices · one being read outlives a later one", async ({ page }) => {
  await openClub(page);
  const settings = await openSettings(page, "You");
  const name = settings.getByLabel(/^Name in/u);
  const save = settings.getByRole("button", { name: "Save", exact: true });
  const notice = (person: string) => page.locator(".toast").filter({ hasText: person });
  await name.fill("Annabel");
  await expect(save).toBeEnabled();
  await save.press("Enter");
  await notice("Annabel").hover();
  await name.fill("Beatrice");
  await expect(save).toBeEnabled();
  await save.press("Enter");
  await expect(notice("Beatrice")).toBeVisible();
  await expect(notice("Beatrice")).toHaveCount(0);
  await expect(notice("Annabel")).toBeVisible();
  await notice("Annabel").getByLabel("dismiss toast").click();
  await expect(notice("Annabel")).toHaveCount(0);
});

for (const kind of ["pdf", "epub"] as const) {
  test(`Settings · margins leave the words of an open ${kind} more or less room, all of it in sight`, async ({
    page,
  }) => {
    await openClub(page, books[kind]);
    await turnForward(page);
    await turnForward(page);
    /** The room beside the words on the page, or null if any are cut off. */
    const room = () =>
      page.evaluate(() => {
        const surface = document.querySelector(".reader-surface")!.getBoundingClientRect();
        const frame = document.querySelector<HTMLIFrameElement>(".reader-surface iframe");
        const origin = frame?.getBoundingClientRect().left ?? 0;
        const words = [
          ...(frame?.contentDocument ?? document).querySelectorAll(
            frame ? "p" : ".pdf-pane .textLayer span",
          ),
        ]
          .flatMap((element) => [...element.getClientRects()])
          .filter(({ width }) => width > 0)
          .map((rect) => ({ left: rect.left + origin, right: rect.right + origin }))
          .filter(({ left, right }) => right > surface.left && left < surface.right);
        if (words.length === 0) return null;
        const left = Math.min(...words.map((rect) => rect.left)) - surface.left;
        const right = surface.right - Math.max(...words.map((rect) => rect.right));
        return left < 0 || right < 0 ? null : Math.round(left);
      });
    const settings = await openSettings(page, "Reading");
    const choose = (name: string) => settings.getByRole("radio", { name }).click();
    await choose("Narrow");
    await eventually.poll(room).not.toBeNull();
    const narrow = (await room())!;
    await choose("Wide");
    await eventually.poll(room).toBeGreaterThan(narrow + 10);
  });
}
