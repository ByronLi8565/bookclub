import { expect } from "@playwright/test";
import {
  books,
  currentPage,
  eventually,
  openClubDialog,
  openSettings,
  openWorkspace,
  seedWorkspace,
  switchBook,
  test,
  uploadBook,
} from "./browserSupport.ts";

for (const mobile of [false, true]) {
  test(`Read books · finishing a book offers to mark it, and read books can be hidden${mobile ? " @mobile" : ""}`, async ({
    page,
  }) => {
    const { ref } = await seedWorkspace(page.context());
    await uploadBook(page.context(), ref, books.epub);
    await openWorkspace(page, ref);
    const prompt = page.getByRole("dialog", { name: "Mark as read?" });

    await page.getByTitle("Show progress bar").click();
    const progress = page.getByRole("group", { name: "Progress" });
    const field = progress.getByRole("textbox", { name: "Page" });
    const total = Number((await page.locator(".page-count").textContent())!.split("/")[1]);
    await field.fill(String(total - 1));
    await field.press("Enter");
    await eventually.poll(() => currentPage(page)).toBe(total - 1);
    await expect(prompt).toHaveCount(0);

    await progress.getByTitle("Next page").click();
    await expect(prompt).toBeInViewport({ ratio: 1 });
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" && response.url().endsWith("/me/read-books"),
    );
    await prompt.getByRole("button", { name: "Mark as read" }).click();
    await expect(prompt).toHaveCount(0);
    expect((await saved).ok(), "the account keeps the mark").toBe(true);

    await switchBook(page, books.epub);
    await page.reload();
    await eventually(page.locator(books.epub.ready)).toBeVisible();
    const club = await openClubDialog(page, "Books");
    const finished = club.getByRole("button", { name: `Open ${books.pdf.title}` });
    const unmark = club.getByRole("button", { name: `Mark ${books.pdf.title} as unread` });
    await eventually(unmark, "the mark outlives a reload").toBeVisible();
    await expect(finished).toBeVisible();
    await club.getByLabel("close").click();

    const settings = await openSettings(page, "Reading");
    await settings.getByRole("switch", { name: "Hide read books" }).click();
    await settings.getByLabel("close").click();
    await page.getByTitle("Switch book").click();
    await expect(page.getByTitle(`Open ${books.epub.title}`)).toBeVisible();
    await expect(page.getByTitle(`Open ${books.pdf.title}`)).toHaveCount(0);
    await page.getByTitle("Switch book").click();
    await openClubDialog(page, "Books");
    await expect(club.getByRole("button", { name: `Open ${books.epub.title}` })).toBeVisible();
    await expect(finished, "a read book is left out").toHaveCount(0);
  });
}

test("Read books · the book menu ticks what I finished, and the club shows who finished each book", async ({
  newReader,
  page,
}) => {
  const { group, ref, sourceId } = await seedWorkspace(page.context());
  await uploadBook(page.context(), ref, books.epub);
  const { context, identity } = await newReader("reader", { joins: ref });
  const mark = {
    groupId: group.groupId,
    sourceId,
    read: true,
    updatedAt: new Date().toISOString(),
  };
  const marked = await context.request.put("/me/read-books", { data: { mark } });
  expect(marked.ok()).toBe(true);

  await openWorkspace(page, ref);
  const club = await openClubDialog(page, "Books");
  const readers = club.getByRole("button", { name: /^Read by/u });
  await expect(readers, "only the finished book names readers").toHaveCount(1);
  await expect(readers).toHaveAccessibleName(`Read by ${identity.name}`);
  await club.getByRole("button", { name: `Mark ${books.pdf.title} as read` }).click();
  await expect(readers).toHaveAccessibleName(/\(you\)/u);
  await expect(readers.getByTitle(identity.name), "a face names itself on hover").toBeVisible();
  await readers.click();
  await expect(readers).toContainText(identity.name);
  await club.getByLabel("close").click();

  await page.getByTitle("Switch book").click();
  const ticked = page.getByRole("menu", { name: "Books" }).getByRole("img", { name: "Read" });
  await expect(ticked).toHaveCount(1);
  await expect(page.getByTitle(`Open ${books.pdf.title}`).getByRole("img")).toBeVisible();
});
