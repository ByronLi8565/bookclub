import { expect, type Locator, type Page } from "@playwright/test";
import {
  beginNote,
  books,
  composer,
  connectNotes,
  eventually,
  openClub,
  openWorkspace,
  seedWorkspace,
  selectEpubText,
  test,
} from "./browserSupport.ts";
import { pdfNoteOp } from "../src/fixtures.ts";

async function noteOnEpub(page: Page, passage: number, text: string): Promise<void> {
  await selectEpubText(page, passage);
  await page.getByTitle("Add a note on this selection").tap();
  const editor = composer(page).locator(".note-editor-input");
  await expect(editor, "the composer is ready for typing").toBeFocused();
  await expect(composer(page), "and wholly on screen").toBeInViewport({ ratio: 1 });
  await expect(page.locator(books.epub.ready), "with the book still behind it").toBeVisible();
  await page.keyboard.type(text);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(composer(page)).toHaveCount(0);
  await expect(
    page.locator(".note-panel .note-body").getByText(text, { exact: true }),
    "posting by keyboard keeps the last words typed",
  ).toHaveCount(1);
}

async function pointOn(page: Page, mark: Locator): Promise<[number, number]> {
  const box = await mark.locator("rect").first().boundingBox();
  if (box === null) throw new Error("the highlight is not on screen");
  return [box.x + box.width / 2, box.y + box.height / 2];
}

test("Conversations · on a phone a tapped EPUB highlight opens its conversation under the book @mobile", async ({
  page,
}) => {
  await openClub(page, books.epub);
  await noteOnEpub(page, 0, "About the title");
  await noteOnEpub(page, 1, "About the author");
  const marks = page.locator(".reader-surface .bc-highlight");
  await eventually(marks).toHaveCount(2);

  const sheet = page.getByRole("region", { name: "Conversation" });
  await expect(sheet).toHaveCount(0);
  await expect(page.locator(".pager-track"), "the book is at rest").toHaveCSS("transform", "none");
  await page.touchscreen.tap(...(await pointOn(page, marks.first())));
  await expect(sheet.getByText("About the title")).toBeInViewport();
  await expect(sheet.getByRole("button", { name: "Previous passage" })).toBeDisabled();

  await sheet.getByRole("button", { name: "Next passage" }).tap();
  await expect(sheet.getByText("About the author")).toBeInViewport();
  await expect(sheet.getByRole("button", { name: "Next passage" })).toBeDisabled();

  await sheet.getByRole("button", { name: "Reply" }).tap();
  await composer(page).locator(".note-editor-input").pressSequentially("Answered from the sheet");
  await composer(page).getByRole("button", { name: "Reply" }).tap();
  await expect(
    sheet.getByText("Answered from the sheet"),
    "a reply comes back to the conversation it joins",
  ).toBeInViewport();

  await sheet.getByRole("button", { name: "Close conversation" }).tap();
  await expect(sheet).toHaveCount(0);
});

test("Conversations · beside the notes a clicked EPUB highlight marks its conversation", async ({
  page,
}) => {
  await openClub(page, books.epub);
  await selectEpubText(page, 0);
  await page.getByTitle("Add a note on this selection").click();
  await expect(composer(page).locator(".note-editor-input")).toBeFocused();
  await page.keyboard.type("About the title");
  await page.keyboard.press("ControlOrMeta+Enter");
  const note = page.locator(".note").filter({ hasText: "About the title" });
  await expect(note).toBeVisible();
  await page.reload();
  const mark = page.locator(".reader-surface .bc-highlight");
  await eventually(mark).toHaveCount(1);
  await expect(note).not.toHaveAttribute("aria-current");

  await page.mouse.click(...(await pointOn(page, mark)));
  await expect(note).toHaveAttribute("aria-current", "true");
  await expect(note).toBeInViewport();
});

test("Conversations · a book's conversations are listed in its order, wherever a new one lands", async ({
  page,
}) => {
  const { group, ref, sourceId } = await seedWorkspace(page.context());
  const notes = await connectNotes(page.context(), group.groupId);
  await notes.applyOperations([40, 3, 12].map((at) => pdfNoteOp(sourceId, at, `On page ${at}`)));
  notes.close();
  await openWorkspace(page, ref);

  const threads = page.locator(".note-thread");
  await eventually(threads).toHaveText([/On page 3/u, /On page 12/u, /On page 40/u]);
  await page.getByTitle("Note filters").click();
  await page.getByRole("button", { name: "All books" }).click();
  await expect(threads, "a list across books stays in the order written").toHaveText([
    /On page 40/u,
    /On page 3/u,
    /On page 12/u,
  ]);
});

test("Conversations · a draft is written in the list where its note will land", async ({
  page,
}) => {
  const { group, ref, sourceId } = await seedWorkspace(page.context());
  const notes = await connectNotes(page.context(), group.groupId);
  await notes.applyOperations(
    Array.from({ length: 9 }, (_, index) => pdfNoteOp(sourceId, index + 2, `Note ${index + 1}`)),
  );
  notes.close();
  await openWorkspace(page, ref);

  const { compose } = await beginNote(page);
  await expect(
    page.locator(".note-thread").first().locator(compose),
    "a note on the first page opens above the later ones",
  ).toBeInViewport({ ratio: 1 });
  await compose.getByRole("button", { name: "Cancel" }).click();

  const last = page.locator(".note-thread").last();
  await last.hover();
  await last.getByRole("button", { name: "Reply" }).click();
  await page.keyboard.type("Under the last note");
  await expect(
    last.locator(compose),
    "a reply at the end is brought wholly into view",
  ).toBeInViewport({ ratio: 1 });
});

test("Conversations · Escape puts away an untouched composer but never written words", async ({
  page,
}) => {
  const { group, ref, sourceId } = await seedWorkspace(page.context());
  const notes = await connectNotes(page.context(), group.groupId);
  await notes.applyOperations([pdfNoteOp(sourceId, 3, "Something to answer")]);
  notes.close();
  await openWorkspace(page, ref);

  await page.getByRole("button", { name: "Reply" }).click();
  await expect(composer(page).getByRole("textbox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(composer(page)).toHaveCount(0);

  await page.getByRole("button", { name: "Reply" }).click();
  await expect(composer(page).getByRole("textbox")).toBeFocused();
  await page.keyboard.type("Half a thought");
  await page.keyboard.press("Escape");
  await expect(composer(page).getByText("Half a thought")).toBeVisible();
});
