// @vitest-environment jsdom

import { Effect, Fiber, Stream } from "effect";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  getNearestEditorFromDOMNode,
  REDO_COMMAND,
  UNDO_COMMAND,
  type LexicalCommand,
} from "lexical";
import { afterEach, expect, it, vi } from "vitest";
import {
  NoteDraftEditor,
  noteEditor,
  type NoteEditorMessage,
} from "../../client/foldkit/mounts/lexical.ts";

const imageId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

let close = (): Promise<unknown> => Promise.resolve();
afterEach(async () => {
  await close();
  document.body.replaceChildren();
});

/** Opens the composer on `initialBody`, as a reader's undo and writing reach it. */
const openEditor = async (initialBody: string) => {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const messages: NoteEditorMessage[] = [];
  const mounted = NoteDraftEditor({
    initialBody,
    validSeqs: [],
    groupRef: "g1",
    imageUrlBase: "/groups/g1/images",
    extractHashtags: true,
  }).f(element);
  const fiber = Effect.runFork(
    Stream.runForEach(mounted, (message) => Effect.sync(() => void messages.push(message))),
  );
  close = () => Effect.runPromise(Fiber.interrupt(fiber));
  await vi.waitFor(() => expect(messages).not.toHaveLength(0));
  const editor = getNearestEditorFromDOMNode(element)!;

  return {
    element,
    messages,
    draft: () => messages.findLast((message) => message._tag === "ChangedNoteDraft"),
    text: () => editor.read(() => $getRoot().getTextContent()),
    rewrite: (text: string) =>
      editor.update(
        () => {
          const paragraph = $createParagraphNode().append($createTextNode(text));
          $getRoot().clear().append(paragraph);
        },
        { discrete: true },
      ),
    run: async (command: LexicalCommand<void>) => {
      // oxlint-disable-next-line unicorn/no-useless-undefined
      editor.dispatchCommand(command, undefined);
      await Promise.resolve();
    },
  };
};

it("undoes and redoes what the reader wrote, but never the text it opened with", async () => {
  const { rewrite, run, text } = await openEditor("the posted words");
  rewrite("a rewrite");

  await run(UNDO_COMMAND);
  expect(text()).toBe("the posted words");
  await run(UNDO_COMMAND);
  expect(text()).toBe("the posted words");
  await run(REDO_COMMAND);
  expect(text()).toBe("a rewrite");
});

it("undoes past a hashtag that was taken out of the text", async () => {
  const { rewrite, run, text } = await openEditor("before");
  rewrite("a thought ##idea ");
  expect(text()).toBe("a thought ");

  await run(UNDO_COMMAND);
  expect(text()).toBe("before");
});

it("brings back an image as it now is, not as it was mid-upload", async () => {
  const { draft, element, messages, rewrite, run } = await openEditor("");
  URL.createObjectURL = () => "blob:preview";
  URL.revokeObjectURL = () => {};
  const file = new File(["picture"], "shot.png", { type: "image/png" });
  // jsdom has no ClipboardEvent.
  const clipboardData = { items: [{ kind: "file", type: file.type, getAsFile: () => file }] };
  element.dispatchEvent(Object.assign(new Event("paste"), { clipboardData }));
  await vi.waitFor(() => expect(draft()).toMatchObject({ body: "", unresolvedImages: 1 }));
  const upload = messages.findLast((message) => message._tag === "StartedNoteImageUpload");

  rewrite("the picture is gone");
  await Effect.runPromise(noteEditor.finishUpload(upload!.token, imageId));
  await run(UNDO_COMMAND);

  await vi.waitFor(() =>
    expect(draft()).toMatchObject({ body: `[[image:${imageId}]]`, unresolvedImages: 0 }),
  );
  expect(element.querySelector("img")?.getAttribute("src")).toBe(`/groups/g1/images/${imageId}`);
});

it("keeps an image whose upload lands after the composer was re-seeded", async () => {
  const { draft } = await openEditor("> another passage");
  await Effect.runPromise(noteEditor.finishUpload("earlier-token", imageId));
  await vi.waitFor(() => expect(draft()?.body).toBe(`> another passage\n\n[[image:${imageId}]]`));
});
