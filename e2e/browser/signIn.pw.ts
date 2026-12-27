import { expect, type APIRequestContext } from "@playwright/test";
import { ulid } from "ulidx";
import { books, createClub, uploadBook, test } from "./browserSupport.ts";

// The whole Foldkit entry against the real worker, which is the seam no slice
// test and no harness crosses: session decoding, group references, and the
// download that fills the source cache all live between the two, and all three
// were broken while every other gate passed.
//
// One journey rather than several tests: the checks are sequential stages of a
// single session, and a detached macOS launchd session gives Chromium only one
// usable browser context (see PW_DETACHED_SESSION in playwright.config.ts).
// Tagged @chromium because WebKit drops the Secure session cookie over local
// http, and this journey signs in through the UI rather than planting a cookie.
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

  // `home.css` applies through these class names and nothing else, so a page
  // that renders the right elements with the wrong ones is bare markup.
  const card = page.locator(".home-card");
  await expect(card).toBeVisible();
  await expect(card).toHaveCSS("border-top-width", "3px");
  expect(await card.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe("none");

  const cardBefore = await card.boundingBox();
  await page.getByRole("button", { name: "sign in" }).first().click();

  // A `<dialog>` without `open` is hidden outright by the UA stylesheet, so the
  // route changes and the reader sees nothing happen.
  const dialog = page.locator("dialog.modal");
  await expect(dialog).toBeVisible();

  // The modal lays over the card. If it wraps the card instead, `.home` stops
  // being a direct child of `.app`, loses its height, and the page jumps.
  expect(await card.boundingBox()).toEqual(cardBefore);

  // Every way in the modal offers: a mailed code by default, a password,
  // or a passkey.
  await expect(dialog.getByRole("button", { name: "send code" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "use a passkey" })).toBeVisible();

  // The dev worker signs a known email in outright rather than mailing a code,
  // which is the only way in for an account with no password set.
  await dialog.getByLabel("Email address").fill(email);
  await dialog.getByRole("button", { name: "send code" }).click();
  await expect(page.locator(".login-email")).toHaveText(email);

  await page.getByRole("button", { name: "sign out" }).click();
  await expect(page.locator(".login-signin")).toBeVisible();

  await page.getByRole("button", { name: "sign in" }).first().click();
  await dialog.getByLabel("Email address").fill(email);
  await dialog.getByLabel("Password").fill(PASSWORD);
  // Each field has to survive the other: a form reporting both as one message
  // writes a stale value back over whichever was edited first.
  await expect(dialog.getByLabel("Email address")).toHaveValue(email);
  await expect(dialog.getByLabel("Password")).toHaveValue(PASSWORD);

  const submit = dialog.getByRole("button", { name: "sign in" });
  // Enabled only once both fields reached the Model, which is the real signal
  // that the form is wired rather than merely rendered.
  await expect(submit).toBeEnabled();
  await submit.click();

  // The session response carries a `set-cookie` the browser hides from `fetch`;
  // a client that requires it to decode never gets past here. Landing anywhere
  // but the clubs card means signing in did not move the route.
  await expect(page.locator(".login-email")).toHaveText(email);
  await expect(dialog).toHaveCount(0);

  // A club is reached by its URL now, so the entry is a link and the click has
  // to leave the address bar pointing at the club.
  await page.locator(".home-club-list").getByRole("link", { name: DISPLAY_NAME }).click();
  await expect(page).toHaveURL(new RegExp(`/clubs/${REF_PATTERN}$`, "u"));

  // A club reference is `slug-publicId`; a bare publicId answers 404 and the
  // club never resolves. A club with a book *is* the workspace — there is no
  // catalog page in between — and nothing has cached this book, so opening it
  // has to download it first.
  await expect(page.locator(".app > .topbar")).toBeVisible();
  await expect(page.locator(".topbar h1")).toHaveText(DISPLAY_NAME);
  await expect(page.locator(".epub-container iframe").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".page-count")).toContainText("/", { timeout: 30_000 });
  // The reader and the notes pane sit side by side rather than stacked.
  await expect(page.locator(".split-pane")).toHaveCount(2);
  await expect(page.locator(".split-divider")).toBeVisible();
  // Every overlay the workspace header opens, over the book.
  await page.getByRole("button", { name: "open info" }).click();
  await expect(page.locator("dialog.modal.home-info-panel[open]")).toBeVisible();
  await page.getByRole("button", { name: "close" }).click();
  await expect(page.locator("dialog.modal")).toHaveCount(0);

  const accountSecurity = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/me/passkeys",
  );
  await page.getByRole("button", { name: "settings" }).click();
  await expect(page.locator("dialog.modal[open]")).toBeVisible();
  expect((await accountSecurity).status()).toBe(200);
  await expect(page.locator(".toast--error")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog.modal")).toHaveCount(0);

  await page.getByRole("button", { name: /people online/u }).click();
  await expect(page.locator("dialog.modal[open]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog.modal")).toHaveCount(0);

  // A club URL is a place, not a screen the app happened to be showing: a reload
  // has to land back on the book, and the way out has to be the browser's own
  // back button. Neither worked while the route lived only in the Model.
  const clubUrl = page.url();
  await page.reload();
  await expect(page.locator(".app > .topbar")).toBeVisible();
  await expect(page.locator(".topbar h1")).toHaveText(DISPLAY_NAME);
  await expect(page.locator(".epub-container iframe").first()).toBeVisible({ timeout: 30_000 });

  await page.goBack();
  await expect(page.locator(".home-card")).toBeVisible();
  // A reload is where the session cookie has to carry the reader: the app has to
  // ask who is signed in, or a returning reader is shown the signed-out page
  // with a perfectly good cookie in hand.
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
  await expect(page.getByText("Sign in to open this club.")).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "sign in" });
  await dialog.getByLabel("Email address").fill(`invited-${ulid().toLowerCase()}@example.com`);
  await dialog.getByRole("button", { name: "send code" }).click();

  await expect(page.locator(".topbar h1")).toHaveText(DISPLAY_NAME);
  await expect(page.locator(books.epub.ready).first()).toBeVisible({ timeout: 30_000 });
  await expect(page, "the spent invite leaves the address bar").toHaveURL(
    new RegExp(`/clubs/${ref}$`, "u"),
  );

  await page.getByRole("button", { name: /show group/iu }).click();
  const roles = page.getByRole("dialog", { name: "group" }).locator(".invite-person-role");
  await expect(roles, "the reader joined the owner as a member").toHaveCount(2);
  await expect(roles.filter({ hasText: "member" })).toHaveCount(1);
});
