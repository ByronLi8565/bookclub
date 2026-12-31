import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import {
  addBookButton,
  authenticateContext,
  books,
  createClub,
  currentPage,
  eventually,
  finishUpload,
  openWorkspace,
  seedWorkspace,
  turnForward,
  uploadBook,
  test,
} from "./browserSupport.ts";

const clubRow = (page: Page, name: string) =>
  page.locator(".home-contents").getByRole("listitem").filter({ hasText: name });

test("Home · opens at the page left, turns to another club, and shows the next account none of it", async ({
  newReader,
  page,
}) => {
  const { ref, owner } = await seedWorkspace(page.context());
  const other = await createClub(page.context(), "Dorian Circle");
  await uploadBook(page.context(), other.ref, books.epub);
  const { identity: member } = await newReader("member", { joins: ref });
  await openWorkspace(page, ref);

  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" && response.url().endsWith("/me/reading-position"),
  );
  await turnForward(page);
  const left = await turnForward(page);
  await saved;
  let asked = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/me/reading-positions")) asked += 1;
  });
  await page.getByRole("link", { name: "back to your clubs" }).click();

  const place = page.locator(".home-place");
  await expect(place).toHaveAccessibleName(`Continue Moby Dick, p. ${left}`);
  await expect(clubRow(page, "Workspace Regression Club")).toContainText(`p. ${left}`);
  await eventually(place.locator("img"), "the page itself is shown").toBeVisible();

  await clubRow(page, "Dorian Circle").hover();
  await expect(place).toHaveAccessibleName(`Start ${books.epub.title}`);
  await clubRow(page, "Workspace Regression Club").getByRole("link").focus();
  // Safari tabs to links only with Option held.
  await page.keyboard.press("Alt+Shift+Tab");
  await page.keyboard.press("Alt+Tab");
  await expect(place, "keyboard focus turns the page too").toHaveAccessibleName(/^Continue/u);
  expect(asked, "a visit asks for the places once").toBe(1);

  await place.click();
  await eventually(page.locator(books.pdf.ready)).toBeVisible();
  await eventually.poll(() => currentPage(page)).toBe(left);

  await authenticateContext(page.context(), "member", member.email);
  await page.goto("/");
  await expect(page.locator(".login-email")).toHaveText(member.email);
  await expect(place).toHaveAccessibleName("Start Moby Dick");
  await expect(place.locator("img")).toHaveCount(0);

  const { page: elsewhere } = await newReader("elsewhere", { email: owner.email });
  await elsewhere.goto("/");
  await expect(
    elsewhere.locator(".home-place"),
    "a browser that never opened the book knows the place",
  ).toHaveAccessibleName(`Continue Moby Dick, p. ${left}`);
});

test("Home · the first tap on a club turns to its page and the second opens it @mobile", async ({
  page,
}) => {
  await authenticateContext(
    page.context(),
    "a-reader-with-an-address-longer-than-any-phone-is-wide",
  );
  for (const name of ["First Club", "Second Club"]) await createClub(page.context(), name);
  await page.goto("/");
  const second = clubRow(page, "Second Club");
  await expect(second.getByRole("button", { name: /^Invite/u })).toHaveCSS("opacity", "1");
  expect(
    await page.locator(".home").evaluate((home) => home.scrollWidth - home.clientWidth),
    "a long address stays on the page",
  ).toBe(0);

  const closed = page.locator(".home-contents li:not(.is-open)");
  const name = await closed.locator(".home-contents-name").innerText();
  await closed.getByRole("link").tap();
  await expect(page.locator(".home-place")).toHaveAccessibleName(`Open ${name}`);
  await expect(page).toHaveURL("/");
  await clubRow(page, name).getByRole("link").tap();
  await expect(page).toHaveURL(/\/clubs\//u);
});

test("First book · a new club asks for its book, and an expired session keeps the file @chromium", async ({
  page,
}) => {
  const owner = await authenticateContext(page.context(), "founder");
  await page.goto("/");
  await page.getByRole("button", { name: "+ new club" }).click();
  await page.getByRole("textbox", { name: "Club name" }).fill("Sea Stories");
  await page.getByRole("button", { name: "create", exact: true }).click();

  const card = page.locator(".home-card");
  await expect(card.getByRole("heading", { name: "Sea Stories" })).toBeVisible();
  await expect(card.getByRole("textbox", { name: "invite link" })).toHaveValue(/invite=/u);

  await card.locator('input[type="file"]').setInputFiles(fileURLToPath(books.epub.file));
  await eventually(addBookButton(card)).toBeVisible();
  await expect(card.getByRole("textbox", { name: "Author" })).toHaveValue("Oscar Wilde");
  await card.getByRole("textbox", { name: "Title" }).fill("Dorian");

  await page.context().clearCookies();
  await addBookButton(card).click();
  const login = page.getByRole("dialog", { name: "sign in" });
  await login.getByLabel("Email").fill(owner.email);
  await login.getByRole("button", { name: "email me a code" }).click();
  await expect(login).toHaveCount(0);

  await expect(card.getByRole("textbox", { name: "Title" })).toHaveValue("Dorian");
  await finishUpload(card, books.epub);
  await expect(page.locator(".reader-title")).toHaveText("Dorian");
});
