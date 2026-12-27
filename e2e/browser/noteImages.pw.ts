import { readFile } from "node:fs/promises";
import { expect, type Locator } from "@playwright/test";
import { beginNote, openWorkspace, seedWorkspace, test } from "./browserSupport.ts";

const PICTURE = new URL("../../public/icon-192.png", import.meta.url);

/** Pastes a PNG as the clipboard would: a paste event carrying one image file. */
async function pasteImage(editor: Locator): Promise<void> {
  const bytes = [...(await readFile(PICTURE))];
  await editor.evaluate((element, picture) => {
    const data = Uint8Array.from(picture);
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([data], "picture.png", { type: "image/png" }));
    element.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }),
    );
  }, bytes);
}

function widthPercent(image: Locator): Promise<number> {
  return image.evaluate((element) => Number(element.style.width.replace(/%$/u, "")));
}

test("Notes · a pasted image uploads, resizes, and publishes at the chosen width", async ({
  page,
}) => {
  const { ref } = await seedWorkspace(page.context());
  await openWorkspace(page, ref);
  const { compose, editor } = await beginNote(page);
  await editor.pressSequentially("A note with a picture");

  await pasteImage(editor);
  const image = compose.locator("note-image");
  await expect(image, "the pasted image appears in the draft at once").toHaveCount(1);
  await expect(image.locator("img"), "the draft shows the picture").not.toHaveJSProperty(
    "naturalWidth",
    0,
  );
  await expect(compose.getByRole("button", { name: "Publish" })).toBeEnabled({ timeout: 30_000 });

  const handle = image.getByRole("button", { name: "Resize image" });
  const box = await image.boundingBox();
  const grip = await handle.boundingBox();
  if (!box || !grip) throw new Error("the image widget did not lay out");
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x - box.width / 2, grip.y + grip.height / 2, { steps: 8 });
  await expect(
    image.locator(".note-editor-image-size"),
    "the drag previews its width",
  ).toBeVisible();
  await page.mouse.up();
  await expect.poll(() => widthPercent(image), { message: "dragging narrows it" }).toBeLessThan(75);

  await handle.focus();
  const dragged = await widthPercent(image);
  await page.keyboard.press("ArrowLeft");
  await expect
    .poll(() => widthPercent(image), { message: "the arrow keys step the width too" })
    .toBe(dragged - 5);
  const chosen = await widthPercent(image);

  await compose.getByRole("button", { name: "Publish" }).click();
  const published = page
    .locator(".note-result")
    .filter({ hasText: "A note with a picture" })
    .locator("note-image");
  await expect(published, "the image publishes with the note").toHaveCount(1, { timeout: 30_000 });
  await expect
    .poll(() => widthPercent(published), { message: "at the width the author chose" })
    .toBe(chosen);

  await openWorkspace(page, ref);
  await expect(published).toHaveCount(1, { timeout: 30_000 });
  await expect
    .poll(() => widthPercent(published), { message: "the width survives a reload" })
    .toBe(chosen);
  await expect(
    published.locator("img"),
    "a reader who never opened the composer still sees the picture",
  ).not.toHaveJSProperty("naturalWidth", 0);
  await expect(
    published.getByRole("button", { name: "Remove image" }),
    "a published image has no editing chrome",
  ).toBeHidden();
});

test("Notes · removing a pasted image takes it out of the note but keeps the text", async ({
  page,
}) => {
  const { ref } = await seedWorkspace(page.context());
  await openWorkspace(page, ref);
  const { compose, editor } = await beginNote(page);
  await editor.pressSequentially("Words that stay");

  await pasteImage(editor);
  const image = compose.locator("note-image");
  await expect(compose.getByRole("button", { name: "Publish" })).toBeEnabled({ timeout: 30_000 });
  await image.hover();
  await image.getByRole("button", { name: "Remove image" }).click();
  await expect(image, "the image leaves the draft").toHaveCount(0);

  await editor.press("ControlOrMeta+z");
  await expect(image.locator("img"), "undo brings the picture back").not.toHaveJSProperty(
    "naturalWidth",
    0,
  );
  await image.hover();
  await image.getByRole("button", { name: "Remove image" }).click();
  await expect(image).toHaveCount(0);

  await compose.getByRole("button", { name: "Publish" }).click();
  const note = page.locator(".note-result").filter({ hasText: "Words that stay" });
  await expect(note, "the text publishes on its own").toBeVisible({ timeout: 30_000 });
  await expect(note.locator("note-image")).toHaveCount(0);
});

test("Notes · abandoning an edit leaves the posted note's image where it was", async ({ page }) => {
  // The club's owner may delete any image, so nothing but the composer's own
  // restraint protects the picture here.
  const { ref } = await seedWorkspace(page.context());
  await openWorkspace(page, ref);
  const { compose, editor } = await beginNote(page);
  await editor.pressSequentially("A picture worth keeping");
  await pasteImage(editor);
  await expect(compose.getByRole("button", { name: "Publish" })).toBeEnabled({ timeout: 30_000 });
  await compose.getByRole("button", { name: "Publish" }).click();
  const note = page.locator(".note-result").filter({ hasText: "A picture worth keeping" });
  await expect(note.locator("note-image")).toHaveCount(1, { timeout: 30_000 });

  const editing = page.locator(".note.editing");
  await note.getByRole("button", { name: "edit", exact: true }).click();
  await expect(editing.locator("note-image")).toHaveCount(1);
  await editing.getByRole("button", { name: "Cancel" }).click();
  await expect(editing).toHaveCount(0);

  await note.getByRole("button", { name: "edit", exact: true }).click();
  await editing.locator("note-image").hover();
  await editing.getByRole("button", { name: "Remove image" }).click();
  await expect(editing.locator("note-image")).toHaveCount(0);
  await editing.getByRole("button", { name: "Cancel" }).click();
  await expect(editing).toHaveCount(0);

  await openWorkspace(page, ref);
  await expect(note.locator("note-image"), "the note still shows its image").toHaveCount(1, {
    timeout: 30_000,
  });
  await expect(note.locator("img"), "and the picture still loads").not.toHaveJSProperty(
    "naturalWidth",
    0,
  );
});

test("Notes · following a reference brings the note it names into view", async ({ page }) => {
  const { ref } = await seedWorkspace(page.context());
  await openWorkspace(page, ref);
  const first = await beginNote(page);
  await first.editor.pressSequentially("The note being cited");
  await first.compose.getByRole("button", { name: "Publish" }).click();
  const cited = page.locator("#note-1");
  await expect(cited).toBeVisible({ timeout: 30_000 });

  const second = await beginNote(page);
  for (let line = 0; line < 40; line += 1) {
    await second.editor.pressSequentially("filler");
    await second.editor.press("Enter");
  }
  await second.editor.pressSequentially("As said in [[1]] ");
  await second.compose.getByRole("button", { name: "Publish" }).click();
  const reference = page.locator("#note-2 .note-ref");
  await reference.scrollIntoViewIfNeeded({ timeout: 30_000 });
  await expect(cited).not.toBeInViewport();

  await reference.click();
  await expect(cited).toBeInViewport();
});
