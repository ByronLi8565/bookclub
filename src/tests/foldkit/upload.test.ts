// @vitest-environment jsdom

import { Effect, Fiber, Stream } from "effect";
import { strToU8, zipSync } from "fflate";
import { Story } from "foldkit/test";
import { describe, expect, it, vi } from "vitest";
import {
  type AdvancedBookInspection,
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
  UploadedBook,
  type UploadModel,
  canUploadBook,
  initialUploadModel,
  makeUploadSubscriptions,
  updateUpload,
  type InspectedBook,
} from "../../client/foldkit/upload.ts";

const groupRef = "parity-club-abc123";

const book: InspectedBook = {
  token: "book-token",
  fileName: "dorian-gray.epub",
  fileSize: 1024,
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
    issues: [{ code: "no_text_layer", message: "This PDF has no text layer." }],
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

/** Several chapters to every percent, so reporting each chapter would repeat itself. */
const longEpub = (): File => {
  const chapters = Array.from({ length: 300 }, (_, index) => `chapter-${index}`);
  // Under jsdom, only this realm's Uint8Array reads as file contents to fflate.
  const file = (text: string) => Uint8Array.from(strToU8(text));
  const archive = zipSync({
    "META-INF/container.xml": file(
      `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    ),
    "book.opf": file(
      `<package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata><title>Long</title></metadata><manifest>${chapters
        .map((id) => `<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`)
        .join("")}</manifest><spine>${chapters
        .map((id) => `<itemref idref="${id}"/>`)
        .join("")}</spine></package>`,
    ),
    ...Object.fromEntries(
      chapters.map((id) => [
        `${id}.xhtml`,
        file(
          `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${id}</title></head><body><p>one two</p></body></html>`,
        ),
      ]),
    ),
  });
  return new File([archive.slice()], "long.epub", { type: "application/epub+zip" });
};

describe("Foldkit upload stories", () => {
  it("reports the unsupported file the way the drop zone reads it", () => {
    const checking = picked();
    const [model] = updateUpload(
      checking,
      FailedBookInspection({
        token: tokenOf(checking),
        message: "Unsupported file — choose an EPUB or PDF.",
      }),
    );
    expect(model.status).toBe("idle");
    expect(model.inspected).toBeNull();
    expect(model.error).toBe("Unsupported file — choose an EPUB or PDF.");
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
      FailedBookInspection({ token: tokenOf(first), message: "late" }),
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

  it("shows how far the chosen book's inspection has got", async () => {
    const file = longEpub();
    const [checking, [inspect]] = updateUpload(initialUploadModel(), SelectedBookFile({ file }));
    const { bookInspectionProgress } = makeUploadSubscriptions<UploadModel>((model) => model);
    const reported: (typeof AdvancedBookInspection.Type)[] = [];
    const finished = await Effect.runPromise(
      Effect.gen(function* () {
        const listening = yield* bookInspectionProgress
          .dependenciesToStream(bookInspectionProgress.modelToDependencies(checking))
          .pipe(
            Stream.runForEach((message) => Effect.sync(() => reported.push(message))),
            Effect.forkChild({ startImmediately: true }),
          );
        const result = yield* inspect!.effect;
        yield* Effect.promise(() => vi.waitFor(() => expect(reported.at(-1)?.percent).toBe(100)));
        yield* Fiber.interrupt(listening);
        return result;
      }),
    );
    expect(finished).toMatchObject({ book: { wordCount: 600, health: { status: "ok" } } });

    const percents = reported.map(({ percent }) => percent);
    expect(percents.length, "the book is seen part-way through").toBeGreaterThan(2);
    expect(percents, "each report is a step forward").toEqual(
      [...new Set(percents)].toSorted((a, b) => a - b),
    );

    const halfway = reported[Math.floor(reported.length / 2)]!;
    const [advanced] = updateUpload(checking, halfway);
    expect(advanced.inspectedPercent).toBe(halfway.percent);

    const replaced = picked(advanced);
    expect(replaced.inspectedPercent, "a new pick starts from nothing").toBe(0);
    expect(updateUpload(replaced, halfway)[0], "and the old book no longer moves it").toEqual(
      replaced,
    );
  });

  it("keeps a book chosen while an earlier one was still uploading", () => {
    const [uploading] = updateUpload(ready(), SubmittedBookUpload({ groupRef }));
    expect(
      updateUpload(uploading, UploadedBook({ groupRef, token: book.token, sourceId: "hash" }))[0],
    ).toEqual(initialUploadModel());

    const next = ready({ ...book, token: "next-token" });
    for (const reply of [
      UploadedBook({ groupRef, token: book.token, sourceId: "hash" }),
      FailedBookUpload({ token: book.token, message: "boom" }),
    ]) {
      expect(updateUpload(next, reply)[0], reply._tag).toEqual(next);
    }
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
      Story.Command.resolve(UploadBook, FailedBookUpload({ token: book.token, message: "boom" })),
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
