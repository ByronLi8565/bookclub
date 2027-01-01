import { readFile } from "node:fs/promises";
import {
  test as base,
  expect,
  type BrowserContext,
  type FrameLocator,
  type Locator,
  type Page,
} from "@playwright/test";
import { ulid } from "ulidx";
import { groupUrlName } from "../../src/shared/groupUrls.ts";
import type { GroupSummary } from "../../src/shared/types/groups.ts";
import { UPLOAD_FILE_FIELD } from "../../src/shared/http/uploads.ts";
import { targetBaseUrl } from "../src/ports.ts";
import { makeNotesSurface, type NoteSession } from "../src/surfaces/notes.ts";

const BASE_URL = targetBaseUrl("browser");

/** wrangler dev closes an idle keep-alive socket after 5 s unannounced, so a test's first API
 *  request can fail as ECONNRESET. `maxRetries` retries that error and nothing else. */
const STALE_CONNECTION_RETRIES = 1;

/** `expect` for anything the worker, a book's renderer, or another browser has to produce first. */
export const eventually = expect.configure({ timeout: 30_000 });

interface Reader {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly identity: BrowserIdentity;
}

interface JourneyFixtures {
  /** Signs another reader in to a browser of their own, closed when the journey ends.
   * `joins` admits them to a club through an invite from the journey's own `page`. */
  newReader(label: string, options?: { email?: string; joins?: string }): Promise<Reader>;
}

/** Every journey's `test`: its contexts, and any it opens, retry a stale socket. */
export const test = base.extend<JourneyFixtures>({
  newReader: async ({ browser, page: ownerPage }, use) => {
    const contexts: BrowserContext[] = [];
    await use(async (label, { email, joins } = {}) => {
      const context = await browser.newContext();
      contexts.push(context);
      const identity = await authenticateContext(context, label, email);
      if (joins) await joinGroup(ownerPage.context(), context, joins);
      return { context, page: await context.newPage(), identity };
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
  browser: [
    async ({ browser }, use) => {
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        // Every other request method sends through `fetch`.
        const fetch = context.request.fetch.bind(context.request);
        context.request.fetch = (target, init) =>
          fetch(target, { maxRetries: STALE_CONNECTION_RETRIES, ...init });
        return context;
      };
      await use(browser);
    },
    { scope: "worker" },
  ],
});

export const books = {
  pdf: {
    file: new URL("../../assets/moby-dick.pdf", import.meta.url),
    contentType: "application/pdf",
    title: "Moby Dick",
    ready: ".pdf-page canvas",
  },
  epub: {
    file: new URL("../../assets/dorian.epub", import.meta.url),
    contentType: "application/epub+zip",
    title: "The Picture of Dorian Gray",
    ready: ".reader-surface .epub-container iframe",
  },
} as const;

export type Book = (typeof books)[keyof typeof books];

export interface BrowserIdentity {
  id: string;
  email: string;
  name: string;
}

export async function authenticateContext(
  context: BrowserContext,
  label = "workspace",
  email = `${label}-${ulid().toLowerCase()}@example.com`,
): Promise<BrowserIdentity> {
  const auth = await context.request.post("/auth/start", { data: { email } });
  expect(auth.ok(), "dev auth creates a real browser session").toBe(true);
  // SAFETY: the checked successful auth response uses the test harness identity envelope.
  const { token, user } = (await auth.json()) as { token: string; user: BrowserIdentity };
  // Local WebKit will not retain the production Secure cookie over HTTP, so
  // install the public dev-auth token in the browser jar used by the SPA.
  await context.addCookies([
    { name: "bc_session", value: token, url: BASE_URL, httpOnly: true, sameSite: "Lax" },
  ]);
  return user;
}

export async function createClub(
  context: Pick<BrowserContext, "request">,
  displayName: string,
): Promise<{ group: GroupSummary; ref: string }> {
  const created = await context.request.post("/groups", { data: { displayName } });
  expect(created.status(), "the signed-in user can create a club").toBe(201);
  // SAFETY: the checked successful group creation response uses the shared group envelope.
  const { group } = (await created.json()) as { group: GroupSummary };
  return { group, ref: groupUrlName(group) };
}

export async function seedWorkspace(
  context: BrowserContext,
  book: Book = books.pdf,
): Promise<{ group: GroupSummary; ref: string; owner: BrowserIdentity; sourceId: string }> {
  const owner = await authenticateContext(context, "owner");
  const { group, ref } = await createClub(context, "Workspace Regression Club");
  const sourceId = await uploadBook(context, ref, book);
  return { group, ref, owner, sourceId };
}

/** Uploads are multipart, so the media type rides on the part rather than on the request. */
export function uploadPart(buffer: Buffer, mimeType: string, name: string) {
  return { [UPLOAD_FILE_FIELD]: { name, mimeType, buffer } };
}

/** Adds a book through the public endpoint, from a file or from bytes a journey made up. */
export async function uploadBook(
  context: Pick<BrowserContext, "request">,
  ref: string,
  { file, contentType, title }: { file: URL | Buffer; contentType: string; title: string },
): Promise<string> {
  const bytes = Buffer.isBuffer(file) ? file : await readFile(file);
  const uploaded = await context.request.put(`/groups/${ref}/book`, {
    multipart: uploadPart(bytes, contentType, title),
    headers: { "X-Source-Title": encodeURIComponent(title) },
  });
  expect(uploaded.ok(), "the club has a real book to lay out").toBe(true);
  // SAFETY: the checked successful upload response contains its content hash.
  const { hash } = (await uploaded.json()) as { hash: string };
  return hash;
}

async function joinGroup(
  ownerContext: BrowserContext,
  memberContext: BrowserContext,
  ref: string,
): Promise<void> {
  const invite = await ownerContext.request.post(`/groups/${ref}/invite-link`);
  expect(invite.ok(), "the owner can create an invite for browser setup").toBe(true);
  // SAFETY: the checked successful invite response contains the invite token.
  const { token } = (await invite.json()) as { token: string };
  const joined = await memberContext.request.post(`/groups/${ref}/join`, { data: { token } });
  expect(joined.ok(), "the second browser joins the club through its invite").toBe(true);
}

export async function openWorkspace(
  page: Page,
  ref: string,
  ready: string = books.pdf.ready,
): Promise<void> {
  await page.goto(`/clubs/${ref}`);
  await eventually(page.locator(ready)).toBeVisible();
  await eventually(page.locator(".note-panel")).toBeVisible();
  await expect(page.locator(".split-divider, .pager-tabs").first()).toBeVisible();
}

/** Seeds a club around one book and opens it, as its owner. */
export async function openClub(page: Page, book: Book = books.pdf) {
  const club = await seedWorkspace(page.context(), book);
  await openWorkspace(page, club.ref, book.ready);
  return club;
}

/** The club's own dialog, on one of its pages. */
export async function openClubDialog(
  page: Page,
  tab: "People" | "Books" | "Images",
): Promise<Locator> {
  if (page.viewportSize()!.width > 720) await page.getByTitle("Club", { exact: true }).click();
  else {
    await page.getByTitle("More", { exact: true }).click();
    await page.getByRole("menuitem", { name: "People" }).click();
  }
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: tab }).click();
  return dialog;
}

/** A club keeps settings in its menu; home shows the button itself. */
export async function clickSettings(page: Page): Promise<void> {
  const opener = page
    .locator('.topbar [title="More"], .home-top-buttons [title="Settings"]')
    .first();
  await opener.click();
  const item = page.getByRole("menuitem", { name: "Settings" });
  if ((await opener.getAttribute("title")) === "More") await item.click();
}

export async function openSettings(
  page: Page,
  tab: "Account" | "You" | "Notes" | "Reading" | "Theme",
): Promise<Locator> {
  await clickSettings(page);
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("tab", { name: tab }).click();
  return dialog;
}

export async function switchBook(page: Page, book: Book): Promise<void> {
  await page.getByTitle("Switch book").click();
  await page.getByTitle(new RegExp(`Open ${book.title}`, "u")).click();
  await eventually(page.locator(book.ready)).toBeVisible();
}

/** Zoom or text size, fit and layout, which on a phone are in the header's one menu. */
export async function openViewControls(page: Page): Promise<void> {
  if (await page.locator(".view-controls").isVisible()) return;
  await page
    .locator('[title="Text size and layout"], .more-menu:not(.topbar-club *) > button')
    .first()
    .click();
  await expect(page.locator(".view-controls")).toBeVisible();
}

/** Renames from the book menu: the menu's entry, the field it opens, and the new name. */
export async function rename(page: Page, kind: "club" | "book", name: string): Promise<void> {
  await page.getByTitle("Switch book").click();
  await page.getByRole("menuitem", { name: `Rename ${kind}` }).click();
  const field = page.getByLabel(`${kind === "club" ? "club name" : "book title"}`);
  await field.fill(name);
  await field.press("Enter");
}

/** Picks a file in the open "Add a book" dialog, as far as its inspection. */
export async function pickUpload(
  page: Page,
  file: Parameters<Locator["setInputFiles"]>[0],
): Promise<Locator> {
  const dialog = page.getByRole("dialog", { name: "add a book" });
  await dialog.locator('input[type="file"]').setInputFiles(file);
  return dialog;
}

/** Offered once the chosen file has been inspected and can be read. */
export const addBookButton = (view: Locator): Locator =>
  view.getByRole("button", { name: "add book" });

/** Sends the inspected file, which closes the dialog or page it is in and opens the book. */
export async function finishUpload(view: Locator, book: Book): Promise<void> {
  await addBookButton(view).click();
  await expect(view).toHaveCount(0);
  await eventually(
    view.page().locator(book.ready),
    "the accepted book opens in the reader",
  ).toBeVisible();
}

/** The club's note socket, opened as whoever `context` is signed in as. */
export async function connectNotes(context: BrowserContext, groupId: string): Promise<NoteSession> {
  const session = (await context.cookies()).find(({ name }) => name === "bc_session");
  if (!session) throw new Error("The context has no session cookie");
  return makeNotesSurface(BASE_URL).connect(groupId, {
    user: { id: "", email: "", name: "" },
    cookie: `bc_session=${session.value}`,
  });
}

export async function selectPdfText(page: Page): Promise<void> {
  await eventually(page.locator(".textLayer span").first()).toBeVisible();
  await page
    .locator(".textLayer")
    .first()
    .evaluate((layer) => {
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      let startNode: Node | null = null;
      let startOffset = 0;
      let endNode: Node | null = null;
      let endOffset = 0;
      let length = 0;
      for (let node = walker.nextNode(); node && length < 12; node = walker.nextNode()) {
        const text = node.textContent ?? "";
        const offset = startNode ? 0 : text.search(/\S/u);
        if (offset < 0 || offset >= text.length) continue;
        startNode ??= node;
        if (node === startNode) startOffset = offset;
        endNode = node;
        endOffset = Math.min(text.length, offset + (12 - length));
        length += endOffset - offset;
      }
      if (!startNode || !endNode || length === 0) throw new Error("No selectable PDF text");
      const range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
}

/** The one composer, whatever it writes: a note, a reply, or an edit. */
export const composer = (page: Page): Locator => page.locator(".note-composer");

export async function chooseNoteAction(
  note: Locator,
  name: "Edit" | "Delete note" | "Hide" | "Unhide" | "Hide for everyone" | "Unhide for everyone",
): Promise<void> {
  await note.getByRole("button", { name: /^More for note/u }).click();
  await note.getByRole("menuitem", { name, exact: true }).click();
}

export async function openNoteFilter(page: Page): Promise<Locator> {
  await page.getByTitle("Note filters").click();
  const filter = page.getByLabel("Filter notes");
  await expect(filter, "opening the filters is ready for typing").toBeFocused();
  return filter;
}

export async function beginNote(page: Page): Promise<{ compose: Locator; editor: Locator }> {
  await selectPdfText(page);
  await page.getByTitle("Add a note on this selection").click();
  const compose = composer(page);
  const editor = compose.locator(".note-editor-input");
  await expect(editor).toBeVisible();
  return { compose, editor };
}

/** The visible book's content document. Pagination measurement keeps a second,
 * offscreen rendition under <body>; only the one inside the reader surface is read. */
export async function epubFrame(page: Page): Promise<FrameLocator> {
  const visibleFrame = page.locator(books.epub.ready).first();
  await eventually(visibleFrame).toBeVisible();
  const frame = visibleFrame.contentFrame();
  await frame.locator("body").waitFor();
  return frame;
}

/** `passage` picks a different run of text: re-selecting the range the book
 * already holds changes nothing, so the reader rightly sees no new selection. */
export async function selectEpubText(page: Page, passage = 0): Promise<void> {
  const frame = await epubFrame(page);
  await frame.locator("body").evaluate((body, skip) => {
    const wanted = 80;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    for (let skipped = -1; node; node = walker.nextNode()) {
      if ((node.textContent?.trim().length ?? 0) >= 8 && ++skipped === skip) break;
    }
    if (!node?.textContent) throw new Error("No selectable EPUB text");
    const start = node.textContent.search(/\S/u);
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, Math.min(node.textContent.length, start + wanted));
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, passage);
}

/** Highlights paint into the page for a PDF and inside the content document for an EPUB. */
export async function paintedHighlights(page: Page): Promise<number> {
  const inPage = await page.locator(".bc-highlight").count();
  if (inPage > 0 || (await page.locator(books.epub.ready).count()) === 0) return inPage;
  return (await epubFrame(page)).locator(".bc-highlight").count();
}

export function currentPage(page: Page): Promise<number | null> {
  return page.locator(".page-count").evaluate((element) => {
    const match = element.textContent?.match(/(\d+)\s*\/\s*(\d+)/u);
    return match ? Number(match[1]) : null;
  });
}

export async function turnForward(page: Page): Promise<number | null> {
  const before = await currentPage(page);
  await page.locator(".reader-page-turn--next").click();
  await eventually.poll(() => currentPage(page)).not.toBe(before);
  return currentPage(page);
}

/** Fails a journey on console, transport, and server errors that its own assertions miss. */
export function watchForUnexpectedBrowserFailures(page: Page) {
  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    // epub.js copies a book's inline scripts into a deliberately scriptless
    // sandbox. WebKit reports each refused script as a console error even
    // though blocking it is the reader's security contract.
    if (
      message.text().includes("Blocked script execution") &&
      message.text().includes("allow-scripts")
    ) {
      return;
    }
    failures.push(`console error: ${message.text()}`);
  });
  page.on("requestfailed", (request) => {
    const reason = request.failure()?.errorText ?? "unknown failure";
    // A request the page itself abandoned — a reload, or a superseded fetch
    // interrupted on navigation — is not a transport fault. Chromium names it
    // ERR_ABORTED; WebKit names it "cancelled".
    if (!reason.includes("ERR_ABORTED") && reason !== "cancelled") {
      failures.push(`request failed: ${request.method()} ${request.url()} (${reason})`);
    }
  });
  page.on("response", (response) => {
    if (response.status() >= 500) {
      failures.push(
        `server error: ${response.status()} ${response.request().method()} ${response.url()}`,
      );
    }
  });
  return async () => {
    await expect(page.locator(".toast--error"), "the journey raises no error toast").toHaveCount(0);
    expect(failures, "the journey raises no browser, console, transport, or server error").toEqual(
      [],
    );
  };
}
