import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Command, Mount, Subscription } from "foldkit";
import type { Attribute, Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { HighlightAnchor, QuoteSelector } from "../../shared/types/notes.ts";
import { BOOKMARK_COLORS, BookmarkColor, StoredBookmark } from "../../shared/types/bookmarks.ts";
import { SourceReadingPosition } from "../../shared/types/readingPositions.ts";
import { clamp } from "../../shared/format.ts";
import { SourceKind, type SourceSummary } from "../../shared/types/sources.ts";
import {
  PdfPageLayout,
  ReadingPositionOpenPolicy,
  SmartArrows,
} from "../../shared/types/userPrefs.ts";
import { downloadBook } from "../logic/groups/bookDownload.ts";
import { getCachedSource, putCachedSource } from "../logic/groups/sourceCache.ts";
import { getRenderSnapshot } from "../logic/reader/renderSnapshot.ts";
import { localBookmarks, setBookmark, syncBookmarks } from "../logic/settings/bookmarks.ts";
import {
  pushPosition,
  recordPosition,
  restorePosition,
  type ReaderRef,
} from "../logic/settings/readingPositions.ts";
import { buttonView } from "./button.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import type { CommandBinding, UserCommand } from "./userCommands.ts";
import {
  EpubMountMessage,
  EpubPlace,
  cfiIsVisible,
  makeEpubMount,
  type EpubColors,
} from "./mounts/epub.ts";
import { PdfMountMessage, browserPdfMountEnvironment, makePdfMount } from "./mounts/pdf.ts";

export const ReaderSearchMatch = Schema.Struct({
  anchor: HighlightAnchor,
  excerpt: Schema.String,
  pdfRange: Schema.optionalKey(
    Schema.Struct({
      page: Schema.Number,
      startNode: Schema.Number,
      startOffset: Schema.Number,
      endNode: Schema.Number,
      endOffset: Schema.Number,
    }),
  ),
});

/** A highlight the reader wants painted over the page. The quote is what lets
 *  a highlight be re-anchored after the text reflows. */
export const ReaderHighlight = Schema.Struct({ id: Schema.String, anchor: HighlightAnchor });
export type ReaderHighlight = typeof ReaderHighlight.Type;

export const ReaderPoint = Schema.Struct({ x: Schema.Number, y: Schema.Number });

/** A live text selection, with the viewport point its action popup hangs off. */
export const ReaderSelection = Schema.Struct({
  anchor: HighlightAnchor,
  quote: QuoteSelector,
  point: ReaderPoint,
});
export type ReaderSelection = typeof ReaderSelection.Type;

/** Chrome hides in two steps, matching the reader's keyboard and swipe
 *  contract: first the surrounding app chrome, then the reader's own toolbar. */
export const ChromeLevel = Schema.Literals([0, 1, 2]);
export type ChromeLevel = typeof ChromeLevel.Type;

export const ReaderPane = Schema.Literals(["reader", "notes"]);
export type ReaderPane = typeof ReaderPane.Type;

export const stepChrome = (level: ChromeLevel, direction: "hide" | "show"): ChromeLevel => {
  const next = level + (direction === "hide" ? 1 : -1);
  return next <= 0 ? 0 : next >= 2 ? 2 : 1;
};

/** A previously rendered page, kept so reopening a book shows something at
 *  once instead of an empty frame. */
export const ReaderSnapshotImage = Schema.Struct({
  dataUrl: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
});
export type ReaderSnapshotImage = typeof ReaderSnapshotImage.Type;

export const ReaderWorkspace = Schema.Struct({
  bookMenuOpen: Schema.Boolean,
  renamingBook: Schema.Boolean,
  bookTitleDraft: Schema.String,
  bookmarkMenuOpen: Schema.Boolean,
  bookmarkJumpMenuOpen: Schema.Boolean,
  groupRef: Schema.String,
  sourceId: Schema.String,
  kind: SourceKind,
  /** Who is reading, and in which club. Null until the application says: a
   *  reader with no identity keeps no place. */
  userId: Schema.NullOr(Schema.String),
  groupId: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  positionStatus: Schema.Literals(["idle", "loading", "ready"]),
  position: Schema.NullOr(SourceReadingPosition),
  /** How often the reader has moved since the book opened. */
  moves: Schema.Number,
  bookmarks: Schema.Array(StoredBookmark),
  bookmarksStatus: Schema.Literals(["idle", "loading", "ready"]),
  epubPlace: Schema.NullOr(EpubPlace),
  /** The measured page count, in the units the reader shows: EPUB presses or
   *  PDF pages. Zero total means "not measured yet". */
  page: Schema.Number,
  /** The right-hand page beside `page` in a PDF spread. */
  facingPage: Schema.NullOr(Schema.Number),
  totalPages: Schema.Number,
  percentage: Schema.Number,
  atStart: Schema.Boolean,
  atEnd: Schema.Boolean,
  layout: PdfPageLayout,
  /** Once a spread needed a wider workspace, returning to one page keeps that
   *  room instead of making the notes jump back across the screen. */
  spreadPaneExpanded: Schema.Boolean,
  smartArrows: SmartArrows,
  /** EPUB text size restyles the live rendition in points; PDF zoom remains a
   *  percentage that re-rasterizes through its Mount. */
  fontSizePoints: Schema.Number,
  zoomPercent: Schema.Number,
  searchOpen: Schema.Boolean,
  searchQuery: Schema.String,
  searchMatches: Schema.Array(ReaderSearchMatch),
  searchStatus: Schema.Literals(["idle", "searching", "complete", "failed"]),
  activeSearchMatch: Schema.Number,
  /** A match search jumped to is marked in the book. The mark outlives the
   *  search bar, so closing search does not lose the place it found; Escape
   *  or a page turn lets it go. */
  searchMarked: Schema.Boolean,
  highlights: Schema.Array(ReaderHighlight),
  selection: Schema.NullOr(ReaderSelection),
  chromeLevel: ChromeLevel,
  pane: ReaderPane,
  snapshot: Schema.NullOr(ReaderSnapshotImage),
  error: Schema.NullOr(Schema.String),
});
export type ReaderWorkspace = typeof ReaderWorkspace.Type;

export const SelectedReaderSource = m("SelectedReaderSource", {
  groupRef: Schema.String,
  sourceId: Schema.String,
  kind: SourceKind,
});
export const ChangedReaderSearch = m("ChangedReaderSearch", { query: Schema.String });
export const OpenedReaderSearch = m("OpenedReaderSearch");
export const ClosedReaderSearch = m("ClosedReaderSearch");
export const DismissedSearchMark = m("DismissedSearchMark");
export const RequestedReaderSearch = m("RequestedReaderSearch");
export const SearchedReader = m("SearchedReader", {
  query: Schema.String,
  matches: Schema.Array(ReaderSearchMatch),
});
export const FailedReaderSearch = m("FailedReaderSearch", { query: Schema.String });
export const SelectedSearchMatch = m("SelectedSearchMatch", { index: Schema.Number });
export const ChangedReaderLayout = m("ChangedReaderLayout", { layout: PdfPageLayout });
export const SteppedReaderZoom = m("SteppedReaderZoom", {
  direction: Schema.Literals(["in", "out"]),
});
export const TurnedReaderPage = m("TurnedReaderPage", {
  direction: Schema.Literals(["next", "previous"]),
});
export const ShowedReaderHighlights = m("ShowedReaderHighlights", {
  highlights: Schema.Array(ReaderHighlight),
});
export const SteppedReaderChrome = m("SteppedReaderChrome", {
  direction: Schema.Literals(["hide", "show"]),
});
const SEARCH_RESULTS_PAGE = 100;

export const ToggledReaderChrome = m("ToggledReaderChrome");
export const SwitchedReaderPane = m("SwitchedReaderPane", { pane: ReaderPane });
export const IdentifiedReaderSession = m("IdentifiedReaderSession", {
  userId: Schema.String,
  groupId: Schema.String,
  positionPolicy: ReadingPositionOpenPolicy,
});
export const ClearedReaderIdentity = m("ClearedReaderIdentity");

// A content hash can name the same book in several clubs.
const matchesReaderAccount = (
  reader: ReaderWorkspace,
  scope: Pick<ReaderWorkspace, "userId" | "groupId" | "sourceId">,
): boolean =>
  reader.userId === scope.userId &&
  reader.groupId === scope.groupId &&
  reader.sourceId === scope.sourceId;

const accountScopeOf = ({ userId, groupId, sourceId }: ReaderWorkspace): ReaderRef | null =>
  userId === null || groupId === null ? null : { userId, groupId, sourceId };

const readerAccountScope = {
  userId: Schema.String,
  groupId: Schema.String,
  sourceId: Schema.String,
};

export const RestoredReaderPosition = m("RestoredReaderPosition", {
  ...readerAccountScope,
  position: Schema.NullOr(SourceReadingPosition),
});
export const RequestedPositionSync = m("RequestedPositionSync");
export const SettledReaderPosition = m("SettledReaderPosition");
export const PressedBookmarkButton = m("PressedBookmarkButton");
export const ChangedBookmarkColor = m("ChangedBookmarkColor", { color: BookmarkColor });
export const RemovedBookmark = m("RemovedBookmark");
export const ToggledBookmarkJumpMenu = m("ToggledBookmarkJumpMenu");
export const JumpedToBookmarkColor = m("JumpedToBookmarkColor", { color: BookmarkColor });
export const RestoredReaderBookmarks = m("RestoredReaderBookmarks", {
  ...readerAccountScope,
  bookmarks: Schema.Array(StoredBookmark),
});
export const ShowedReaderSnapshot = m("ShowedReaderSnapshot", {
  sourceId: Schema.String,
  snapshot: Schema.NullOr(ReaderSnapshotImage),
});
export const CommittedReaderSelection = m("CommittedReaderSelection", {
  intent: Schema.Literals(["note", "highlight"]),
});
export const DismissedReaderSelection = m("DismissedReaderSelection");
export const RequestedFitToText = m("RequestedFitToText");
export const ToggledBookMenu = m("ToggledBookMenu");
export const ClosedReaderMenus = m("ClosedReaderMenus");
export const StartedBookRename = m("StartedBookRename", { title: Schema.String });
export const ChangedBookTitleDraft = m("ChangedBookTitleDraft", { title: Schema.String });
export const CancelledBookRename = m("CancelledBookRename");
/** A note's highlight names the book it lives in, because the note list shows
 *  every book's notes and the one being read is often not the one clicked. */
export const PendingJump = Schema.Struct({ sourceId: Schema.String, anchor: HighlightAnchor });

export const JumpedToHighlight = m("JumpedToHighlight", PendingJump.fields);
export const CompletedReaderAction = m("CompletedReaderAction");

const RevealActiveSearchResult = Mount.define(
  "RevealActiveSearchResult",
  CompletedReaderAction,
)((element) =>
  Effect.sync(() => {
    element.scrollIntoView({ block: "nearest" });
    return CompletedReaderAction();
  }),
);

const FocusReaderSearch = Mount.define(
  "FocusReaderSearch",
  CompletedReaderAction,
)((element) =>
  Effect.sync(() => {
    if (element instanceof HTMLInputElement) {
      element.focus();
      element.select();
    }
  }).pipe(Effect.andThen(Effect.never)),
);

export const ReaderMessage = Schema.Union([
  SelectedReaderSource,
  ChangedReaderSearch,
  OpenedReaderSearch,
  ClosedReaderSearch,
  DismissedSearchMark,
  RequestedReaderSearch,
  SearchedReader,
  FailedReaderSearch,
  SelectedSearchMatch,
  ChangedReaderLayout,
  SteppedReaderZoom,
  TurnedReaderPage,
  ShowedReaderHighlights,
  SteppedReaderChrome,
  ToggledReaderChrome,
  SwitchedReaderPane,
  IdentifiedReaderSession,
  ClearedReaderIdentity,
  RestoredReaderPosition,
  RequestedPositionSync,
  SettledReaderPosition,
  PressedBookmarkButton,
  ChangedBookmarkColor,
  RemovedBookmark,
  ToggledBookmarkJumpMenu,
  JumpedToBookmarkColor,
  RestoredReaderBookmarks,
  ShowedReaderSnapshot,
  CommittedReaderSelection,
  DismissedReaderSelection,
  RequestedFitToText,
  ToggledBookMenu,
  ClosedReaderMenus,
  StartedBookRename,
  ChangedBookTitleDraft,
  CancelledBookRename,
  JumpedToHighlight,
  CompletedReaderAction,
  ...EpubMountMessage.members,
  ...PdfMountMessage.members,
]);
export type ReaderMessage = typeof ReaderMessage.Type;

const READER_SHORTCUTS = new Map<string, CommandBinding>([
  ["reader.chrome-hide", { key: "ArrowUp", modifier: "shift" }],
  ["reader.chrome-show", { key: "ArrowDown", modifier: "shift" }],
  ["reader.search", { key: "f", modifier: "command", whileTyping: true }],
  ["reader.books", { key: "s", modifier: "none" }],
  ["reader.chrome", { key: "z", modifier: "none" }],
  ["reader.next", { key: "ArrowRight", modifier: "none" }],
  ["reader.previous", { key: "ArrowLeft", modifier: "none" }],
  ["reader.sync-position", { key: "s", modifier: "command", whileTyping: true }],
  ["reader.fit", { key: "f", modifier: "none" }],
]);

export const readerUserCommands = (
  reader: ReaderWorkspace,
  canAnnotate: boolean,
): readonly UserCommand<ReaderMessage>[] => {
  const commands: UserCommand<ReaderMessage>[] = [];
  const offer = (
    id: string,
    title: string,
    message: ReaderMessage,
    details: { category?: string; keywords?: readonly string[] } = {},
  ) =>
    commands.push({
      id,
      title,
      category: "Reader",
      binding: READER_SHORTCUTS.get(id),
      message,
      ...details,
    });
  const isEpub = reader.kind === "epub";

  offer(
    "reader.chrome-hide",
    "Hide a level of reader controls",
    SteppedReaderChrome({ direction: "hide" }),
  );
  offer(
    "reader.chrome-show",
    "Show a level of reader controls",
    SteppedReaderChrome({ direction: "show" }),
  );
  offer("reader.search", "Search in book", OpenedReaderSearch());
  offer(
    "reader.books",
    reader.bookMenuOpen ? "Close book menu" : "Choose a book",
    ToggledBookMenu(),
  );
  offer(
    "reader.chrome",
    reader.chromeLevel === 0 ? "Hide reader controls" : "Show reader controls",
    ToggledReaderChrome(),
  );
  if (reader.loading || reader.error !== null) return commands;
  if (!reader.atEnd) offer("reader.next", "Next page", TurnedReaderPage({ direction: "next" }));
  if (!reader.atStart)
    offer("reader.previous", "Previous page", TurnedReaderPage({ direction: "previous" }));
  offer(
    "reader.zoom-in",
    isEpub ? "Increase text size" : "Zoom in",
    SteppedReaderZoom({ direction: "in" }),
  );
  offer(
    "reader.zoom-out",
    isEpub ? "Decrease text size" : "Zoom out",
    SteppedReaderZoom({ direction: "out" }),
  );
  offer("reader.bookmark", "Add or edit bookmark", PressedBookmarkButton(), {
    keywords: ["save place"],
  });
  if (reader.userId !== null)
    offer("reader.sync-position", "Sync reading position", RequestedPositionSync());
  if (!isEpub) offer("reader.fit", "Fit to text", RequestedFitToText());
  if (canAnnotate && reader.selection !== null) {
    offer(
      "reader.highlight",
      "Highlight selected text",
      CommittedReaderSelection({ intent: "highlight" }),
    );
    offer("reader.note", "Annotate selected text", CommittedReaderSelection({ intent: "note" }), {
      category: "Notes",
      keywords: ["new note"],
    });
  }
  return commands;
};

export const isReaderMessage = tagGuard(ReaderMessage);

/** The cache answers a reopened book without a round trip; the first open of a
 *  book downloads it and fills the cache for the next one. */
const loadBookBytes = async (sourceId: string, groupRef: string): Promise<ArrayBuffer> => {
  const cached = await getCachedSource(sourceId);
  if (cached !== null) return cached.arrayBuffer();

  const file = await Effect.runPromise(downloadBook(groupRef, sourceId));
  void putCachedSource(sourceId, file);
  return file.arrayBuffer();
};

/** The reader's one environment dependency: how a source's bytes are found.
 *  Mount args are Schema-only, so this is closed over when the slice is
 *  constructed rather than passed through the Model. */
export interface ReaderEnvironment {
  loadSource: (sourceId: string, groupRef: string) => Promise<ArrayBuffer>;
  /** The last rendered page for a source, used as an opening placeholder. */
  snapshotFor: (sourceId: string) => Promise<ReaderSnapshotImage | null>;
}

export const browserReaderEnvironment: ReaderEnvironment = {
  loadSource: loadBookBytes,
  snapshotFor: async (sourceId) => {
    const snapshot = await getRenderSnapshot(sourceId);
    return snapshot === null
      ? null
      : { dataUrl: snapshot.dataUrl, width: snapshot.width, height: snapshot.height };
  },
};

/** What the reader bar needs from the club around it: which books there are,
 *  and what selecting, renaming or adding one means to the host. */
export interface ReaderViewContext<Message> {
  readonly books: readonly SourceSummary[];
  readonly title: string | null;
  readonly onSelectBook: (sourceId: string) => Message;
  readonly onRenameBook: ((sourceId: string, title: string) => Message) | null;
  readonly onAddBook: Message | null;
  readonly onCommand: (id: string) => Message;
  readonly readerOnlyControl: { readonly expanded: boolean; readonly onToggle: Message } | null;
  /** Only an EPUB session needs this at mount time — its content lives in an
   *  iframe the app's `:root` custom properties can't reach. A later theme
   *  change is pushed in through `ApplyReaderColors` instead of a remount. */
  readonly colors: EpubColors;
}

type ReaderBuilder<Message> = HtmlBuilder<Message | ReaderMessage>;

const named = (text: string) => ({ title: text, ariaLabel: text });

const capitalized = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

const pathIcon = <Message>(
  h: ReaderBuilder<Message>,
  path: string,
  strokeWidth: string,
  joins: readonly Attribute<Message | ReaderMessage>[],
  color: string | null = null,
): Html =>
  h.svg(
    [h.ViewBox("0 0 24 24"), h.AriaHidden(true)],
    [
      h.path([
        h.D(path),
        h.Fill(color ?? "none"),
        h.Stroke(color ?? "currentColor"),
        h.StrokeWidth(strokeWidth),
        ...joins,
      ]),
    ],
  );

/** A stored title, else the open book's parsed one, else the kind and a short id. */
const bookLabel = (book: SourceSummary, activeTitle: string | null, isActive: boolean): string =>
  book.title ??
  (isActive && activeTitle !== null
    ? activeTitle
    : `${book.kind.toUpperCase()} · ${book.id.slice(0, 8)}`);

const bookTitleView = <Message>(
  reader: ReaderWorkspace,
  context: ReaderViewContext<Message>,
  label: string,
  h: ReaderBuilder<Message>,
): Html => {
  const rename = context.onRenameBook;
  if (rename === null || label === "") return h.span([h.Class("reader-title")], [label]);
  if (!reader.renamingBook)
    return h.span(
      [
        h.Class("reader-title"),
        h.Title("Double-click to rename the book"),
        h.OnDoubleClick(StartedBookRename({ title: label })),
      ],
      [label],
    );
  const save = rename(reader.sourceId, reader.bookTitleDraft.trim());
  return h.input([
    h.Class("reader-title-edit"),
    h.Autofocus(true),
    h.AriaLabel("book title"),
    h.Value(reader.bookTitleDraft),
    h.OnInput((title) => ChangedBookTitleDraft({ title })),
    h.OnBlur(save),
    h.OnKeyDownPreventDefault((key) =>
      key === "Enter"
        ? Option.some(save)
        : key === "Escape"
          ? Option.some(CancelledBookRename())
          : Option.none(),
    ),
  ]);
};

const bookMenu = <Message>(
  reader: ReaderWorkspace,
  context: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html => {
  const active = context.books.find((book) => book.id === reader.sourceId) ?? null;
  const label = active === null ? (context.title ?? "") : bookLabel(active, context.title, true);
  const title = bookTitleView(reader, context, label, h);
  if (context.books.length <= 1 && context.onAddBook === null) return title;
  const bookItem = (book: SourceSummary) => {
    const isActive = book.id === reader.sourceId;
    const name = bookLabel(book, context.title, isActive);
    return h.li(
      [h.Key(book.id), h.Role("none")],
      [
        buttonView(
          h,
          {
            className: isActive ? "book-menu-item is-active" : "book-menu-item",
            title: `Open ${name}`,
            onClick: context.onSelectBook(book.id),
            attributes: [h.Role("menuitemradio"), h.AriaChecked(isActive)],
          },
          [name],
        ),
      ],
    );
  };
  return h.div(
    [h.Class("book-menu")],
    [
      title,
      buttonView(
        h,
        {
          className: "book-menu-arrow",
          title: "Switch book",
          ariaLabel: "switch book",
          onClick: context.onCommand("reader.books"),
          attributes: [h.AriaHasPopup("menu"), h.AriaExpanded(reader.bookMenuOpen)],
        },
        ["\u25BE"],
      ),
      reader.bookMenuOpen
        ? h.ul(
            [h.Class("book-menu-list"), h.Role("menu")],
            [
              ...context.books.map(bookItem),
              context.onAddBook === null
                ? null
                : h.li(
                    [h.Key("add-book"), h.Role("none"), h.Class("book-menu-add")],
                    [
                      buttonView(
                        h,
                        {
                          className: "book-menu-item",
                          title: "Add a book",
                          onClick: context.onAddBook,
                          attributes: [h.Role("menuitem")],
                        },
                        ["+ Add a book"],
                      ),
                    ],
                  ),
            ],
          )
        : null,
    ],
  );
};

const pageCount = <Message>(reader: ReaderWorkspace, h: ReaderBuilder<Message>): Html =>
  reader.totalPages === 0
    ? null
    : h.span(
        [h.Class("page-count"), h.Role("status")],
        [
          `${reader.page} / ${reader.totalPages}`,
          reader.percentage > 0 ? ` · ${Math.round(reader.percentage * 100)}%` : "",
        ],
      );

const readerZoom = <Message>(
  reader: ReaderWorkspace,
  { onCommand }: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html[] => {
  const isEpub = reader.kind === "epub";
  const shown = Number((isEpub ? reader.fontSizePoints : reader.zoomPercent).toPrecision(4));
  const zoomButton = (id: string, title: string, sign: string) =>
    buttonView(h, { title, disabled: reader.loading, onClick: onCommand(id) }, [sign]);
  return [
    isEpub
      ? null
      : buttonView(
          h,
          {
            ...named("Fit text to screen"),
            className: "reader-fit",
            disabled: reader.loading,
            onClick: onCommand("reader.fit"),
          },
          [
            pathIcon(h, "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5", "2.5", [
              h.StrokeLinecap("square"),
              h.StrokeLinejoin("miter"),
            ]),
          ],
        ),
    zoomButton("reader.zoom-out", isEpub ? "Decrease text size" : "Zoom out", "\u2212"),
    h.span([h.Class("font-size")], [`${shown}${isEpub ? " pt" : "%"}`]),
    zoomButton("reader.zoom-in", isEpub ? "Increase text size" : "Zoom in", "+"),
  ];
};

const searchExcerpt = <Message>(
  excerpt: string,
  query: string,
  h: ReaderBuilder<Message>,
): Html => {
  const needle = query.trim();
  const at = excerpt.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  if (needle === "" || at < 0) return h.span([h.Class("reader-search-result-excerpt")], [excerpt]);
  const before = excerpt.slice(0, at);
  const match = excerpt.slice(at, at + needle.length);
  const after = excerpt.slice(at + needle.length);
  return h.span([h.Class("reader-search-result-excerpt")], [before, h.mark([], [match]), after]);
};

const searchStatusText = ({ searchStatus, searchMatches, activeSearchMatch }: ReaderWorkspace) => {
  if (searchStatus === "searching") return "searching…";
  if (searchStatus === "failed") return "failed";
  if (searchMatches.length > 0) return `${activeSearchMatch + 1} / ${searchMatches.length}`;
  return searchStatus === "complete" ? "0 / 0" : "";
};

const searchRow = <Message>(reader: ReaderWorkspace, h: ReaderBuilder<Message>): Html => {
  const nothingFound = reader.searchMatches.length === 0;
  const step = (by: number) => SelectedSearchMatch({ index: reader.activeSearchMatch + by });
  const rowButton = (text: string, sign: string, onClick: ReaderMessage, disabled = false) =>
    buttonView(h, { ...named(text), disabled, onClick }, [sign]);
  return h.div(
    [h.Key("search"), h.Class("reader-search")],
    [
      h.input([
        h.Class("reader-search-input"),
        h.OnMount(FocusReaderSearch()),
        h.Type("text"),
        h.AriaLabel("Find in book"),
        h.Placeholder("Find in book"),
        h.Autofocus(true),
        h.Value(reader.searchQuery),
        h.OnInput((query) => ChangedReaderSearch({ query })),
        h.OnKeyDownPreventDefault((key, { shiftKey }) => {
          if (key === "Escape") return Option.some(ClosedReaderSearch());
          if (key === "Enter")
            return Option.some(nothingFound ? RequestedReaderSearch() : step(shiftKey ? -1 : 1));
          if (nothingFound || (key !== "ArrowDown" && key !== "ArrowUp")) return Option.none();
          return Option.some(step(key === "ArrowDown" ? 1 : -1));
        }),
      ]),
      h.span([h.Class("reader-search-count"), h.Role("status")], [searchStatusText(reader)]),
      rowButton("Previous match", "\u2191", step(-1), nothingFound),
      rowButton("Next match", "\u2193", step(1), nothingFound),
      rowButton("Close search", "\u2715", ClosedReaderSearch()),
    ],
  );
};

const searchResults = <Message>(reader: ReaderWorkspace, h: ReaderBuilder<Message>): Html => {
  // A common word can match tens of thousands of times, and redrawing every
  // row on each keystroke froze the reader for seconds. The list shows the page
  // of results holding the active match; stepping walks all of them.
  const start = Math.floor(reader.activeSearchMatch / SEARCH_RESULTS_PAGE) * SEARCH_RESULTS_PAGE;
  return h.div(
    [
      h.Key("search-results"),
      h.Class("reader-search-results"),
      h.Role("listbox"),
      h.AriaLabel("Search results"),
    ],
    reader.searchMatches.slice(start, start + SEARCH_RESULTS_PAGE).map((match, offset) => {
      const index = start + offset;
      const isActive = index === reader.activeSearchMatch;
      return buttonView(
        h,
        {
          className: isActive ? "reader-search-result is-active" : "reader-search-result",
          onClick: SelectedSearchMatch({ index }),
          attributes: [
            h.Key(String(index)),
            h.Role("option"),
            h.AriaSelected(isActive),
            ...(isActive ? [h.OnMount(RevealActiveSearchResult())] : []),
          ],
        },
        [
          h.span([h.Class("reader-search-result-number"), h.AriaHidden(true)], [String(index + 1)]),
          searchExcerpt(match.excerpt, reader.searchQuery, h),
        ],
      );
    }),
  );
};

const liveBookmarks = (reader: ReaderWorkspace) =>
  reader.bookmarks.filter((bookmark) => bookmark.deletedAt === null);

/** Whether two places are on the same page: a PDF is only ever reopened by page. */
const samePlace = (a: SourceReadingPosition | null, b: SourceReadingPosition): boolean =>
  a?.kind === "pdf" && b.kind === "pdf"
    ? a.page === b.page
    : a?.kind === "epub" && b.kind === "epub" && a.cfi === b.cfi;

/** The bookmark the edit control acts on: with one on each page of a PDF
 *  spread, the left-hand one. */
const bookmarkAtCurrentPlace = (reader: ReaderWorkspace): StoredBookmark | null => {
  const saved = liveBookmarks(reader);
  if (reader.kind === "pdf") {
    // The rendered page arrives before the position recorder on PDFs. Use
    // what is visibly on screen so the edit control does not briefly (or,
    // after a cancelled recorder, permanently) describe the previous page.
    const onPage = (page: number | null) =>
      saved.find(({ position }) => position.kind === "pdf" && position.page === page);
    return onPage(reader.page) ?? onPage(reader.facingPage) ?? null;
  }
  const { position: current, epubPlace: visible } = reader;
  if (current?.kind !== "epub") return null;
  return (
    saved.find(({ position }) => {
      if (position.kind !== "epub") return false;
      if (position.cfi === current.cfi) return true;
      return visible?.cfi !== null && visible?.endCfi !== undefined
        ? cfiIsVisible(position.cfi, visible.cfi, visible.endCfi)
        : false;
    }) ?? null
  );
};

const bookmarkControls = <Message>(
  reader: ReaderWorkspace,
  { onCommand }: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html => {
  const current = bookmarkAtCurrentPlace(reader);
  const saved = liveBookmarks(reader);
  const used = new Set(saved.map((bookmark) => bookmark.color));
  const ready = reader.bookmarksStatus === "ready";
  const canAdd = saved.length < BOOKMARK_COLORS.length;
  const place = current === null ? "Bookmark this location" : "Edit this bookmark";
  const label = ready ? place : "Loading bookmarks";
  const title =
    ready && current !== null
      ? `Edit ${current.color} bookmark`
      : ready && !canAdd
        ? "All five bookmark colors are in use"
        : label;
  const colorDot = (color: BookmarkColor) =>
    h.span(
      [
        h.Class("bookmark-color"),
        h.Style({ background: `var(--bookmark-${color})` }),
        h.AriaHidden(true),
      ],
      [],
    );
  return h.div(
    [h.Class("reader-bookmarks")],
    [
      buttonView(
        h,
        {
          className: "reader-bookmark-button",
          title,
          ariaLabel: label,
          disabled: !ready || reader.position === null || (current === null && !canAdd),
          onClick: onCommand("reader.bookmark"),
          attributes: [h.AriaExpanded(reader.bookmarkMenuOpen)],
        },
        [
          pathIcon(
            h,
            "M6 3h12v18l-6-4-6 4z",
            "2",
            [h.StrokeLinejoin("round")],
            current === null ? null : `var(--bookmark-${current.color})`,
          ),
        ],
      ),
      ready
        ? null
        : h.span(
            [
              h.Class("reader-bookmarks-status"),
              h.Role("status"),
              h.AriaLabel("Loading bookmarks"),
            ],
            ["…"],
          ),
      reader.bookmarkMenuOpen && current !== null
        ? h.div(
            [h.Class("bookmark-menu"), h.Role("menu"), h.AriaLabel("Edit bookmark")],
            [
              ...BOOKMARK_COLORS.map((color) =>
                buttonView(
                  h,
                  {
                    disabled: used.has(color) && current.color !== color,
                    onClick: ChangedBookmarkColor({ color }),
                    attributes: [h.Role("menuitemradio"), h.AriaChecked(current.color === color)],
                  },
                  [colorDot(color), capitalized(color)],
                ),
              ),
              buttonView(h, { onClick: RemovedBookmark(), attributes: [h.Role("menuitem")] }, [
                "Remove bookmark",
              ]),
            ],
          )
        : null,
      saved.length === 0
        ? null
        : buttonView(
            h,
            {
              ...named("Jump to bookmark"),
              className: "reader-bookmark-button",
              onClick: ToggledBookmarkJumpMenu(),
              attributes: [h.AriaExpanded(reader.bookmarkJumpMenuOpen)],
            },
            [
              pathIcon(h, "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01", "2", [
                h.StrokeLinecap("round"),
              ]),
              h.span([h.Class("bookmark-jump-arrow")], ["▾"]),
            ],
          ),
      reader.bookmarkJumpMenuOpen && saved.length > 0
        ? h.div(
            [h.Class("bookmark-menu bookmark-jump-menu"), h.Role("menu")],
            saved.map(({ color, position }) =>
              buttonView(
                h,
                { onClick: JumpedToBookmarkColor({ color }), attributes: [h.Role("menuitem")] },
                [
                  colorDot(color),
                  `${capitalized(color)} · ${
                    position.kind === "pdf"
                      ? `page ${position.page}`
                      : `${Math.round(position.percentage * 100)}%`
                  }`,
                ],
              ),
            ),
          )
        : null,
    ],
  );
};

const selectionActions = <Message>(
  selection: ReaderSelection,
  { onCommand }: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html => {
  const action = (id: string, title: string, text: string) =>
    buttonView(h, { className: "add-note label", title, onClick: onCommand(id) }, [text]);
  return h.div(
    [
      h.Class("selection-actions"),
      h.Style({ left: `${selection.point.x}px`, top: `${selection.point.y}px` }),
    ],
    [
      action("reader.highlight", "Highlight this selection", "Highlight"),
      action("reader.note", "Add a note on this selection", "Add Note"),
    ],
  );
};

export const openReader = (input: typeof SelectedReaderSource.Type): ReaderWorkspace => ({
  bookMenuOpen: false,
  renamingBook: false,
  bookTitleDraft: "",
  bookmarkMenuOpen: false,
  bookmarkJumpMenuOpen: false,
  groupRef: input.groupRef,
  sourceId: input.sourceId,
  kind: input.kind,
  userId: null,
  groupId: null,
  title: null,
  loading: true,
  positionStatus: "idle",
  position: null,
  moves: 0,
  bookmarks: [],
  bookmarksStatus: "idle",
  epubPlace: null,
  page: 0,
  facingPage: null,
  totalPages: 0,
  percentage: 0,
  atStart: true,
  atEnd: false,
  layout: "single",
  spreadPaneExpanded: false,
  smartArrows: "instant",
  fontSizePoints: 16,
  zoomPercent: 100,
  searchOpen: false,
  searchQuery: "",
  searchMatches: [],
  searchStatus: "idle",
  activeSearchMatch: 0,
  searchMarked: false,
  highlights: [],
  selection: null,
  chromeLevel: 0,
  pane: "reader",
  snapshot: null,
  error: null,
});

const NO_MATCHES = { searchMatches: [], activeSearchMatch: 0 };
const CLOSED_MENUS = { bookMenuOpen: false, bookmarkMenuOpen: false, bookmarkJumpMenuOpen: false };

export type ReaderUpdate = readonly [
  ReaderWorkspace,
  readonly Command.Command<ReaderMessage, never, never>[],
];

/** What the shared reader asks of whichever renderer is open. EPUB and PDF keep
 *  their imperative library handles inside their own Mounts. */
export interface ReaderBackend {
  search(query: string): Effect.Effect<readonly (typeof ReaderSearchMatch.Type)[], unknown>;
  turnPage(direction: "next" | "previous", zoomPercent: number): Effect.Effect<void, unknown>;
  goTo(anchor: HighlightAnchor): Effect.Effect<void, unknown>;
  setSearchHighlight(match: typeof ReaderSearchMatch.Type | null): Effect.Effect<void, never>;
  syncHighlights(highlights: readonly ReaderHighlight[]): Effect.Effect<void, never>;
  dismissSelection: Effect.Effect<void, never>;
}

const PANE_SWIPE_DELTA_PX = 50;
const CHROME_SWIPE_DELTA_PX = 80;
const SWIPE_DURATION_MS = 500;

/** A swipe that starts inside something the user can pan sideways belongs to
 *  that scroller, not to the workspace. */
function startedOnHorizontalScroller(target: EventTarget | null): boolean {
  let element = target instanceof Element ? target : null;
  while (element) {
    if (element.scrollWidth - element.clientWidth > 1) {
      const overflowX = getComputedStyle(element).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
    element = element.parentElement;
  }
  return false;
}

const refocusOpenReaderSearch = (event: KeyboardEvent, searchOpen: boolean): boolean => {
  if (!searchOpen || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") {
    return false;
  }
  const input = document.querySelector<HTMLInputElement>(".reader-search-input");
  if (input === null) return false;
  event.preventDefault();
  input.focus();
  input.select();
  const value = input.value;
  let activeInput = input;
  let frames = 4;
  const preserveSelectionThroughPendingRender = () => {
    // A PDF render can replace the search row. Follow that replacement, but
    // stop if the still-connected input lost focus through an actual action.
    if (activeInput.isConnected && document.activeElement !== activeInput) return;
    const current = document.querySelector<HTMLInputElement>(".reader-search-input");
    if (current === null || current.value !== value) return;
    current.focus();
    current.select();
    activeInput = current;
    frames -= 1;
    if (frames > 0) requestAnimationFrame(preserveSelectionThroughPendingRender);
  };
  // A clicked PDF result can still publish render state after this keydown.
  // Preserve the selection across those pending patches, but stop immediately
  // once the reader types so a new query is never re-selected underneath them.
  requestAnimationFrame(preserveSelectionThroughPendingRender);
  return true;
};

interface SwipeStart {
  x: number;
  y: number;
  at: number;
  locked: boolean;
}

/** Swipes defer to a horizontal scroller under the finger. */
export const readerSwipeStream = (pane: ReaderPane): Stream.Stream<ReaderMessage> =>
  Stream.callback<ReaderMessage>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let start: SwipeStart | null = null;
        const onStart = (event: TouchEvent) => {
          const touch = event.touches[0];
          start =
            touch === undefined || event.touches.length > 1
              ? null
              : {
                  x: touch.clientX,
                  y: touch.clientY,
                  at: event.timeStamp,
                  locked: startedOnHorizontalScroller(event.target),
                };
        };
        const onEnd = (event: TouchEvent) => {
          const began = start;
          start = null;
          const touch = event.changedTouches[0];
          if (began === null || touch === undefined) return;
          if (event.timeStamp - began.at > SWIPE_DURATION_MS) return;
          const deltaX = touch.clientX - began.x;
          const deltaY = touch.clientY - began.y;
          const horizontal = Math.abs(deltaX) >= Math.abs(deltaY);
          if (horizontal) {
            if (began.locked || Math.abs(deltaX) < PANE_SWIPE_DELTA_PX) return;
            Queue.offerUnsafe(queue, SwitchedReaderPane({ pane: deltaX < 0 ? "notes" : "reader" }));
            return;
          }
          if (pane !== "reader" || Math.abs(deltaY) < CHROME_SWIPE_DELTA_PX) return;
          Queue.offerUnsafe(
            queue,
            SteppedReaderChrome({ direction: deltaY < 0 ? "hide" : "show" }),
          );
        };
        document.addEventListener("touchstart", onStart, { passive: true });
        document.addEventListener("touchend", onEnd, { passive: true });
        return () => {
          document.removeEventListener("touchstart", onStart);
          document.removeEventListener("touchend", onEnd);
        };
      }),
      (remove) => Effect.sync(remove),
    ).pipe(Effect.andThen(Effect.never)),
  );

/**
 * The reader's browser-event Subscriptions. Both are gated on a reader being
 * open, so closing the reader removes the listeners with the Subscription's
 * scope rather than leaving them to filter events for a reader that is gone.
 */
export const makeReaderSubscriptions = <Model>(
  modelToReader: (model: Model) => ReaderWorkspace | null,
  canUseKeyboard: (model: Model) => boolean = () => true,
) => {
  const pressOutside = (selector: string, message: () => ReaderMessage) =>
    Subscription.fromEventFilterMap<PointerEvent, ReaderMessage>({
      target: globalThis.document,
      type: "pointerdown",
      toMessage: ({ target }) =>
        target instanceof Element && target.closest(selector) !== null
          ? Option.none()
          : Option.some(message()),
    });

  const whenPageIs = (state: DocumentVisibilityState, message: () => ReaderMessage) =>
    Subscription.fromEventFilterMap<Event, ReaderMessage>({
      target: globalThis.document,
      type: "visibilitychange",
      toMessage: () =>
        document.visibilityState === state ? Option.some(message()) : Option.none(),
    });

  return Subscription.make<Model, ReaderMessage>()((entry) => ({
    readerKeyboard: entry(
      { open: Schema.Boolean, searchOpen: Schema.Boolean, searchMarked: Schema.Boolean },
      {
        modelToDependencies: (model) => {
          const reader = modelToReader(model);
          return {
            open: reader !== null && canUseKeyboard(model),
            searchOpen: reader?.searchOpen ?? false,
            searchMarked: reader?.searchMarked ?? false,
          };
        },
        dependenciesToStream: ({ open, searchOpen, searchMarked }) =>
          open
            ? Subscription.fromEventFilterMap<KeyboardEvent, ReaderMessage>({
                target: globalThis.document,
                type: "keydown",
                options: { capture: true },
                toMessage: (event) => {
                  if (refocusOpenReaderSearch(event, searchOpen) || event.key !== "Escape")
                    return Option.none();
                  if (searchOpen) return Option.some(ClosedReaderSearch());
                  return searchMarked ? Option.some(DismissedSearchMark()) : Option.none();
                },
              })
            : Stream.empty,
      },
    ),
    readerMenuDismissal: entry(
      { open: Schema.Boolean },
      {
        modelToDependencies: (model) => {
          const reader = modelToReader(model);
          return {
            open:
              reader !== null &&
              (reader.bookMenuOpen || reader.bookmarkMenuOpen || reader.bookmarkJumpMenuOpen),
          };
        },
        dependenciesToStream: ({ open }) =>
          open ? pressOutside(".book-menu, .reader-bookmarks", ClosedReaderMenus) : Stream.empty,
      },
    ),
    readerSelectionDismissal: entry(
      { selecting: Schema.Boolean },
      {
        modelToDependencies: (model) => ({
          selecting: (modelToReader(model)?.selection ?? null) !== null,
        }),
        // A press inside the popup is the popup's own business; anywhere else
        // lets the selection go.
        dependenciesToStream: ({ selecting }) =>
          selecting ? pressOutside(".selection-actions", DismissedReaderSelection) : Stream.empty,
      },
    ),
    readerPositionSettled: entry(
      { moves: Schema.Number },
      {
        modelToDependencies: (model) => ({ moves: modelToReader(model)?.moves ?? 0 }),
        dependenciesToStream: ({ moves }) =>
          moves === 0
            ? Stream.empty
            : Stream.fromEffect(Effect.as(Effect.sleep("3 seconds"), SettledReaderPosition())).pipe(
                Stream.merge(whenPageIs("hidden", SettledReaderPosition)),
                Stream.take(1),
              ),
      },
    ),
    readerReturned: entry(
      { open: Schema.Boolean },
      {
        modelToDependencies: (model) => ({ open: modelToReader(model) !== null }),
        dependenciesToStream: ({ open }) =>
          open ? whenPageIs("visible", RequestedPositionSync) : Stream.empty,
      },
    ),
    readerSwipe: entry(
      { open: Schema.Boolean, pane: ReaderPane },
      {
        modelToDependencies: (model) => {
          const reader = modelToReader(model);
          return { open: reader !== null, pane: reader?.pane ?? "reader" };
        },
        dependenciesToStream: ({ open, pane }) => (open ? readerSwipeStream(pane) : Stream.empty),
      },
    ),
  }));
};

/**
 * The reader slice: the Mounts that own epub.js and PDF.js, the Commands that
 * act on whichever document is live, and the update and view built over them.
 * One slice per running application — the Mounts hold the live handles.
 */
export const makeReaderSlice = ({ loadSource, snapshotFor }: ReaderEnvironment) => {
  const epub = makeEpubMount({ loadSource });
  const pdf = makePdfMount(browserPdfMountEnvironment(loadSource));
  const backendFor = (kind: SourceKind): ReaderBackend => (kind === "epub" ? epub : pdf);

  const epubSpread = (layout: PdfPageLayout) => (layout === "auto" ? "auto" : "none");

  const readerAction = <const Name extends string, Fields extends Schema.Struct.Fields>(
    name: Name,
    args: Fields,
    run: (args: Schema.Schema.Type<Schema.Struct<Fields>>) => Effect.Effect<void, unknown>,
  ) =>
    Command.define(name, {
      args,
      messages: [CompletedReaderAction],
      execute: (input) =>
        run(input).pipe(
          Effect.catch((error) => Effect.sync(() => console.error("Reader command failed", error))),
          Effect.as(CompletedReaderAction()),
        ),
    });

  const SearchReader = Command.define("SearchReader", {
    args: { query: Schema.String, kind: SourceKind },
    messages: [SearchedReader, FailedReaderSearch],
    execute: ({ query, kind }) =>
      backendFor(kind)
        .search(query)
        .pipe(
          Effect.map((matches) => SearchedReader({ query, matches })),
          Effect.catch((error) =>
            Effect.sync(() => {
              console.error("Reader search failed", error);
              return FailedReaderSearch({ query });
            }),
          ),
        ),
  });

  const TurnReaderPage = readerAction(
    "TurnReaderPage",
    {
      direction: Schema.Literals(["next", "previous"]),
      kind: SourceKind,
      zoomPercent: Schema.Number,
    },
    ({ direction, kind, zoomPercent }) => backendFor(kind).turnPage(direction, zoomPercent),
  );
  const GoToSearchMatch = readerAction(
    "GoToSearchMatch",
    { match: ReaderSearchMatch, kind: SourceKind },
    ({ match, kind }) =>
      Effect.andThen(
        backendFor(kind).goTo(match.anchor),
        backendFor(kind).setSearchHighlight(match),
      ),
  );
  const GoToReaderAnchor = readerAction(
    "GoToReaderAnchor",
    { anchor: HighlightAnchor, kind: SourceKind },
    ({ anchor, kind }) => backendFor(kind).goTo(anchor),
  );
  const ClearSearchHighlight = readerAction(
    "ClearSearchHighlight",
    { kind: SourceKind },
    ({ kind }) => backendFor(kind).setSearchHighlight(null),
  );
  const PaintReaderHighlights = readerAction(
    "PaintReaderHighlights",
    { highlights: Schema.Array(ReaderHighlight), kind: SourceKind },
    ({ highlights, kind }) => backendFor(kind).syncHighlights(highlights),
  );
  const DismissReaderSelection = readerAction(
    "DismissReaderSelection",
    { kind: SourceKind },
    ({ kind }) => backendFor(kind).dismissSelection,
  );
  // PdfSpreadRendered publishes the fitted zoom with the completed render.
  // Feeding it back through ApplyPdfZoom would misclassify the fit itself as
  // a manual zoom and immediately turn persistent fit mode back off.
  const FitPdfToText = readerAction("FitPdfToText", {}, () => pdf.fitToText);
  const ApplyPdfZoom = readerAction("ApplyPdfZoom", { percent: Schema.Number }, ({ percent }) =>
    pdf.setZoom(percent),
  );
  // Both relayout the open book in place, which keeps the reader's place; the
  // Mount reports the re-counted pages as RelaidOutEpub once they are measured.
  const SetEpubFontSize = readerAction("SetEpubFontSize", { points: Schema.Number }, ({ points }) =>
    epub.setFontSize(points),
  );
  const SetEpubSpread = readerAction("SetEpubSpread", { layout: PdfPageLayout }, ({ layout }) =>
    epub.setSpread(epubSpread(layout)),
  );

  const RestoreReaderPosition = Command.define("RestoreReaderPosition", {
    args: { ...readerAccountScope, policy: ReadingPositionOpenPolicy },
    messages: [RestoredReaderPosition],
    execute: ({ policy, ...scope }) =>
      restorePosition(scope, policy).pipe(
        Effect.map((position) => RestoredReaderPosition({ ...scope, position })),
      ),
  });

  const RecordReaderPosition = readerAction(
    "RecordReaderPosition",
    { ...readerAccountScope, position: SourceReadingPosition },
    ({ position, ...scope }) => Effect.sync(() => recordPosition(scope, position)),
  );
  const PushReaderPosition = readerAction("PushReaderPosition", readerAccountScope, pushPosition);

  const SaveReaderBookmark = Command.define("SaveReaderBookmark", {
    args: {
      ...readerAccountScope,
      position: SourceReadingPosition,
      oldColor: Schema.NullOr(BookmarkColor),
      newColor: Schema.NullOr(BookmarkColor),
    },
    messages: [RestoredReaderBookmarks],
    // Shown from this device at once; the account hears about it in the background.
    execute: ({ oldColor, newColor, position, ...scope }) =>
      Effect.gen(function* () {
        if (oldColor !== null) setBookmark(scope, oldColor, position, true);
        if (newColor !== null) setBookmark(scope, newColor, position, false);
        yield* Effect.forkDetach(syncBookmarks(scope));
        return RestoredReaderBookmarks({ ...scope, bookmarks: localBookmarks(scope) });
      }),
  });

  const SyncReaderBookmarks = Command.define("SyncReaderBookmarks", {
    args: readerAccountScope,
    messages: [RestoredReaderBookmarks],
    execute: (scope) =>
      syncBookmarks(scope).pipe(
        Effect.map((bookmarks) => RestoredReaderBookmarks({ ...scope, bookmarks })),
      ),
  });

  const LoadReaderSnapshot = Command.define("LoadReaderSnapshot", {
    args: { sourceId: Schema.String },
    messages: [ShowedReaderSnapshot],
    execute: ({ sourceId }) =>
      Effect.promise(async () => {
        // IndexedDB is only a paint optimization. Safari can leave an open
        // request pending, so storage never gets to hold the real reader shut.
        const snapshot = await Promise.race([
          snapshotFor(sourceId),
          new Promise<null>((resolve) => {
            setTimeout(() => {
              resolve(null);
            }, 100);
          }),
        ]);
        return ShowedReaderSnapshot({ sourceId, snapshot });
      }),
  });

  const placed = (reader: ReaderWorkspace, place: EpubPlace): ReaderWorkspace => {
    // The page's first line changes with the window and the text size. While the
    // place the reader had is still on the page, that stays their place.
    const { position } = reader;
    const stayed =
      position?.kind === "epub" &&
      place.cfi !== null &&
      place.endCfi !== undefined &&
      cfiIsVisible(position.cfi, place.cfi, place.endCfi);
    const cfi = stayed ? position.cfi : place.cfi;
    return {
      ...reader,
      epubPlace: place,
      page: place.count.page,
      totalPages: place.count.total,
      percentage: place.count.percentage,
      atStart: place.atStart,
      atEnd: place.atEnd,
      position: cfi === null ? position : { kind: "epub", cfi, percentage: place.count.percentage },
    };
  };

  /** The renderer navigates by anchor, and a stored place is one in all but
   *  name: a CFI for an epub, a page for a PDF. */
  const goToPlace = (kind: SourceKind, place: SourceReadingPosition) => {
    const anchor: HighlightAnchor =
      place.kind === "epub"
        ? { kind: "epub-cfi", value: place.cfi }
        : { kind: "pdf-text", page: place.page, rects: [] };
    return GoToReaderAnchor({ anchor, kind });
  };

  const updateReader = (reader: ReaderWorkspace, message: ReaderMessage): ReaderUpdate => {
    const { kind } = reader;
    const unchanged: ReaderUpdate = [reader, []];
    const set = (patch: Partial<ReaderWorkspace>, ...commands: ReaderUpdate[1]): ReaderUpdate => [
      { ...reader, ...patch },
      commands,
    ];
    const saveBookmark = (
      position: SourceReadingPosition | null,
      oldColor: BookmarkColor | null,
      newColor: BookmarkColor | null,
    ) => {
      const scope = accountScopeOf(reader);
      return scope === null || position === null
        ? []
        : [SaveReaderBookmark({ ...scope, position, oldColor, newColor })];
    };
    /** A renderer reports its place after every layout. Only a new one is dated
     *  and kept, or merely opening a book would outrank reading done elsewhere. */
    const moveTo = (moved: ReaderWorkspace): ReaderUpdate => {
      const scope = accountScopeOf(moved);
      const { position } = moved;
      return scope === null || position === null || samePlace(reader.position, position)
        ? [moved, []]
        : [{ ...moved, moves: moved.moves + 1 }, [RecordReaderPosition({ ...scope, position })]];
    };
    // News of another book means nothing to this one. For a highlight jump, the
    // host opens that book and replays the jump once it is ready.
    if (
      message._tag !== "SelectedReaderSource" &&
      "sourceId" in message &&
      message.sourceId !== reader.sourceId
    )
      return unchanged;
    switch (message._tag) {
      case "SelectedReaderSource":
        return [openReader(message), [LoadReaderSnapshot({ sourceId: message.sourceId })]];
      case "ChangedReaderSearch":
        return set(
          { ...NO_MATCHES, searchQuery: message.query, searchStatus: "idle", searchMarked: false },
          ClearSearchHighlight({ kind }),
        );
      case "OpenedReaderSearch":
        return set({ searchOpen: true });
      case "ClosedReaderSearch":
        // The match it jumped to stays marked: closing the bar is not leaving
        // the place search found.
        return set({ ...NO_MATCHES, searchOpen: false, searchStatus: "idle" });
      case "DismissedSearchMark":
        return reader.searchMarked
          ? set({ searchMarked: false }, ClearSearchHighlight({ kind }))
          : unchanged;
      case "RequestedReaderSearch":
        return reader.searchQuery.trim() === "" || reader.searchStatus === "searching"
          ? unchanged
          : set(
              { ...NO_MATCHES, searchStatus: "searching" },
              SearchReader({ query: reader.searchQuery, kind }),
            );
      case "SearchedReader":
      case "FailedReaderSearch": {
        // A closed or replaced search is not waiting for these any more.
        if (reader.searchStatus !== "searching" || reader.searchQuery !== message.query)
          return unchanged;
        if (message._tag === "FailedReaderSearch")
          return set({ ...NO_MATCHES, searchStatus: "failed" });
        const [match] = message.matches;
        const found = {
          ...NO_MATCHES,
          searchMatches: message.matches,
          searchStatus: "complete",
        } as const;
        return match === undefined
          ? set(found)
          : set({ ...found, searchMarked: true }, GoToSearchMatch({ match, kind }));
      }
      case "SelectedSearchMatch": {
        const count = reader.searchMatches.length;
        const activeSearchMatch = ((message.index % count) + count) % count;
        const match = reader.searchMatches[activeSearchMatch];
        return match === undefined
          ? unchanged
          : set({ activeSearchMatch, searchMarked: true }, GoToSearchMatch({ match, kind }));
      }
      case "ChangedReaderLayout": {
        const { layout } = message;
        if (layout === reader.layout) return unchanged;
        const spreadPaneExpanded = reader.spreadPaneExpanded || layout === "auto";
        // A PDF rebuilds through its Mount key instead.
        return set(
          { layout, spreadPaneExpanded },
          ...(kind === "epub" ? [SetEpubSpread({ layout })] : []),
        );
      }
      case "SteppedReaderZoom": {
        const grows = message.direction === "in";
        if (kind === "epub") {
          const points = clamp(reader.fontSizePoints + (grows ? 2 : -2), 8, 48);
          return set({ fontSizePoints: points }, SetEpubFontSize({ points }));
        }
        // Proportional PDF steps stay fine at every scale and can keep
        // shrinking without crossing zero or hitting an arbitrary minimum.
        const percent = grows ? reader.zoomPercent * 1.05 : reader.zoomPercent / 1.05;
        return set({ zoomPercent: percent }, ApplyPdfZoom({ percent }));
      }
      case "TurnedReaderPage": {
        const { zoomPercent } = reader;
        const turn = TurnReaderPage({ direction: message.direction, kind, zoomPercent });
        // Turning on from the page search found is moving on from its match.
        return reader.searchMarked
          ? set({ searchMarked: false }, ClearSearchHighlight({ kind }), turn)
          : [reader, [turn]];
      }
      case "ShowedReaderHighlights": {
        const { highlights } = message;
        return set({ highlights }, PaintReaderHighlights({ highlights, kind }));
      }
      case "SteppedReaderChrome":
        return set({ chromeLevel: stepChrome(reader.chromeLevel, message.direction) });
      case "ToggledReaderChrome":
        return set({ chromeLevel: reader.chromeLevel === 0 ? 2 : 0 });
      case "SwitchedReaderPane":
        return set({ pane: message.pane });
      case "IdentifiedReaderSession": {
        const { userId, groupId, positionPolicy: policy } = message;
        const scope = { userId, groupId, sourceId: reader.sourceId };
        return set(
          {
            ...scope,
            // The Mount is withheld until the place is known, then opens there.
            loading: true,
            positionStatus: "loading",
            bookmarksStatus: "loading",
            moves: 0,
          },
          RestoreReaderPosition({ ...scope, policy }),
          SyncReaderBookmarks(scope),
        );
      }
      case "ClearedReaderIdentity":
        return set({
          userId: null,
          groupId: null,
          // A renderer waiting on private progress can open without it.
          positionStatus: reader.positionStatus === "loading" ? "ready" : reader.positionStatus,
          bookmarks: [],
          bookmarksStatus: "idle",
          bookmarkMenuOpen: false,
          bookmarkJumpMenuOpen: false,
        });
      case "RestoredReaderPosition": {
        if (!matchesReaderAccount(reader, message)) return unchanged;
        return set({ position: message.position ?? reader.position, positionStatus: "ready" });
      }
      case "SettledReaderPosition":
      case "RequestedPositionSync": {
        const scope = accountScopeOf(reader);
        if (scope === null) return unchanged;
        const push = PushReaderPosition(scope);
        return message._tag === "SettledReaderPosition"
          ? [reader, [push]]
          : [reader, [push, SyncReaderBookmarks(scope)]];
      }
      case "RestoredReaderBookmarks":
        return matchesReaderAccount(reader, message)
          ? set({ bookmarks: message.bookmarks, bookmarksStatus: "ready" })
          : unchanged;
      case "PressedBookmarkButton": {
        if (reader.bookmarksStatus !== "ready") return unchanged;
        if (bookmarkAtCurrentPlace(reader) !== null)
          return set({ ...CLOSED_MENUS, bookmarkMenuOpen: !reader.bookmarkMenuOpen });
        const used = new Set(liveBookmarks(reader).map((bookmark) => bookmark.color));
        const color = BOOKMARK_COLORS.find((candidate) => !used.has(candidate));
        return color === undefined
          ? unchanged
          : [reader, saveBookmark(reader.position, null, color)];
      }
      case "ChangedBookmarkColor":
      case "RemovedBookmark": {
        const current = bookmarkAtCurrentPlace(reader);
        const newColor = message._tag === "RemovedBookmark" ? null : message.color;
        return current === null
          ? unchanged
          : set(
              { bookmarkMenuOpen: false },
              ...saveBookmark(current.position, current.color, newColor),
            );
      }
      case "ToggledBookmarkJumpMenu":
        return set({ ...CLOSED_MENUS, bookmarkJumpMenuOpen: !reader.bookmarkJumpMenuOpen });
      case "JumpedToBookmarkColor": {
        const bookmark = liveBookmarks(reader).find((one) => one.color === message.color);
        return bookmark === undefined
          ? unchanged
          : set({ bookmarkJumpMenuOpen: false }, goToPlace(kind, bookmark.position));
      }
      case "ShowedReaderSnapshot":
        return set({ snapshot: message.snapshot });
      case "CommittedReaderSelection":
        // The selection becomes a note or a highlight in the notes slice; the
        // reader's part is to let go of it and show the pane it landed in.
        return reader.selection === null
          ? unchanged
          : set({ selection: null, pane: "notes" }, DismissReaderSelection({ kind }));
      case "DismissedReaderSelection":
        return set({ selection: null }, DismissReaderSelection({ kind }));
      case "JumpedToHighlight":
        return set({ pane: "reader" }, GoToReaderAnchor({ anchor: message.anchor, kind }));
      case "ToggledBookMenu":
        return set({ ...CLOSED_MENUS, bookMenuOpen: !reader.bookMenuOpen });
      case "ClosedReaderMenus":
        return set(CLOSED_MENUS);
      case "StartedBookRename":
        return set({ renamingBook: true, bookTitleDraft: message.title });
      case "ChangedBookTitleDraft":
        return set({ bookTitleDraft: message.title });
      case "CancelledBookRename":
        return set({ renamingBook: false, bookTitleDraft: "" });
      case "RequestedFitToText":
        return kind === "pdf" ? [reader, [FitPdfToText({})]] : unchanged;
      case "RelaidOutEpub":
        // The reader did not move, so the count changes and nothing is recorded.
        return [placed(reader, message.place), []];
      case "OpenedEpub": {
        const opened = { ...reader, loading: false, title: message.title };
        return [
          message.place === null ? opened : placed(opened, message.place),
          [PaintReaderHighlights({ highlights: reader.highlights, kind })],
        ];
      }
      case "MovedEpub":
        return moveTo(placed(reader, message.place));
      case "SelectedEpubText":
        return set({
          selection: {
            anchor: { kind: "epub-cfi", value: message.cfi },
            quote: message.quote,
            point: message.point,
          },
        });
      case "ClearedEpubSelection":
        return set({ selection: null });
      case "FailedEpubLoad":
      case "PdfDocumentLoadFailed":
        return set({ loading: false, error: message.message });
      case "PdfDocumentReady":
        return set({
          title: message.title,
          totalPages: message.totalPages,
          zoomPercent: message.zoom,
        });
      case "PdfSpreadRendered":
        return set(
          {
            loading: false,
            page: message.pages[0] ?? 1,
            facingPage: message.pages[1] ?? null,
            totalPages: message.total,
            percentage: message.percentage,
            zoomPercent: message.zoom,
            atStart: message.atStart,
            atEnd: message.atEnd,
          },
          // The spread rebuilt its panes, so whatever they held is gone.
          PaintReaderHighlights({ highlights: reader.highlights, kind }),
        );
      case "PdfPositionChanged":
        return moveTo({ ...reader, position: message.position });
      case "PdfSelectionChanged": {
        const { anchor, quote, point } = message;
        return set({
          selection:
            anchor === null || quote === null || point === null ? null : { anchor, quote, point },
        });
      }
      case "ClickedEpubHighlight":
      case "CompletedReaderAction":
        return unchanged;
    }
  };

  const readerView = <Message>(
    reader: ReaderWorkspace,
    context: ReaderViewContext<Message>,
    h: ReaderBuilder<Message>,
  ): Html => {
    const { sourceId, groupRef, position, layout, smartArrows, snapshot } = reader;
    // The Mount owns whatever the key identifies: a PDF layout change rebuilds
    // the document, an EPUB relayouts in place, and a restored place seeds the
    // first acquisition after the loading status.
    const [mountKey, mount] =
      reader.kind === "epub"
        ? [
            `epub:${sourceId}`,
            epub.Mount({
              sourceId,
              groupRef,
              initialCfi: position?.kind === "epub" ? position.cfi : null,
              spread: epubSpread(layout),
              fontSizePoints: reader.fontSizePoints,
              colors: context.colors,
            }),
          ]
        : [
            `pdf:${sourceId}:${layout}:${smartArrows}`,
            pdf.Mount({
              sourceId,
              groupRef,
              initialPage: position?.kind === "pdf" ? position.page : reader.page || 1,
              zoom: reader.zoomPercent,
              layout,
              colors: { background: context.colors.background, text: context.colors.text },
              smartArrows,
            }),
          ];
    // A snapshot of the last render stands in until the book paints, so
    // reopening a book is not an empty frame.
    const loadingSurface =
      snapshot === null
        ? loadingView(h, "loading--reader")
        : h.div(
            [h.Class("reader-snapshot"), h.AriaHidden(true)],
            [
              h.img([
                h.Src(snapshot.dataUrl),
                h.Width(String(snapshot.width)),
                h.Height(String(snapshot.height)),
                h.Alt(""),
              ]),
            ],
          );
    const pageTurn = (id: string, modifier: string, text: string) =>
      buttonView(
        h,
        {
          ...named(text),
          className: `reader-page-turn reader-page-turn--${modifier}`,
          onClick: context.onCommand(id),
        },
        [],
      );
    const { readerOnlyControl } = context;

    return h.section(
      [
        h.AriaLabel("Reader"),
        h.Class(reader.chromeLevel >= 2 ? "reader reader--chrome-hidden" : "reader"),
      ],
      [
        // Chrome hides in two steps, and both are CSS collapses rather than
        // removals, so the bars animate out.
        h.div(
          [h.Key("toolbar"), h.Class("reader-bar")],
          [
            bookMenu(reader, context, h),
            pageCount(reader, h),
            h.span([h.Class("spacer")], []),
            ...readerZoom(reader, context, h),
            bookmarkControls(reader, context, h),
            readerOnlyControl === null
              ? null
              : buttonView(
                  h,
                  {
                    ...named(readerOnlyControl.expanded ? "Show split view" : "Show reader only"),
                    onClick: readerOnlyControl.onToggle,
                  },
                  [readerOnlyControl.expanded ? "←" : "→"],
                ),
          ],
        ),
        reader.searchOpen ? searchRow(reader, h) : null,
        reader.searchOpen && reader.searchMatches.length > 0 ? searchResults(reader, h) : null,
        reader.error === null ? null : h.p([h.Key("error"), h.Role("alert")], [reader.error]),
        h.div(
          // Rows above the stage come and go. Matched by position, the stage
          // would be rebuilt each time, and the book reopened under it.
          [h.Key("stage"), h.Class("reader-stage")],
          [
            h.div(
              [
                h.Key(`${mountKey}:${reader.positionStatus}`),
                ...(reader.positionStatus === "loading" ? [] : [h.OnMount(mount)]),
                h.Class("reader-surface"),
              ],
              [reader.loading ? loadingSurface : null],
            ),
            reader.loading || reader.atStart
              ? null
              : pageTurn("reader.previous", "prev", "Previous page"),
            reader.loading || reader.atEnd ? null : pageTurn("reader.next", "next", "Next page"),
          ],
        ),
        // The selection popup is placed at the point the renderer reported, in
        // viewport coordinates.
        reader.selection === null ? null : selectionActions(reader.selection, context, h),
      ],
    );
  };

  return { update: updateReader, view: readerView, epub, pdf };
};
