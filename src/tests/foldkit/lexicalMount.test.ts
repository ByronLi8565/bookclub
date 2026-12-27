// @vitest-environment jsdom
// oxlint-disable no-underscore-dangle

import { Effect, Fiber, Stream } from "effect";
import { $getRoot, REDO_COMMAND, UNDO_COMMAND, type LexicalCommand } from "lexical";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NOTE_EDITOR_INPUT_CLASS,
  NoteDraftEditor,
  noteEditor,
  type NoteEditorMessage,
} from "../../client/foldkit/mounts/lexical.ts";
import {
  NOTE_IMAGE_REMOVED,
  NOTE_IMAGE_RETRIED,
  NOTE_IMAGE_TAG,
  type NoteImageWidget,
} from "../../client/logic/notes/noteImageElement.ts";
import { attachedEditor, writeBody, type LexicalHost } from "./noteEditorSupport.ts";

interface EditorArgs {
  initialBody: string;
  validSeqs: readonly number[];
  groupRef: string;
  imageUrlBase: string;
  extractHashtags: boolean;
}

const defaultArgs: EditorArgs = {
  initialBody: "",
  validSeqs: [],
  groupRef: "g1",
  imageUrlBase: "/groups/g1/images",
  extractHashtags: false,
};

const mountEditor = (element: Element, args: Partial<typeof defaultArgs> = {}) => {
  const messages: NoteEditorMessage[] = [];
  const fiber = Effect.runFork(
    Stream.runForEach(NoteDraftEditor({ ...defaultArgs, ...args }).f(element), (message) =>
      Effect.sync(() => {
        messages.push(message);
      }),
    ),
  );
  return {
    messages,
    drafts: () => messages.filter((message) => message._tag === "ChangedNoteDraft"),
    release: () => Effect.runPromise(Fiber.interrupt(fiber)),
  };
};

/**
 * jsdom has no ClipboardEvent, so the paste is dispatched as a plain Event
 * carrying the `clipboardData` shape the listener reads. Returns whether the
 * default was prevented.
 */
const pasteInto = (element: Element, files: readonly File[]): (() => boolean) => {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  const items = files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file }));
  Object.defineProperty(event, "clipboardData", { value: { items } });
  element.dispatchEvent(event);
  return () => event.defaultPrevented;
};

describe("Lexical Mount", () => {
  let element: HTMLElement;

  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    );
    element = document.createElement("div");
    document.body.appendChild(element);
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("acquires an editor seeded with the initial draft", async () => {
    const mounted = mountEditor(element, { initialBody: "> quoted\n\nplain body" });

    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    expect(mounted.drafts().at(-1)).toMatchObject({ body: "> quoted\n\nplain body" });
    expect(element.classList.contains(NOTE_EDITOR_INPUT_CLASS)).toBe(true);
    expect(element.getAttribute("contenteditable")).toBe("true");

    await mounted.release();
  });

  it("publishes a draft event for each edit, including its image references", async () => {
    const imageId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const mounted = mountEditor(element, { initialBody: `[[image:${imageId}:50]]` });
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    expect(mounted.drafts().at(-1)).toMatchObject({ body: `[[image:${imageId}:50]]` });

    writeBody(attachedEditor(element), "an edited note");

    await vi.waitFor(() =>
      expect(mounted.drafts().at(-1)).toMatchObject({ body: "an edited note" }),
    );

    await mounted.release();
  });

  it("extracts completed hashtags out of the draft when asked", async () => {
    const mounted = mountEditor(element, { extractHashtags: true });
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));

    writeBody(attachedEditor(element), "a thought ##idea ");

    await vi.waitFor(() =>
      expect(
        mounted.messages.find((message) => message._tag === "ExtractedNoteDraftTags"),
      ).toMatchObject({ tags: ["idea"] }),
    );
    expect(mounted.drafts().at(-1)?.body).toBe("a thought");

    await mounted.release();
  });

  it("releases the editor listeners and DOM ownership on teardown", async () => {
    const mounted = mountEditor(element, { initialBody: "before teardown" });
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    const editor = attachedEditor(element);

    await mounted.release();

    expect(element.classList.contains(NOTE_EDITOR_INPUT_CLASS)).toBe(false);
    expect(element.getAttribute("contenteditable")).toBeNull();
    // SAFETY: reading the same Lexical-owned root element property the editor sets on attach.
    expect((element as LexicalHost).__lexicalEditor).toBeFalsy();

    // A discrete update notifies its listeners synchronously, so a listener
    // that survived the release would already have published.
    const published = mounted.messages.length;
    writeBody(editor, "after teardown");
    expect(mounted.messages).toHaveLength(published);
  });

  it("reports a pasted image as a fact and keeps it out of the document", async () => {
    const mounted = mountEditor(element, { groupRef: "club-alpha" });
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    const file = new File([Uint8Array.from([1, 2, 3])], "shot.png", { type: "image/png" });

    const prevented = pasteInto(element, [file]);

    await vi.waitFor(() =>
      expect(mounted.messages.filter((message) => message._tag === "PastedNoteImage")).toHaveLength(
        1,
      ),
    );
    const pasted = mounted.messages.find((message) => message._tag === "PastedNoteImage");
    expect(pasted).toMatchObject({ groupRef: "club-alpha", file });
    // Without this the editor also drops the raw clipboard payload into the note.
    expect(prevented()).toBe(true);

    await mounted.release();
  });

  it("ignores a paste that carries no image", async () => {
    const mounted = mountEditor(element);
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));

    const prevented = pasteInto(element, []);

    // The listener claims and reports an image paste in the same synchronous
    // step, so an unclaimed paste is one it did not report.
    expect(mounted.messages.some((message) => message._tag === "PastedNoteImage")).toBe(false);
    // Ordinary text paste must still reach Lexical.
    expect(prevented()).toBe(false);

    await mounted.release();
  });

  it("stops reporting pastes once the editor is released", async () => {
    const mounted = mountEditor(element);
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    await mounted.release();

    const prevented = pasteInto(element, [
      new File([Uint8Array.from([1])], "shot.png", { type: "image/png" }),
    ]);

    // A live listener claims an image paste synchronously, before it reports it.
    expect(prevented()).toBe(false);
    expect(mounted.messages.some((message) => message._tag === "PastedNoteImage")).toBe(false);
  });

  const widgetIn = (root: Element): NoteImageWidget => {
    // SAFETY: the image node renders the registered widget, whose properties
    // are its declared contract.
    const widget = root.querySelector(NOTE_IMAGE_TAG) as NoteImageWidget | null;
    if (!widget) throw new Error(`no ${NOTE_IMAGE_TAG} rendered: ${root.innerHTML}`);
    return widget;
  };

  const emitFromWidget = (widget: NoteImageWidget, type: string, detail: unknown): void => {
    widget.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  };

  const imageFile = () => new File([Uint8Array.from([1, 2, 3])], "shot.png", { type: "image/png" });

  it("renders an image node as the widget, with the properties the document holds", async () => {
    const imageId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const mounted = mountEditor(element, { initialBody: `[[image:${imageId}:50]]` });
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));

    const widget = widgetIn(element);
    expect(widget.imageId).toBe(imageId);
    expect(widget.width).toBe(50);
    expect(widget.status).toBe("ready");
    expect(widget.src).toBe(`/groups/g1/images/${imageId}`);
    // The widget is one atomic thing to the editor, not editable text.
    expect(widget.getAttribute("contenteditable")).toBe("false");

    await mounted.release();
  });

  it("removes an image from the document", async () => {
    const imageId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const mounted = mountEditor(element, { initialBody: `[[image:${imageId}]]` });
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));

    emitFromWidget(widgetIn(element), NOTE_IMAGE_REMOVED, { imageId });

    await vi.waitFor(() => expect(element.querySelector(NOTE_IMAGE_TAG)).toBeNull());
    await vi.waitFor(() => expect(mounted.drafts().at(-1)).toMatchObject({ body: "" }));

    await mounted.release();
  });

  it("shows a pending image at once, then settles it in place", async () => {
    const mounted = mountEditor(element);
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    vi.stubGlobal("URL", { ...URL, createObjectURL: () => "blob:preview", revokeObjectURL() {} });

    await Effect.runPromise(noteEditor.insertPendingImage("token-1", imageFile()));

    const widget = widgetIn(element);
    expect(widget.status).toBe("uploading");
    expect(widget.src).toBe("blob:preview");
    // An image with no id yet has nothing to write into the note.
    await vi.waitFor(() =>
      expect(mounted.drafts().at(-1)).toMatchObject({ body: "", unresolvedImages: 1 }),
    );

    await Effect.runPromise(
      noteEditor.resolvePendingImage("token-1", "01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    );

    expect(widgetIn(element).status).toBe("ready");
    await vi.waitFor(() =>
      expect(mounted.drafts().at(-1)).toMatchObject({
        body: "[[image:01ARZ3NDEKTSV4RRFFQ69G5FAV]]",
        unresolvedImages: 0,
      }),
    );

    await mounted.release();
  });

  it("keeps a failed upload retryable, with the file the editor kept", async () => {
    const mounted = mountEditor(element);
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    vi.stubGlobal("URL", { ...URL, createObjectURL: () => "blob:preview", revokeObjectURL() {} });

    await Effect.runPromise(noteEditor.insertPendingImage("token-2", imageFile()));
    await Effect.runPromise(noteEditor.failPendingImage("token-2"));
    expect(widgetIn(element).status).toBe("failed");

    emitFromWidget(widgetIn(element), NOTE_IMAGE_RETRIED, { imageId: "" });

    await vi.waitFor(() =>
      expect(
        mounted.messages.some(
          (message) => message._tag === "RetriedNoteImage" && message.token === "token-2",
        ),
      ).toBe(true),
    );
    // Retrying puts it back in flight rather than leaving it marked failed.
    expect(widgetIn(element).status).toBe("uploading");

    await mounted.release();
  });

  const command = async (name: LexicalCommand<void>): Promise<void> => {
    // oxlint-disable-next-line unicorn/no-useless-undefined
    attachedEditor(element).dispatchCommand(name, undefined);
    await Promise.resolve();
  };

  const text = () => attachedEditor(element).read(() => $getRoot().getTextContent());

  it("undoes and redoes what the reader wrote, but never the text it opened with", async () => {
    const mounted = mountEditor(element, { initialBody: "the posted words" });
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    writeBody(attachedEditor(element), "a rewrite");

    await command(UNDO_COMMAND);
    expect(text()).toBe("the posted words");
    await command(UNDO_COMMAND);
    expect(text()).toBe("the posted words");
    await command(REDO_COMMAND);
    expect(text()).toBe("a rewrite");

    await mounted.release();
  });

  it("starts each draft with its own undo history", async () => {
    const first = mountEditor(element, { initialBody: "first draft" });
    await vi.waitFor(() => expect(first.drafts()).not.toHaveLength(0));
    writeBody(attachedEditor(element), "first draft, edited");
    await first.release();
    const second = mountEditor(element, { initialBody: "second draft" });
    await vi.waitFor(() => expect(second.drafts()).not.toHaveLength(0));

    await command(UNDO_COMMAND);

    expect(text()).toBe("second draft");
    await second.release();
  });

  it("undoes past a hashtag that was taken out of the text", async () => {
    const mounted = mountEditor(element, { initialBody: "before", extractHashtags: true });
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    writeBody(attachedEditor(element), "a thought ##idea ");
    await vi.waitFor(() => expect(text()).toBe("a thought "));

    await command(UNDO_COMMAND);

    expect(text()).toBe("before");
    await mounted.release();
  });

  it("brings back an image as it now is, not as it was mid-upload", async () => {
    const imageId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const mounted = mountEditor(element);
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));
    vi.stubGlobal("URL", { ...URL, createObjectURL: () => "blob:preview", revokeObjectURL() {} });
    await Effect.runPromise(noteEditor.insertPendingImage("token-3", imageFile()));
    writeBody(attachedEditor(element), "the picture is gone");
    await Effect.runPromise(noteEditor.resolvePendingImage("token-3", imageId));

    await command(UNDO_COMMAND);

    await vi.waitFor(() =>
      expect(mounted.drafts().at(-1)).toMatchObject({
        body: `[[image:${imageId}]]`,
        unresolvedImages: 0,
      }),
    );
    expect(widgetIn(element).src).toBe(`/groups/g1/images/${imageId}`);

    await mounted.release();
  });

  it("keeps an image whose upload lands after the composer was re-seeded", async () => {
    const imageId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const mounted = mountEditor(element, { initialBody: "> another passage" });
    await vi.waitFor(() => expect(mounted.drafts()).not.toHaveLength(0));

    await Effect.runPromise(noteEditor.resolvePendingImage("earlier-token", imageId));

    await vi.waitFor(() =>
      expect(mounted.drafts().at(-1)?.body).toBe(`> another passage\n\n[[image:${imageId}]]`),
    );
    await mounted.release();
  });
});
