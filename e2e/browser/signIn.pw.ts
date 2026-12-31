import { expect, type APIRequestContext } from "@playwright/test";
import { ulid } from "ulidx";
import {
  books,
  createClub,
  eventually,
  openClubDialog,
  uploadBook,
  test,
} from "./browserSupport.ts";

// Tagged @chromium because WebKit drops the Secure session cookie over local http.
const PASSWORD = "devdevdev";
const REF_PATTERN = "[a-z0-9-]+";
const DISPLAY_NAME = "Parity Club";

/** Seeds an account and a club with a book through the API, in the request
 *  fixture's own cookie jar, so the page starts signed out. */
async function seedClub(request: APIRequestContext): Promise<{ email: string; ref: string }> {
  const email = `sign-in-${ulid().toLowerCase()}@example.com`;
  const started = await request.post("/auth/start", { data: { email } });
  expect(started.ok(), "dev sign-in needs DEV_AUTH=true").toBeTruthy();

  const passworded = await request.put("/me/password", { data: { password: PASSWORD } });
  expect(passworded.ok()).toBeTruthy();

  const { ref } = await createClub({ request }, DISPLAY_NAME);
  await uploadBook({ request }, ref, books.epub);

  return { email, ref };
}

test("Sign in · a reader signs in, picks a club, and opens its book @chromium", async ({
  page,
  request,
}) => {
  const { email } = await seedClub(request);
  await page.goto("/");

  const card = page.locator(".home-card");
  await expect(card).toBeVisible();
  await expect(card).toHaveCSS("border-top-width", "3px");
  expect(await card.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe("none");

  // The dev worker signs a known email in outright rather than mailing a code,
  // which is the only way in for an account with no password set.
  const form = page.getByRole("form", { name: "sign in" });
  await form.getByLabel("Email").fill(email);
  await form.getByRole("button", { name: "email me a code" }).click();
  await expect(page.locator(".login-email")).toHaveText(email);

  await page.getByRole("button", { name: "sign out" }).click();
  await form.getByRole("button", { name: "use a password" }).click();
  await form.getByLabel("Email").fill(email);
  await form.getByLabel("Password").fill(PASSWORD);
  // Each field has to survive the other: a form reporting both as one message
  // writes a stale value back over whichever was edited first.
  await expect(form.getByLabel("Email")).toHaveValue(email);
  await expect(form.getByLabel("Password")).toHaveValue(PASSWORD);
  await form.getByRole("button", { name: "sign in" }).click();
  await expect(page.locator(".login-email")).toHaveText(email);
  await expect(form).toHaveCount(0);

  const dialog = page.locator("dialog.modal");
  await page.getByRole("button", { name: "settings" }).click();
  await expect(dialog.getByTitle("Change password")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.locator(".home-contents").getByRole("link", { name: DISPLAY_NAME }).click();
  await expect(page).toHaveURL(new RegExp(`/clubs/${REF_PATTERN}$`, "u"));

  await expect(page.locator(".app > .topbar")).toBeVisible();
  await expect(page.locator(".topbar h1")).toHaveText(DISPLAY_NAME);
  await eventually(page.locator(".epub-container iframe").first()).toBeVisible();
  await eventually(page.locator(".page-count")).toContainText("/");
  await expect(page.locator(".split-pane")).toHaveCount(2);
  await expect(page.locator(".split-divider")).toBeVisible();
  await page.getByTitle("More", { exact: true }).click();
  await page.getByRole("menuitem", { name: "About" }).click();
  await expect(page.locator("dialog.modal.home-info-panel[open]")).toBeVisible();
  await page.getByRole("button", { name: "close" }).click();
  await expect(page.locator("dialog.modal")).toHaveCount(0);

  await page.getByRole("button", { name: /^Club, 1 online/u }).click();
  await expect(page.locator("dialog.modal[open]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog.modal")).toHaveCount(0);

  const clubUrl = page.url();
  await page.reload();
  await expect(page.locator(".app > .topbar")).toBeVisible();
  await expect(page.locator(".topbar h1")).toHaveText(DISPLAY_NAME);
  await eventually(page.locator(".epub-container iframe").first()).toBeVisible();

  await page.goBack();
  await expect(page.locator(".home-card")).toBeVisible();
  await expect(page.locator(".login-email")).toHaveText(email);
  await page.goForward();
  await expect(page).toHaveURL(clubUrl);
  await expect(page.locator(".topbar h1")).toHaveText(DISPLAY_NAME);
});

test("Sign in · an invite link opened signed out lands the reader in the club @chromium", async ({
  page,
  request,
}) => {
  const { ref } = await seedClub(request);
  const invite = await request.post(`/groups/${ref}/invite-link`);
  expect(invite.ok(), "the owner can create an invite").toBe(true);
  // SAFETY: the checked successful invite response contains the invite token.
  const { token } = (await invite.json()) as { token: string };

  await page.goto(`/clubs/${ref}?invite=${token}`);
  const form = page.getByRole("form", { name: "sign in" });
  await form.getByLabel("Email").fill(`invited-${ulid().toLowerCase()}@example.com`);
  await form.getByRole("button", { name: "email me a code" }).click();

  await expect(page.locator(".topbar h1")).toHaveText(DISPLAY_NAME);
  await eventually(page.locator(books.epub.ready).first()).toBeVisible();
  await expect(page, "the spent invite leaves the address bar").toHaveURL(
    new RegExp(`/clubs/${ref}$`, "u"),
  );

  const roles = (await openClubDialog(page, "People")).locator(".invite-person-role");
  await expect(roles, "the reader joined the owner as a member").toHaveCount(2);
  await expect(roles.filter({ hasText: "Member" })).toHaveCount(1);
});

test("Sign in · a mailed code can be filled in by the browser, and a wrong email changed", async ({
  page,
}) => {
  // A deployed worker mails the code and signs nobody in yet.
  await page.route("**/auth/start", (route) => route.fulfill({ status: 204 }));
  await page.goto("/");
  const form = page.getByRole("form", { name: "sign in" });
  const email = form.getByLabel("Email");

  await form.getByRole("button", { name: "use a passkey" }).click();
  await expect(email, "a passkey needs to know whose it is").toBeFocused();

  await email.fill("wrnog@example.com");
  await email.press("Enter");
  const code = form.getByLabel("Code sent to wrnog@example.com");
  await expect(code).toBeFocused();
  await expect(code).toHaveAttribute("autocomplete", "one-time-code");

  await form.getByRole("button", { name: "use a different email" }).click();
  await expect(email).toBeFocused();
  await expect(email).toHaveValue("wrnog@example.com");
});
