// @vitest-environment jsdom

import { Story } from "foldkit/test";
import { describe, expect, it } from "vitest";
import {
  CancelledBookFieldEdit,
  ChangedBookFieldDraft,
  CommittedBookFieldEdit,
  CompletedBookInspection,
  FailedBookInspection,
  FailedBookUpload,
  SelectedBookFile,
  StartedBookFieldEdit,
  SubmittedBookUpload,
  UploadBook,
  type UploadModel,
  canUploadBook,
  initialUploadModel,
  updateUpload,
  type InspectedBook,
} from "../../client/foldkit/upload.ts";

const groupRef = "parity-club-abc123";

const book: InspectedBook = {
  token: "book-token",
  fileName: "dorian-gray.epub",
  fileSize: 1024,
  kind: "epub",
  contentType: "application/epub+zip",
  title: "The Picture of Dorian Gray",
  author: "Oscar Wilde",
  wordCount: 1234,
  cover: null,
  health: {
    status: "ok",
    capabilities: {
      selectableText: true,
      textAnchors: true,
      rectAnchors: true,
      pageNavigation: false,
    },
    issues: [],
  },
};

const unreadable: InspectedBook = {
  ...book,
  health: {
    status: "error",
    capabilities: null,
    issues: [{ code: "no_text_layer", message: "This PDF has no text layer.", page: null }],
  },
};

const chosenFile = (): File =>
  new File(["book bytes"], "dorian-gray.epub", { type: "application/epub+zip" });

const picked = (from: UploadModel = initialUploadModel()): UploadModel =>
  updateUpload(from, SelectedBookFile({ file: chosenFile() }))[0];

const tokenOf = (model: UploadModel): string => {
  if (model.inspectingToken === null) throw new Error("no inspection in flight");
  return model.inspectingToken;
};

const ready = (inspected: InspectedBook = book): UploadModel => ({
  ...initialUploadModel(),
  status: "ready",
  inspected,
});

describe("Foldkit upload stories", () => {
  it("reports the unsupported file the way the drop zone reads it", () => {
    const checking = picked();
    const [model] = updateUpload(
      checking,
      FailedBookInspection({
        token: tokenOf(checking),
        reason: "unsupported_type",
        message: "Unsupported file — choose an EPUB or PDF.",
      }),
    );
    expect(model.status).toBe("idle");
    expect(model.inspected).toBeNull();
    expect(model.error).toBe("Unsupported file — choose an EPUB or PDF.");
  });

  it("preserves a concise inspection reason in the modal", () => {
    const message =
      "Couldn't inspect “book.pdf”. Text inspection failed on PDF page 17: invalid font.";
    const checking = picked();
    const [model] = updateUpload(
      checking,
      FailedBookInspection({ token: tokenOf(checking), reason: "read_failed", message }),
    );
    expect(model.error).toBe(message);
    expect(canUploadBook(model)).toBe(false);
  });

  it("uploads the book picked last even when an earlier pick finishes inspecting after it", () => {
    const first = picked();
    const second = picked(first);
    const replacement = { ...book, token: tokenOf(second), title: "The Replacement" };
    const [inspected] = updateUpload(second, CompletedBookInspection({ book: replacement }));
    const [stale] = updateUpload(
      inspected,
      CompletedBookInspection({ book: { ...book, token: tokenOf(first) } }),
    );
    expect(stale.inspected, "the slower first inspection does not replace the second").toEqual(
      replacement,
    );
    const [failedLate] = updateUpload(
      stale,
      FailedBookInspection({ token: tokenOf(first), reason: "read_failed", message: "late" }),
    );
    expect(failedLate, "nor does its late failure").toEqual(stale);

    const [uploading, commands] = updateUpload(failedLate, SubmittedBookUpload({ groupRef }));
    expect(commands.map((command) => command.args)).toEqual([
      {
        groupRef,
        token: replacement.token,
        title: replacement.title,
        author: replacement.author,
        wordCount: replacement.wordCount,
      },
    ]);
    const [stillUploading, none] = updateUpload(
      uploading,
      SelectedBookFile({ file: chosenFile() }),
    );
    expect(none, "a new pick cannot replace a book already on its way up").toEqual([]);
    expect(stillUploading.status).toBe("uploading");
  });

  it("renames the title in place and takes an emptied field as no title at all", () => {
    Story.story(
      updateUpload,
      Story.given(ready()),
      Story.message(StartedBookFieldEdit({ field: "title" })),
      Story.model((model) => expect(model.editDraft).toBe(book.title)),
      Story.message(ChangedBookFieldDraft({ value: "  Dorian Gray  " })),
      Story.message(CommittedBookFieldEdit()),
      Story.model((model) => {
        expect(model.inspected?.title).toBe("Dorian Gray");
        expect(model.editingField).toBeNull();
      }),
      Story.message(StartedBookFieldEdit({ field: "author" })),
      Story.message(ChangedBookFieldDraft({ value: "   " })),
      Story.message(CommittedBookFieldEdit()),
      Story.model((model) => expect(model.inspected?.author).toBeNull()),
      Story.message(StartedBookFieldEdit({ field: "title" })),
      Story.message(ChangedBookFieldDraft({ value: "abandoned" })),
      Story.message(CancelledBookFieldEdit()),
      Story.model((model) => expect(model.inspected?.title).toBe("Dorian Gray")),
    );
  });

  it("leaves a failed upload ready to try again", () => {
    Story.story(
      updateUpload,
      Story.given(ready()),
      Story.message(SubmittedBookUpload({ groupRef })),
      Story.Command.resolve(UploadBook, FailedBookUpload({ message: "boom" })),
      Story.model((model) => {
        expect(model.status).toBe("ready");
        expect(model.inspected).toEqual(book);
      }),
    );
  });

  it("refuses to upload a book whose health came back as an error", () => {
    Story.story(
      updateUpload,
      Story.given(ready(unreadable)),
      Story.model((model) => expect(canUploadBook(model)).toBe(false)),
      Story.message(SubmittedBookUpload({ groupRef })),
      Story.Command.expectNone(),
      Story.model((model) => expect(model.status).toBe("ready")),
    );
  });
});
