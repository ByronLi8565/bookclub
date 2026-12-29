// @vitest-environment jsdom

import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  ChangedReaderLayout,
  ChangedReaderSearch,
  CommittedReaderSelection,
  IdentifiedReaderSession,
  ChangedBookmarkColor,
  ClosedReaderMenus,
  ClosedReaderSearch,
  JumpedToBookmarkColor,
  PressedBookmarkButton,
  RequestedReaderSearch,
  RemovedBookmark,
  RestoredReaderBookmarks,
  RestoredReaderPosition,
  SearchedReader,
  FailedReaderSearch,
  RequestedPositionSync,
  ShowedReaderSnapshot,
  SelectedReaderSource,
  ShowedReaderHighlights,
  SteppedReaderZoom,
  browserReaderEnvironment,
  makeReaderSlice,
  openReader,
  ReaderWorkspace,
  type ReaderMessage,
} from "../../client/foldkit/reader.ts";
import { PdfSpreadRendered } from "../../client/foldkit/mounts/pdf.ts";
import {
  MovedEpub,
  OpenedEpub,
  RelaidOutEpub,
  type EpubPlace,
} from "../../client/foldkit/mounts/epub.ts";
import { epubPageCount } from "../../client/logic/reader/epubPagination.ts";
import { renderFoldkit } from "../parity/render.ts";

/** The slice owns live library handles, so a test builds its own with a byte
 *  loader that is never reached: nothing here mounts a document. */
const slice = makeReaderSlice({
  ...browserReaderEnvironment,
  loadSource: () => Promise.reject(new Error("not mounted")),
});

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
  spineIndex: 3,
  cfi,
  page: 1,
  count: { page, total, percentage: page / total },
  atStart: false,
  atEnd: false,
});

const elsewhere = [
  ["another club", { ...account, groupId: "other-club" }],
  ["another account", { ...account, userId: "other-reader" }],
] as const;

const identified = IdentifiedReaderSession({ ...account, positionPolicy: "prefer-sync" });

describe("reader annotations", () => {
  it("repaints after a PDF spread rebuilds its panes", () => {
    const [shown] = update(pdfReader, ShowedReaderHighlights({ highlights: [highlight] }));
    const [model, commands] = update(
      shown,
      PdfSpreadRendered({
        sourceId: "source-1",
        pages: [2, 3],
        total: 10,
        atStart: false,
        atEnd: false,
        percentage: 0.2,
        zoom: 100,
      }),
    );
    expect(model.page).toBe(2);
    expect(model.totalPages).toBe(10);
    expect(commandNames(commands)).toEqual(["PaintReaderHighlights"]);
  });

  it("relayouts an EPUB in place but rebuilds a PDF through its element key", () => {
    const [epub, epubCommands] = update(epubReader, ChangedReaderLayout({ layout: "auto" }));
    expect(epub.layout).toBe("auto");
    expect(epub.spreadPaneExpanded).toBe(true);
    expect(commandNames(epubCommands)).toEqual(["SetEpubSpread"]);

    const [single] = update(epub, ChangedReaderLayout({ layout: "single" }));
    expect(single.layout).toBe("single");
    expect(single.spreadPaneExpanded).toBe(true);

    const [pdf, pdfCommands] = update(pdfReader, ChangedReaderLayout({ layout: "auto" }));
    expect(pdf.layout).toBe("auto");
    expect(pdfCommands).toEqual([]);
  });

  it("zooms a PDF through the Model the Mount key is built from", () => {
    const [zoomed] = update(pdfReader, SteppedReaderZoom({ direction: "in" }));
    expect(zoomed.zoomPercent).toBe(pdfReader.zoomPercent * 1.05);

    const [sized, commands] = update(epubReader, SteppedReaderZoom({ direction: "in" }));
    expect(sized.fontSizePoints).toBe(epubReader.fontSizePoints + 2);
    expect(
      commandNames(commands),
      "the relayout itself recounts the pages, so zoom asks for nothing else",
    ).toEqual(["SetEpubFontSize"]);
  });

  it("keeps PDF zoom reversible below 50% and above 400%", () => {
    for (const zoomPercent of [0.1, 40, 500, 10_000]) {
      const reader = { ...pdfReader, zoomPercent };
      const [smaller] = update(reader, SteppedReaderZoom({ direction: "out" }));
      expect(smaller.zoomPercent).toBeGreaterThan(0);
      expect(smaller.zoomPercent).toBeLessThan(zoomPercent);
      const [restored] = update(smaller, SteppedReaderZoom({ direction: "in" }));
      expect(restored.zoomPercent).toBeCloseTo(zoomPercent, 8);
      const [larger] = update(reader, SteppedReaderZoom({ direction: "in" }));
      expect(larger.zoomPercent).toBeGreaterThan(zoomPercent);
    }
  });
});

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

  it("claims the first free color, then opens the current bookmark menu", () => {
    const [, addCommands] = update(placed, PressedBookmarkButton());
    expect(commandNames(addCommands)).toEqual(["SaveReaderBookmark"]);

    const [restored] = update(
      placed,
      RestoredReaderBookmarks({ ...account, sourceId: placed.sourceId, bookmarks: [red] }),
    );
    const [opened, editCommands] = update(restored, PressedBookmarkButton());
    expect(opened.bookmarkMenuOpen).toBe(true);
    expect(editCommands).toEqual([]);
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

  it("changes or removes the color occupying the current location", () => {
    const bookmarked = { ...placed, bookmarks: [red], bookmarkMenuOpen: true };
    const [changed, changeCommands] = update(bookmarked, ChangedBookmarkColor({ color: "blue" }));
    expect(changed.bookmarkMenuOpen).toBe(false);
    expect(commandNames(changeCommands)).toEqual(["SaveReaderBookmark"]);

    const [, removeCommands] = update(bookmarked, RemovedBookmark());
    expect(commandNames(removeCommands)).toEqual(["SaveReaderBookmark"]);
  });

  it("removes a bookmark without waiting on the account", async () => {
    const offline = makeReaderSlice({
      ...browserReaderEnvironment,
      bookmarks: {
        restore: () => Effect.never,
        sync: () => Effect.never,
        set: ({ color, deleted }) =>
          Effect.succeed([{ ...red, color, deletedAt: deleted ? red.updatedAt : null }]),
      },
    });
    const [, [save]] = offline.update({ ...placed, bookmarks: [red] }, RemovedBookmark());
    if (save === undefined) throw new Error("no bookmark command");

    const saved = await Effect.runPromise(
      save.effect.pipe(
        Effect.timeoutOrElse({
          duration: "100 millis",
          orElse: () => Effect.succeed("still waiting"),
        }),
      ),
    );
    expect(saved).toEqual(
      RestoredReaderBookmarks({
        ...account,
        sourceId: "source-1",
        bookmarks: [{ ...red, deletedAt: red.updatedAt }],
      }),
    );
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
    expect(opened.bookmarkMenuOpen).toBe(true);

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
    expect(adjacent.bookmarkMenuOpen).toBe(false);
  });

  it("uses the rendered PDF page while its position recorder catches up", () => {
    const blue = {
      groupId: "group-1",
      sourceId: "source-1",
      color: "blue" as const,
      position: { kind: "pdf" as const, page: 5, scrollRatio: 0, zoom: 100, percentage: 0.4 },
      updatedAt: "2026-08-22T12:00:00.000Z",
      deletedAt: null,
    };
    const catchingUp = {
      ...pdfReader,
      page: 5,
      position: { ...blue.position, page: 4 },
      bookmarks: [blue],
      bookmarksStatus: "ready" as const,
    };

    const [opened] = update(catchingUp, PressedBookmarkButton());
    expect(opened.bookmarkMenuOpen).toBe(true);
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
      expect(update(spread([onRight]), PressedBookmarkButton())[0].bookmarkMenuOpen).toBe(true);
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
        slice.view<ReaderMessage>(
          reader,
          {
            books: [],
            title: null,
            onSelectBook: () => ClosedReaderMenus(),
            onRenameBook: null,
            onAddBook: null,
            onCommand: () => ClosedReaderMenus(),
            readerOnlyControl: null,
            colors: { background: "#fff", text: "#000", link: "#00e" },
          },
          h,
        ),
    });
    const button = root.querySelector<HTMLButtonElement>(".reader-bookmark-button");
    expect(button?.disabled).toBe(true);
    expect(button?.title).toBe("Bookmark this location");
  });

  it("jumps to a bookmark by color", () => {
    const bookmarked = { ...placed, bookmarks: [red], bookmarkJumpMenuOpen: true };
    const [jumped, commands] = update(bookmarked, JumpedToBookmarkColor({ color: "red" }));
    expect(jumped.bookmarkJumpMenuOpen).toBe(false);
    expect(commandNames(commands)).toEqual(["GoToReaderAnchor"]);
  });

  it("closes every toolbar menu on an outside press", () => {
    const [closed] = update(
      { ...placed, bookMenuOpen: true, bookmarkMenuOpen: true, bookmarkJumpMenuOpen: true },
      ClosedReaderMenus(),
    );
    expect({
      book: closed.bookMenuOpen,
      edit: closed.bookmarkMenuOpen,
      jump: closed.bookmarkJumpMenuOpen,
    }).toEqual({ book: false, edit: false, jump: false });
  });
});

describe("reader search state", () => {
  it("distinguishes an unsubmitted query, an in-flight search, and no matches", () => {
    const [typed] = update(epubReader, ChangedReaderSearch({ query: "portrait" }));
    expect(typed.searchStatus).toBe("idle");

    const [searching, commands] = update(typed, RequestedReaderSearch());
    expect(searching.searchStatus).toBe("searching");
    expect(commandNames(commands)).toEqual(["SearchReader"]);

    const [complete] = update(searching, SearchedReader({ query: "portrait", matches: [] }));
    expect(complete.searchStatus).toBe("complete");

    const [failed] = update(searching, FailedReaderSearch({ query: "portrait" }));
    expect(failed.searchStatus).toBe("failed");
  });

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
  it("shows the re-counted pages after a relayout without recording a move", () => {
    const [model, commands] = update(
      epubReader,
      RelaidOutEpub({ sourceId: epubReader.sourceId, place: place("epubcfi(/6/8)", 42, 200) }),
    );
    expect(model.page).toBe(42);
    expect(model.totalPages).toBe(200);
    expect(model.position).toEqual({ kind: "epub", cfi: "epubcfi(/6/8)", percentage: 0.21 });
    expect(commandNames(commands), "a relayout is not a reading-position change").toEqual([]);
  });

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
  it("asks for the reader's place only once it knows who is reading", () => {
    const [before, beforeCommands] = update(epubReader, RequestedPositionSync());
    expect(before.userId).toBeNull();
    expect(commandNames(beforeCommands)).toEqual([]);

    const [known, commands] = update(epubReader, identified);
    expect(known.userId).toBe("reader-1");
    expect(commandNames(commands)).toEqual(["RestoreReaderPosition", "RestoreReaderBookmarks"]);

    expect(commandNames(update(known, RequestedPositionSync())[1])).toEqual([
      "SyncReaderPosition",
      "SyncReaderBookmarks",
    ]);
  });

  it("moves the open book to a restored place instead of rebuilding it", () => {
    // Rebuilding the session around a new element key downloads and opens the
    // book a second time, and destroys the first while it is still opening.
    const opened = update(
      { ...epubReader, ...account },
      OpenedEpub({ sourceId: epubReader.sourceId, title: "Dorian", place: null }),
    )[0];
    expect(opened.loading).toBe(false);

    const [restored, commands] = update(
      opened,
      RestoredReaderPosition({
        ...account,
        sourceId: epubReader.sourceId,
        position: { kind: "epub", cfi: "epubcfi(/6/8)", percentage: 0.5 },
      }),
    );
    expect(restored.position).toEqual({ kind: "epub", cfi: "epubcfi(/6/8)", percentage: 0.5 });
    expect(commandNames(commands)).toEqual(["GoToReaderAnchor"]);

    // A place for a book the reader is no longer showing changes nothing.
    const [other, otherCommands] = update(
      restored,
      RestoredReaderPosition({
        ...account,
        sourceId: "another-source",
        position: { kind: "epub", cfi: "epubcfi(/6/2)", percentage: 0.1 },
      }),
    );
    expect(other.position).toEqual(restored.position);
    expect(commandNames(otherCommands)).toEqual([]);
  });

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

  it("seeds a restored place into a reader that has not opened yet", () => {
    // The reader Mount is withheld while synchronized restoration is pending,
    // so its first acquisition receives the restored place directly.
    const [waiting, waitingCommands] = update(
      { ...epubReader, ...account },
      RestoredReaderPosition({
        ...account,
        sourceId: epubReader.sourceId,
        position: { kind: "epub", cfi: "epubcfi(/6/8)", percentage: 0.5 },
      }),
    );
    expect(waiting.loading).toBe(true);
    expect(waiting.position).toEqual({ kind: "epub", cfi: "epubcfi(/6/8)", percentage: 0.5 });
    expect(waiting.positionStatus).toBe("ready");
    expect(commandNames(waitingCommands)).toEqual([]);

    const [, openCommands] = update(
      waiting,
      OpenedEpub({ sourceId: epubReader.sourceId, title: "Dorian", place: null }),
    );
    expect(commandNames(openCommands)).not.toContain("GoToReaderAnchor");
  });

  it("records every reported place, but only for an identified reader", () => {
    const moved = MovedEpub({ sourceId: epubReader.sourceId, place: place("epubcfi(/6/4)", 5) });
    expect(commandNames(update(epubReader, moved)[1])).toEqual([]);

    const [known] = update(epubReader, identified);
    expect(commandNames(update(known, moved)[1])).toEqual(["RecordReaderPosition"]);
  });

  it("shows the last rendered page while the next open is still loading", () => {
    expect(commandNames(update(epubReader, SelectedReaderSource(epubReader))[1])).toEqual([
      "LoadReaderSnapshot",
    ]);
    const [shown] = update(
      epubReader,
      ShowedReaderSnapshot({
        sourceId: epubReader.sourceId,
        snapshot: { dataUrl: "data:image/webp;base64,AA", width: 40, height: 60 },
      }),
    );
    expect(shown.snapshot?.width).toBe(40);
  });

  it("hands a committed selection over and stops showing it", () => {
    const selecting: ReaderWorkspace = {
      ...epubReader,
      selection: {
        anchor: { kind: "epub-cfi", value: "epubcfi(/6/2)" },
        quote: { type: "TextQuoteSelector", exact: "a passage", prefix: "", suffix: "" },
        point: { x: 10, y: 20 },
      },
    };
    const [committed, commands] = update(selecting, CommittedReaderSelection({ intent: "note" }));
    expect(committed.selection).toBeNull();
    // A committed selection is read in the notes pane, so that is where the
    // phone layout lands.
    expect(committed.pane).toBe("notes");
    expect(commandNames(commands)).toEqual(["DismissReaderSelection"]);
  });
});
