import { expect, type Page } from "@playwright/test";
import { pdfNoteOp } from "../src/fixtures.ts";
import {
  beginNote,
  books,
  chooseNoteAction,
  composer,
  connectNotes,
  eventually,
  openClubDialog,
  openWorkspace,
  seedWorkspace,
  switchBook,
  uploadBook,
  test,
} from "./browserSupport.ts";

test("Collaboration · an invited reader joins and receives the owner's note live", async ({
  newReader,
  page,
}) => {
  test.setTimeout(60_000);
  const { ref } = await seedWorkspace(page.context());
  await uploadBook(page.context(), ref, books.epub);
  await openWorkspace(page, ref);
  await page.reload();
  await switchBook(page, books.epub);

  const clubDialog = await openClubDialog(page, "People");
  // Recorded rather than read back, to leave this computer's clipboard alone.
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (text) => void (document.body.dataset.copied = text);
  });
  const copiedLink = async () => {
    await clubDialog.getByRole("button", { name: /^Cop(y link|ied)$/u }).click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", /invite=/u);
    return page.locator("body").getAttribute("data-copied");
  };
  const previousLink = await copiedLink();
  await clubDialog.getByRole("button", { name: "Replace link" }).click();
  const confirmation = clubDialog.getByRole("dialog", {
    name: "The current link will stop working.",
  });
  expect(await copiedLink(), "asking to replace the link leaves it working").toBe(previousLink);
  await confirmation.getByRole("button", { name: "Replace link" }).click();
  await expect.poll(copiedLink).not.toBe(previousLink);
  const inviteLink = new URL((await copiedLink()) ?? "");
  expect(
    inviteLink.searchParams.get("book"),
    "the invite points at the owner's open book",
  ).not.toBe(null);
  await clubDialog.getByLabel("close").click();

  await switchBook(page, books.pdf);
  await page.goto(`${inviteLink.pathname}${inviteLink.search}`);
  await eventually(
    page.locator(books.epub.ready),
    "an existing member's link reopens the book it names",
  ).toBeVisible();

  const { page: readerPage } = await newReader("reader");
  await readerPage.goto(`${inviteLink.pathname}${inviteLink.search}`);
  await eventually(
    readerPage.locator(books.epub.ready),
    "joining through the invite opens the linked book first",
  ).toBeVisible();
  await eventually(readerPage.getByRole("heading", { name: "Notes" })).toBeVisible();
  await eventually(
    page.getByLabel(/^Club, 2 online/u),
    "both members join the live group room",
  ).toBeVisible();

  await switchBook(page, books.pdf);
  await switchBook(readerPage, books.pdf);
  const { compose, editor } = await beginNote(page);
  await editor.fill("The owner noticed this passage.");
  await compose.getByRole("button", { name: "Publish" }).click();

  await eventually(
    readerPage.getByText("The owner noticed this passage.", { exact: true }),
    "the invited reader receives the note without refreshing",
  ).toBeVisible();
});

test("Collaboration · reply, edit, and delete converge across two open browsers", async ({
  newReader,
  page,
}) => {
  const { ref } = await seedWorkspace(page.context());
  const { page: readerPage } = await newReader("reader", { joins: ref });
  await Promise.all([openWorkspace(page, ref), openWorkspace(readerPage, ref)]);

  const { compose, editor } = await beginNote(page);
  await editor.fill("Original owner note");
  await compose.getByRole("button", { name: "Publish" }).click();
  await eventually(readerPage.getByText("Original owner note", { exact: true })).toBeVisible();

  const readerRoot = readerPage.locator(".note").filter({ hasText: "Original owner note" }).first();
  await readerRoot.getByRole("button", { name: "Reply" }).click();
  const reply = composer(readerPage);
  await reply.locator(".note-editor-input").fill("Reader reply");
  await reply.getByRole("button", { name: "Reply" }).click();
  await eventually(
    page.getByText("Reader reply", { exact: true }),
    "the reply reaches the owner live",
  ).toBeVisible();

  const ownerRoot = page.locator(".note").filter({ hasText: "Original owner note" }).first();
  await chooseNoteAction(ownerRoot, "Edit");
  const editing = composer(page);
  await editing.locator(".note-editor-input").fill("Edited owner note");
  await editing.getByRole("button", { name: "Save" }).click();
  await eventually(
    readerPage.getByText("Edited owner note", { exact: true }),
    "the owner's edit replaces the reader's live copy",
  ).toBeVisible();

  const editedRoot = page.locator(".note").filter({ hasText: "Edited owner note" }).first();
  await expect(
    editedRoot.getByText("edited", { exact: true }),
    "a changed note says so beside its time",
  ).toBeVisible();
  await chooseNoteAction(editedRoot, "Delete note");
  await editedRoot
    .getByRole("dialog", { name: "Delete this note?" })
    .getByRole("button", { name: "Delete note" })
    .click();
  await eventually(
    readerPage.getByText(/This note was deleted on/u),
    "the deleted parent becomes a tombstone in the other browser",
  ).toBeVisible();
  await expect(
    readerPage.getByText("Reader reply", { exact: true }),
    "deleting a parent preserves its reply",
  ).toBeVisible();
});

test("Collaboration · notes written in two tabs without a connection survive a reload and are sent once there is one", async ({
  newReader,
  page,
}) => {
  const { ref } = await seedWorkspace(page.context());
  let connected = false;
  await page.context().routeWebSocket("**/agents/**", (socket) => {
    if (connected) socket.connectToServer();
    else void socket.close();
  });
  const tabs = [
    { tab: page, text: "Written on the train" },
    { tab: await page.context().newPage(), text: "Written in the other tab" },
  ];
  for (const { tab } of tabs) await openWorkspace(tab, ref);
  for (const { tab, text } of tabs) {
    const { compose, editor } = await beginNote(tab);
    await editor.fill(text);
    await compose.getByRole("button", { name: "Publish" }).click();
    await expect(tab.locator(".note-sync--pending")).toBeVisible();
  }
  await tabs[1].tab.close();

  connected = true;
  await openWorkspace(page, ref);
  for (const { text } of tabs) {
    const note = page.locator(".note").filter({ hasText: text });
    await expect(note).toBeVisible();
    await eventually(note.locator(".note-sync")).toHaveCount(0);
  }

  const { page: readerPage } = await newReader("reader", { joins: ref });
  await openWorkspace(readerPage, ref);
  for (const { text } of tabs)
    await eventually(readerPage.getByText(text, { exact: true })).toBeVisible();
});

test("Collaboration · a note hidden by a reader or by the owner leaves the right lists", async ({
  newReader,
  page,
}) => {
  const { group, ref, sourceId } = await seedWorkspace(page.context());
  const {
    context: readerContext,
    page: readerPage,
    identity: reader,
  } = await newReader("reader", { joins: ref });
  const write = async (context: typeof readerContext, body: string) => {
    const session = await connectNotes(context, group.groupId);
    await session.applyOperations([pdfNoteOp(sourceId, 1, body)]);
    session.close();
  };
  await write(page.context(), "Written by the owner");
  await write(readerContext, "Written by the reader");
  await Promise.all([openWorkspace(page, ref), openWorkspace(readerPage, ref)]);
  const noteOn = (on: Page, text: string) => on.locator(".note").filter({ hasText: text });

  const ownersNote = noteOn(readerPage, "Written by the owner");
  await chooseNoteAction(ownersNote, "Hide");
  await expect(ownersNote).toHaveCount(0);
  await readerPage.reload();
  await eventually(noteOn(readerPage, "Written by the reader")).toBeVisible();
  await expect(ownersNote, "it stays hidden").toHaveCount(0);
  await expect(noteOn(page, "Written by the owner")).toBeVisible();

  const readerDialog = await openClubDialog(readerPage, "Hidden notes");
  await expect(readerDialog).toContainText("Written by the owner");
  await readerDialog.getByRole("button", { name: "Unhide", exact: true }).click();
  await expect(readerDialog).toContainText("No hidden notes");
  await readerDialog.getByLabel("close").click();
  await expect(ownersNote).toBeVisible();

  const readersNote = noteOn(page, "Written by the reader");
  await chooseNoteAction(readersNote, "Hide for everyone");
  await expect(readersNote).toHaveCount(0);
  await expect(noteOn(readerPage, "Written by the reader"), "its author keeps it").toBeVisible();

  const dialog = await openClubDialog(page, "Hidden notes");
  await dialog.getByRole("button", { name: "Unhide for everyone" }).click();
  await dialog.getByLabel("close").click();
  await expect(readersNote).toBeVisible();

  const promoted = await page
    .context()
    .request.put(`/groups/${ref}/members/${reader.id}/role`, { data: { role: "admin" } });
  expect(promoted.ok(), "the owner makes the reader an admin").toBe(true);
  await chooseNoteAction(ownersNote, "Delete note");
  await ownersNote
    .getByRole("dialog", { name: "Delete this note?" })
    .getByRole("button", { name: "Delete note" })
    .click();
  await expect(
    noteOn(page, "Written by the owner"),
    "an admin may delete anyone's note",
  ).toHaveCount(0);
});
