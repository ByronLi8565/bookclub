// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import {
  AnsweredReadPrompt,
  ChangedReaderSearch,
  IdentifiedReaderSession,
  ChangedBookmarkColor,
  ClosedReaderMenus,
  ClosedReaderSearch,
  PressedBookmarkButton,
  RequestedReaderSearch,
  RemovedBookmark,
  RestoredReaderBookmarks,
  RestoredReaderPosition,
  SearchedReader,
  FailedReaderSearch,
  SelectedReaderSource,
  makeReaderSlice,
  openReader,
  readerToolsView,
  ReaderWorkspace,
  type ReaderMessage,
} from "../../client/foldkit/reader.ts";
import { PdfSpreadRendered } from "../../client/foldkit/mounts/pdf.ts";
import { MovedEpub, type EpubPlace } from "../../client/foldkit/mounts/epub.ts";
import { epubPageCount } from "../../client/logic/reader/epubPagination.ts";
import { renderFoldkit } from "../parity/render.ts";

const slice = makeReaderSlice();

const update = (
  reader: ReaderWorkspace,
  message: ReaderMessage,
): readonly [ReaderWorkspace, readonly { name: string }[]] =>
  slice.update(reader, message) ?? [reader, []];

const commandNames = (commands: readonly { name: string }[]) =>
  commands.map((command) => command.name);

const account = { userId: "reader-1", groupId: "group-1" };
const epubReader = openReader(
  SelectedReaderSource({ groupRef: "club", sourceId: "source-1", kind: "epub" }),
);
const pdfReader = openReader(
  SelectedReaderSource({ groupRef: "club", sourceId: "source-1", kind: "pdf" }),
);

const highlight = {
  id: "highlight-1",
  anchor: { kind: "epub-cfi" as const, value: "epubcfi(/6/2)" },
};

const place = (cfi: string, page: number, total = 100): EpubPlace => ({
  cfi,
  count: { page, total, percentage: page / total },
  atStart: false,
  atEnd: false,
});

const elsewhere = [
  ["another club", { ...account, groupId: "other-club" }],
  ["another account", { ...account, userId: "other-reader" }],
] as const;

const identified = IdentifiedReaderSession({ ...account, positionPolicy: "prefer-sync" });

describe("reader bookmarks", () => {
  const placed: ReaderWorkspace = {
    ...epubReader,
    ...account,
    position: { kind: "epub", cfi: "epubcfi(/6/8)", percentage: 0.21 },
    bookmarksStatus: "ready",
  };
  const red = {
    groupId: "group-1",
    sourceId: "source-1",
    color: "red" as const,
    position: placed.position!,
    updatedAt: "2026-08-22T12:00:00.000Z",
    deletedAt: null,
  };

  it("waits for restored bookmarks before accepting toolbar changes", () => {
    const pending = { ...placed, bookmarksStatus: "loading" as const };
    const [unchanged, commands] = update(pending, PressedBookmarkButton());

    expect(unchanged).toBe(pending);
    expect(commands).toEqual([]);
  });

  it.each(elsewhere)("ignores the bookmarks of %s for the same book", (_whose, scope) => {
    const current = { ...placed, bookmarksStatus: "loading" as const };
    const [model, commands] = update(
      current,
      RestoredReaderBookmarks({
        ...scope,
        sourceId: current.sourceId,
        bookmarks: [{ ...red, groupId: scope.groupId }],
      }),
    );
    expect(model).toBe(current);
    expect(commands).toEqual([]);
  });

  it("recognizes an EPUB text anchor anywhere in the current page or spread", () => {
    const anchored = {
      ...red,
      position: { kind: "epub" as const, cfi: "epubcfi(/6/8!/4/6)", percentage: 0.21 },
    };
    const bookmarked = {
      ...placed,
      page: 21,
      totalPages: 100,
      position: { kind: "epub" as const, cfi: "epubcfi(/6/8!/4/2)", percentage: 0.21 },
      epubPlace: { ...place("epubcfi(/6/8!/4/2)", 21), endCfi: "epubcfi(/6/8!/4/8)" },
      bookmarks: [anchored],
    };

    const [opened] = update(bookmarked, PressedBookmarkButton());
    expect(opened.openMenu).toBe("bookmark");

    const [adjacent] = update(
      {
        ...bookmarked,
        epubPlace: {
          ...bookmarked.epubPlace,
          cfi: "epubcfi(/6/8!/4/10)",
          endCfi: "epubcfi(/6/8!/4/14)",
        },
      },
      PressedBookmarkButton(),
    );
    expect(adjacent.openMenu).toBeNull();
  });

  describe("on a two-page PDF spread", () => {
    const at = (page: number) => ({
      kind: "pdf" as const,
      page,
      scrollRatio: 0,
      zoom: 100,
      percentage: page / 10,
    });
    const onRight = { ...red, color: "blue" as const, position: at(3) };
    const onLeft = { ...red, color: "green" as const, position: at(2) };
    const spread = (bookmarks: ReaderWorkspace["bookmarks"]) =>
      update(
        { ...pdfReader, ...account, position: at(2), bookmarks, bookmarksStatus: "ready" },
        PdfSpreadRendered({
          sourceId: "source-1",
          pages: [2, 3],
          total: 10,
          atStart: false,
          atEnd: false,
          percentage: 0.2,
          zoom: 100,
        }),
      )[0];

    it("recognizes a bookmark on the right-hand page", () => {
      expect(update(spread([onRight]), PressedBookmarkButton())[0].openMenu).toBe("bookmark");
    });

    it("edits the left-hand bookmark when both pages have one", () => {
      const [, [save]] = slice.update(spread([onRight, onLeft]), RemovedBookmark());
      expect(save?.args).toMatchObject({ oldColor: "green", position: at(2) });
    });

    it("recolors and removes a right-hand bookmark where it was saved", () => {
      for (const edit of [ChangedBookmarkColor({ color: "purple" }), RemovedBookmark()]) {
        const [, [save]] = slice.update(spread([onRight]), edit);
        expect(save?.args).toMatchObject({ oldColor: "blue", position: at(3) });
      }
    });
  });

  it("recolors and removes an EPUB bookmark where it was saved, not at the page's first line", () => {
    const anchored = {
      ...red,
      position: { kind: "epub" as const, cfi: "epubcfi(/6/8!/4/6)", percentage: 0.21 },
    };
    const reading = {
      ...placed,
      position: { kind: "epub" as const, cfi: "epubcfi(/6/8!/4/2)", percentage: 0.21 },
      epubPlace: { ...place("epubcfi(/6/8!/4/2)", 21), endCfi: "epubcfi(/6/8!/4/8)" },
      bookmarks: [anchored],
    };
    for (const edit of [ChangedBookmarkColor({ color: "blue" }), RemovedBookmark()]) {
      const [, [save]] = slice.update(reading, edit);
      expect(save?.args).toMatchObject({ oldColor: "red", position: anchored.position });
    }
  });

  it("does not call every color taken while the book has no place yet", async () => {
    const root = await renderFoldkit<ReaderWorkspace, ReaderMessage>({
      Model: ReaderWorkspace,
      model: { ...epubReader, positionStatus: "loading", bookmarksStatus: "ready" },
      view: (reader, h) =>
        h.div(
          [],
          readerToolsView<ReaderMessage>(
            reader,
            {
              books: [],
              hiddenBooks: new Set(),
              readBooks: new Set(),
              title: null,
              onSelectBook: () => ClosedReaderMenus(),
              onRenameBook: null,
              onRenameClub: null,
              onAddBook: null,
              onChangeLayout: () => ClosedReaderMenus(),
              onCommand: () => ClosedReaderMenus(),
              narrow: false,
              notesHidden: null,
              progressShown: false,
              notePlaces: [],
              colors: { background: "#fff", text: "#000", link: "#00e" },
            },
            h,
          ),
        ),
    });
    const button = root.querySelector<HTMLButtonElement>('[title="Bookmark this location"]');
    expect(button?.disabled).toBe(true);
  });
});

describe("reader search state", () => {
  it("ignores results for the query the reader has already replaced", () => {
    const [typed] = update(epubReader, ChangedReaderSearch({ query: "portrait" }));
    const [searching] = update(typed, RequestedReaderSearch());
    const [replaced] = update(searching, ChangedReaderSearch({ query: "picture" }));
    const [afterLateResult] = update(replaced, SearchedReader({ query: "portrait", matches: [] }));

    expect(afterLateResult.searchQuery).toBe("picture");
    expect(afterLateResult.searchStatus).toBe("idle");
  });

  it("stays on the reader's page when a closed search finishes late", () => {
    const [typed] = update(epubReader, ChangedReaderSearch({ query: "portrait" }));
    const [searching] = update({ ...typed, searchOpen: true }, RequestedReaderSearch());
    const [closed] = update(searching, ClosedReaderSearch());

    const matches = [{ anchor: highlight.anchor, excerpt: "the portrait" }];
    expect(update(closed, SearchedReader({ query: "portrait", matches }))).toEqual([closed, []]);
    expect(update(closed, FailedReaderSearch({ query: "portrait" }))).toEqual([closed, []]);
  });
});

describe("reader pagination", () => {
  it("counts a place as presses through the sections before it", () => {
    const pagination = {
      total: 10,
      divisor: 2,
      offsetByIndex: new Map([
        [0, 0],
        [1, 4],
      ]),
    };
    expect(epubPageCount(pagination, { spineIndex: 1, page: 3 })).toEqual({
      page: 6,
      total: 10,
      percentage: 0.6,
    });
    // Before a measurement lands there is no count to show.
    expect(epubPageCount(null, { spineIndex: 1, page: 3 })).toEqual({
      page: 0,
      total: 0,
      percentage: 0,
    });
  });
});

describe("reader place", () => {
  it.each(elsewhere)("ignores the place of %s in the same book", (_whose, scope) => {
    const current = { ...epubReader, ...account, positionStatus: "loading" as const };
    const [model, commands] = update(
      current,
      RestoredReaderPosition({
        ...scope,
        sourceId: current.sourceId,
        position: { kind: "epub", cfi: "epubcfi(/6/8)", percentage: 0.5 },
      }),
    );
    expect(model).toBe(current);
    expect(commands).toEqual([]);
  });

  it("dates a move only when the reader leaves the page they were on", () => {
    const moved = (cfi: string, endCfi: string) =>
      MovedEpub({ sourceId: epubReader.sourceId, place: { ...place(cfi, 5), endCfi } });
    const saved = { kind: "epub" as const, cfi: "epubcfi(/6/8!/4/6)", percentage: 0.05 };
    const [known] = update(epubReader, identified);
    const [restored] = update(
      known,
      RestoredReaderPosition({ ...account, sourceId: "source-1", position: saved }),
    );

    const [reopened, opening] = update(restored, moved("epubcfi(/6/8!/4/2)", "epubcfi(/6/8!/4/8)"));
    expect(opening, "reopening at the saved place is not reading").toEqual([]);
    expect(reopened.position).toEqual(saved);

    const [turned, turning] = update(reopened, moved("epubcfi(/6/8!/4/10)", "epubcfi(/6/8!/4/14)"));
    expect(turned.moves).toBe(1);
    expect(commandNames(turning)).toEqual(["RecordReaderPosition"]);
  });
});

describe("asking whether a book is read", () => {
  const at = (page: number) =>
    PdfSpreadRendered({
      sourceId: "source-1",
      pages: [page],
      total: 9,
      percentage: page / 9,
      zoom: 100,
      atStart: page === 1,
      atEnd: page === 9,
    });
  const visit = (...pages: number[]) =>
    pages.reduce<ReaderWorkspace>((reader, page) => update(reader, at(page))[0], {
      ...pdfReader,
      ...account,
    });

  it("asks on reaching the last page, not on opening there", () => {
    expect(visit(9).readPrompt).toBe("idle");
    expect(visit(8, 9).readPrompt).toBe("asking");
    expect(visit(8, 9, 9).readPrompt, "a redrawn page keeps the question").toBe("asking");
    expect(visit(8, 9, 8).readPrompt, "turning back takes it away").toBe("idle");
  });

  it("does not ask again once answered", () => {
    const [answered] = update(visit(8, 9), AnsweredReadPrompt());
    const [back] = update(answered, at(8));
    expect(update(back, at(9))[0].readPrompt).toBe("answered");
  });
});
