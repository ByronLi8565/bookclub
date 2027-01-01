import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Command, Mount, Subscription } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { HighlightAnchor, QuoteSelector } from "../../shared/types/notes.ts";
import { BOOKMARK_COLORS, BookmarkColor, StoredBookmark } from "../../shared/types/bookmarks.ts";
import { SourceReadingPosition } from "../../shared/types/readingPositions.ts";
import { clamp } from "../../shared/format.ts";
import { SourceKind, type SourceSummary } from "../../shared/types/sources.ts";
import {
  Margins,
  PdfPageLayout,
  ReadingPositionOpenPolicy,
  SmartArrows,
} from "../../shared/types/userPrefs.ts";
import { downloadBook } from "../logic/groups/bookDownload.ts";
import { getCachedSource, putCachedSource } from "../logic/groups/sourceCache.ts";
import { getRenderSnapshot } from "../logic/reader/renderSnapshot.ts";
import { localBookmarks, setBookmark, syncBookmarks } from "../logic/settings/bookmarks.ts";
import type { ReaderRef } from "../logic/settings/deviceRecords.ts";
import {
  pushPosition,
  recordPosition,
  restorePosition,
} from "../logic/settings/readingPositions.ts";
import { anchorOf, pageOf, type NotePlace } from "../logic/reader/places.ts";
import { buttonView, named } from "./button.ts";
import {
  checkIconView,
  arrowIconView,
  bookmarkIconView,
  listIconView,
  notesPaneIconView,
  searchIconView,
} from "./icons.ts";
import { inlineEditView } from "./inlineEdit.ts";
import { loadingView } from "./loading.ts";
import { menuView } from "./menu.ts";
import { tagGuard } from "./messageGuard.ts";
import type { CommandBinding, UserCommand } from "./userCommands.ts";
import {
  EpubMountMessage,
  EpubPlace,
  cfiIsVisible,
  makeEpubMount,
  type EpubColors,
} from "./mounts/epub.ts";
import { PdfMountMessage, makePdfMount } from "./mounts/pdf.ts";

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

export const ReaderPane = Schema.Literals(["reader", "notes"]);
export type ReaderPane = typeof ReaderPane.Type;

const ReaderMenu = Schema.Literals(["books", "bookmark", "view", "places"]);

/** An entry of the book's own contents. */
export const Chapter = Schema.Struct({
  title: Schema.String,
  depth: Schema.Number,
  anchor: HighlightAnchor,
  page: Schema.NullOr(Schema.Number),
});
export type Chapter = typeof Chapter.Type;

export const ReaderSnapshotImage = Schema.Struct({
  dataUrl: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
});
export type ReaderSnapshotImage = typeof ReaderSnapshotImage.Type;

export const ReaderWorkspace = Schema.Struct({
  openMenu: Schema.NullOr(ReaderMenu),
  renamingBook: Schema.Boolean,
  bookTitleDraft: Schema.String,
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
  /** EPUB presses or PDF pages; a zero total has not been measured yet. */
  page: Schema.Number,
  /** The right-hand page beside `page` in a PDF spread. */
  facingPage: Schema.NullOr(Schema.Number),
  totalPages: Schema.Number,
  percentage: Schema.Number,
  atStart: Schema.Boolean,
  atEnd: Schema.Boolean,
  /** Reaching the end asks whether the book is read, until this opening of it has an answer. */
  readPrompt: Schema.Literals(["idle", "asking", "answered"]),
  layout: PdfPageLayout,
  margins: Margins,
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
  barsHidden: Schema.Boolean,
  /** Whether this view of the book shows its progress bar. Null follows the preference. */
  progressShown: Schema.NullOr(Schema.Boolean),
  /** A page being typed or dragged to. */
  pageDraft: Schema.NullOr(Schema.String),
  /** Read from the book when its list is first opened. */
  chapters: Schema.NullOr(Schema.Array(Chapter)),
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
export const ChangedReaderLayout = m("ChangedReaderLayout", {
  layout: PdfPageLayout,
  margins: Margins,
});
export const SteppedReaderZoom = m("SteppedReaderZoom", {
  direction: Schema.Literals(["in", "out"]),
});
export const TurnedReaderPage = m("TurnedReaderPage", {
  direction: Schema.Literals(["next", "previous"]),
  /** Skips scrolling through the page first. */
  whole: Schema.optionalKey(Schema.Boolean),
});
/** Asks for the page typed or slid to: the draft, as `update` last heard it. */
export const SubmittedPageDraft = m("SubmittedPageDraft");
export const ChangedPageDraft = m("ChangedPageDraft", { page: Schema.NullOr(Schema.String) });
export const LoadedChapters = m("LoadedChapters", {
  sourceId: Schema.String,
  chapters: Schema.Array(Chapter),
});
export const ShowedReaderProgress = m("ShowedReaderProgress", { shown: Schema.Boolean });
export const ShowedReaderHighlights = m("ShowedReaderHighlights", {
  highlights: Schema.Array(ReaderHighlight),
});
const SEARCH_RESULTS_PAGE = 100;

export const ToggledReaderBars = m("ToggledReaderBars");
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
export const ToggledReaderMenu = m("ToggledReaderMenu", { menu: ReaderMenu });
export const ClosedReaderMenus = m("ClosedReaderMenus");
export const StartedBookRename = m("StartedBookRename", { title: Schema.String });
export const ChangedBookTitleDraft = m("ChangedBookTitleDraft", { title: Schema.String });
export const CancelledBookRename = m("CancelledBookRename");
/** A note's highlight names the book it lives in, because the note list shows
 *  every book's notes and the one being read is often not the one clicked. */
export const PendingJump = Schema.Struct({ sourceId: Schema.String, anchor: HighlightAnchor });

export const JumpedToHighlight = m("JumpedToHighlight", PendingJump.fields);
export const AnsweredReadPrompt = m("AnsweredReadPrompt");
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
  SubmittedPageDraft,
  ChangedPageDraft,
  LoadedChapters,
  ShowedReaderProgress,
  ShowedReaderHighlights,
  ToggledReaderBars,
  SwitchedReaderPane,
  IdentifiedReaderSession,
  ClearedReaderIdentity,
  RestoredReaderPosition,
  RequestedPositionSync,
  SettledReaderPosition,
  PressedBookmarkButton,
  ChangedBookmarkColor,
  RemovedBookmark,
  RestoredReaderBookmarks,
  ShowedReaderSnapshot,
  CommittedReaderSelection,
  DismissedReaderSelection,
  RequestedFitToText,
  ToggledReaderMenu,
  ClosedReaderMenus,
  StartedBookRename,
  ChangedBookTitleDraft,
  CancelledBookRename,
  JumpedToHighlight,
  AnsweredReadPrompt,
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

  offer("reader.search", "Search in book", OpenedReaderSearch());
  offer(
    "reader.books",
    reader.openMenu === "books" ? "Close book menu" : "Choose a book",
    ToggledReaderMenu({ menu: "books" }),
  );
  offer(
    "reader.chrome",
    reader.barsHidden ? "Show controls" : "Hide controls",
    ToggledReaderBars(),
  );
  offer(
    reader.barsHidden ? "reader.chrome-show" : "reader.chrome-hide",
    reader.barsHidden ? "Show bars" : "Hide bars",
    ToggledReaderBars(),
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
  offer("reader.places", "Contents, bookmarks and notes", ToggledReaderMenu({ menu: "places" }), {
    keywords: ["chapters", "jump to bookmark", "go to page"],
  });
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
export const loadBookBytes = async (sourceId: string, groupRef: string): Promise<ArrayBuffer> => {
  const cached = await getCachedSource(sourceId);
  if (cached !== null) return cached.arrayBuffer();

  const file = await Effect.runPromise(downloadBook(groupRef, sourceId));
  void putCachedSource(sourceId, file);
  return file.arrayBuffer();
};

/** What the reader's controls need from the club around it: which books there are,
 *  and what selecting, renaming or adding one means to the host. */
export interface ReaderViewContext<Message> {
  readonly books: readonly SourceSummary[];
  /** The listed books the reader has asked not to be shown. */
  readonly hiddenBooks: ReadonlySet<string>;
  readonly readBooks: ReadonlySet<string>;
  readonly title: string | null;
  readonly onSelectBook: (sourceId: string) => Message;
  readonly onRenameBook: ((sourceId: string, title: string) => Message) | null;
  readonly onRenameClub: Message | null;
  readonly onAddBook: Message | null;
  readonly onChangeLayout: (layout: PdfPageLayout) => Message;
  readonly onCommand: (id: string) => Message;
  readonly narrow: boolean;
  /** Null where the notes have no pane beside the book. */
  readonly notesHidden: boolean | null;
  readonly progressShown: boolean;
  readonly notePlaces: readonly NotePlace[];
  /** Only an EPUB session needs this at mount time — its content lives in an
   *  iframe the app's `:root` custom properties can't reach. A later theme
   *  change is pushed in through `ApplyReaderColors` instead of a remount. */
  readonly colors: EpubColors;
}

type ReaderBuilder<Message> = HtmlBuilder<Message | ReaderMessage>;

const capitalized = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/** A borderless icon in the header or the progress bar. */
export const toolView = <Message>(
  h: HtmlBuilder<Message>,
  tool: {
    readonly title: string;
    readonly onClick: Message;
    readonly expanded?: boolean;
    readonly disabled?: boolean;
  },
  icon: Html | string,
): Html =>
  buttonView(
    h,
    {
      ...named(tool.title),
      className: "tool",
      disabled: tool.disabled,
      onClick: tool.onClick,
      attributes: tool.expanded === undefined ? [] : [h.AriaExpanded(tool.expanded)],
    },
    [icon],
  );

/** A stored title, else the open book's parsed one, else the kind and a short id. */
const bookLabel = (book: SourceSummary, activeTitle: string | null, isActive: boolean): string =>
  book.title ??
  (isActive && activeTitle !== null
    ? activeTitle
    : `${book.kind.toUpperCase()} · ${book.id.slice(0, 8)}`);

export const bookMenuView = <Message>(
  reader: ReaderWorkspace,
  context: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html => {
  const { books, onRenameBook, onRenameClub, onAddBook } = context;
  const active = books.find((book) => book.id === reader.sourceId) ?? null;
  const label = active === null ? (context.title ?? "") : bookLabel(active, context.title, true);
  if (reader.renamingBook && onRenameBook !== null)
    return inlineEditView<Message | ReaderMessage>(h, {
      className: "topbar-title-edit",
      label: "book title",
      value: reader.bookTitleDraft,
      onInput: (title) => ChangedBookTitleDraft({ title }),
      onCommit: onRenameBook(reader.sourceId, reader.bookTitleDraft.trim()),
      onCancel: CancelledBookRename(),
    });
  const title = h.span([h.Class("reader-title")], [label]);
  const actions = [
    onRenameBook === null || label === ""
      ? null
      : { text: "Rename book", onClick: StartedBookRename({ title: label }) },
    onRenameClub === null ? null : { text: "Rename club", onClick: onRenameClub },
    onAddBook === null ? null : { text: "Add a book", onClick: onAddBook },
  ];
  if (books.length <= 1 && actions.every((action) => action === null)) return title;
  const open = reader.openMenu === "books";
  const readMark = h.span(
    [h.Class("menu-tick"), h.Role("img"), h.AriaLabel("Read")],
    [checkIconView(h)],
  );
  return h.div(
    [h.Class("book-menu reader-menu")],
    [
      buttonView(
        h,
        {
          className: "book-button",
          title: "Switch book",
          onClick: context.onCommand("reader.books"),
          attributes: [h.AriaHasPopup("menu"), h.AriaExpanded(open)],
        },
        [title, h.span([h.AriaHidden(true)], ["\u25BE"])],
      ),
      open
        ? menuView<Message | ReaderMessage>(h, "Books", [
            books
              .filter((book) => !context.hiddenBooks.has(book.id))
              .map((book) => {
                const checked = book.id === reader.sourceId;
                const text = bookLabel(book, context.title, checked);
                return {
                  text,
                  title: `Open ${text}`,
                  checked,
                  ...(context.readBooks.has(book.id) ? { mark: readMark } : undefined),
                  onClick: context.onSelectBook(book.id),
                };
              }),
            actions,
          ])
        : null,
    ],
  );
};

/** Zoom or text size, fit and layout. A phone never has room for two pages. */
export const viewControlsView = <Message>(
  reader: ReaderWorkspace,
  { onCommand, onChangeLayout, narrow }: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html => {
  const isEpub = reader.kind === "epub";
  const shown = Number((isEpub ? reader.fontSizePoints : reader.zoomPercent).toPrecision(4));
  const zoomButton = (id: string, title: string, sign: string) =>
    buttonView(h, { ...named(title), disabled: reader.loading, onClick: onCommand(id) }, [sign]);
  const layoutButton = (layout: PdfPageLayout, text: string) =>
    buttonView(
      h,
      {
        onClick: onChangeLayout(layout),
        attributes: [h.AriaPressed(String(reader.layout === layout))],
      },
      [text],
    );
  return h.div(
    [h.Class("view-controls")],
    [
      h.div(
        [h.Class("segments")],
        [
          zoomButton("reader.zoom-out", isEpub ? "Decrease text size" : "Zoom out", "\u2212"),
          h.span([h.Class("font-size"), h.Role("status")], [`${shown}${isEpub ? " pt" : "%"}`]),
          zoomButton("reader.zoom-in", isEpub ? "Increase text size" : "Zoom in", "+"),
        ],
      ),
      isEpub
        ? null
        : buttonView(h, { disabled: reader.loading, onClick: onCommand("reader.fit") }, [
            "Fit text to screen",
          ]),
      narrow
        ? null
        : h.div(
            [h.Class("segments")],
            [layoutButton("single", "One page"), layoutButton("auto", "Two pages")],
          ),
    ],
  );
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

const bookmarkColorView = <Message>(color: BookmarkColor, h: ReaderBuilder<Message>): Html =>
  h.span(
    [
      h.Class("bookmark-color"),
      h.Style({ background: `var(--bookmark-${color})` }),
      h.AriaHidden(true),
    ],
    [],
  );

const placeView = <Message>(
  h: ReaderBuilder<Message>,
  place: {
    readonly mark: Html;
    readonly text: string;
    readonly detail: string;
    readonly onClick: ReaderMessage;
    readonly depth?: number;
    readonly current?: boolean;
  },
): Html =>
  buttonView(
    h,
    {
      className: "place",
      onClick: place.onClick,
      attributes: [
        h.Style({ "--depth": String(place.depth ?? 0) }),
        ...(place.current === true ? [h.AriaCurrent("location")] : []),
      ],
    },
    [place.mark, h.span([h.Class("truncate")], [place.text]), h.span([], [place.detail])],
  );

const bookmarkPlacesView = <Message>(
  reader: ReaderWorkspace,
  h: ReaderBuilder<Message>,
): readonly Html[] =>
  liveBookmarks(reader).map(({ color, position }) =>
    placeView(h, {
      mark: bookmarkColorView(color, h),
      text: capitalized(color),
      detail:
        position.kind === "epub" && reader.totalPages === 0
          ? `${Math.round(position.percentage * 100)}%`
          : String(pageOf(position, reader.totalPages)),
      onClick: JumpedToHighlight({ sourceId: reader.sourceId, anchor: anchorOf(position) }),
    }),
  );

const bookmarkMenuView = <Message>(reader: ReaderWorkspace, h: ReaderBuilder<Message>): Html => {
  const saved = liveBookmarks(reader);
  const current = bookmarkAtCurrentPlace(reader);
  if (current === null)
    return saved.length < BOOKMARK_COLORS.length
      ? null
      : h.div(
          [h.Class("popover")],
          [
            h.p([h.Role("alert")], ["All five bookmarks are in use."]),
            ...bookmarkPlacesView(reader, h),
          ],
        );
  const used = new Set(saved.map((bookmark) => bookmark.color));
  return menuView<Message | ReaderMessage>(h, "Edit bookmark", [
    BOOKMARK_COLORS.map((color) => ({
      text: capitalized(color),
      mark: bookmarkColorView(color, h),
      checked: current.color === color,
      disabled: used.has(color) && current.color !== color,
      onClick: ChangedBookmarkColor({ color }),
    })),
    [{ text: "Remove bookmark", onClick: RemovedBookmark() }],
  ]);
};

const bookmarkControls = <Message>(
  reader: ReaderWorkspace,
  { onCommand }: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html => {
  const current = bookmarkAtCurrentPlace(reader);
  const ready = reader.bookmarksStatus === "ready";
  const place = current === null ? "Bookmark this location" : `Edit ${current.color} bookmark`;
  const open = reader.openMenu === "bookmark";
  return h.div(
    [h.Class("reader-menu")],
    [
      toolView(
        h,
        {
          title: ready ? place : "Loading bookmarks",
          disabled: !ready || reader.position === null,
          expanded: open,
          onClick: onCommand("reader.bookmark"),
        },
        bookmarkIconView(h, current === null ? null : `var(--bookmark-${current.color})`),
      ),
      open ? bookmarkMenuView(reader, h) : null,
    ],
  );
};

export const readerToolsView = <Message>(
  reader: ReaderWorkspace,
  context: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): readonly Html[] => {
  const { onCommand, narrow, notesHidden } = context;
  const viewing = reader.openMenu === "view";
  return [
    toolView(h, { title: "Find in book", onClick: onCommand("reader.search") }, searchIconView(h)),
    bookmarkControls(reader, context, h),
    narrow
      ? null
      : h.div(
          [h.Class("reader-menu")],
          [
            toolView(
              h,
              {
                title: "Text size and layout",
                expanded: viewing,
                onClick: ToggledReaderMenu({ menu: "view" }),
              },
              "Aa",
            ),
            viewing ? h.div([h.Class("popover")], [viewControlsView(reader, context, h)]) : null,
          ],
        ),
    notesHidden === null
      ? null
      : toolView(
          h,
          {
            title: notesHidden ? "Show notes" : "Hide notes",
            onClick: onCommand("workspace.notes"),
          },
          notesPaneIconView(h),
        ),
  ];
};

const placesListView = <Message>(
  reader: ReaderWorkspace,
  { notePlaces }: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html => {
  const goTo = (anchor: HighlightAnchor) =>
    JumpedToHighlight({ sourceId: reader.sourceId, anchor });
  const noMark = h.span([], []);
  const chapters = reader.chapters ?? [];
  const reading = chapters.findLast(({ page }) => page !== null && page <= reader.page);
  const sections = [
    ["Bookmarks", bookmarkPlacesView(reader, h)],
    [
      "Notes",
      notePlaces.map(({ anchor, page, quote, authors }) => {
        const names = authors.join(", ");
        return placeView(h, {
          mark: h.span([h.Class("note-pip"), h.AriaHidden(true)], []),
          text: page === null ? quote : names,
          detail: page === null ? names : String(page),
          onClick: goTo(anchor),
        });
      }),
    ],
    [
      "Contents",
      chapters.map((chapter) =>
        placeView(h, {
          mark: noMark,
          text: chapter.title,
          detail: chapter.page === null ? "" : String(chapter.page),
          depth: chapter.depth,
          current: chapter === reading,
          onClick: goTo(chapter.anchor),
        }),
      ),
    ],
  ] as const;
  const filled = sections.filter(([, places]) => places.length > 0);
  return h.nav(
    [h.Class("popover places"), h.AriaLabel("Places in this book")],
    filled.length === 0
      ? [h.p([], [reader.chapters === null ? "\u2026" : "No contents, bookmarks or notes"])]
      : filled.map(([heading, places]) =>
          h.section([h.Key(heading)], [h.h3([h.Class("label")], [heading]), ...places]),
        ),
  );
};

const progressView = <Message>(
  reader: ReaderWorkspace,
  context: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html => {
  const { page, totalPages, pageDraft } = reader;
  const uncounted = totalPages === 0;
  const listing = reader.openMenu === "places";
  const turn = (direction: "next" | "previous", title: string, icon: Html, disabled: boolean) =>
    toolView(h, { title, disabled, onClick: TurnedReaderPage({ direction, whole: true }) }, icon);
  /** Where a page sits on the line, whose ends are the middle of the thumb. */
  const at = (marked: number) => {
    const share = totalPages <= 1 ? 0 : clamp((marked - 1) / (totalPages - 1), 0, 1);
    return h.Style({ "--at": String(share) });
  };
  const markView = (
    className: string,
    marked: number,
    title: string,
    anchor: HighlightAnchor,
    color?: BookmarkColor,
  ) =>
    buttonView(
      h,
      {
        className,
        title,
        onClick: JumpedToHighlight({ sourceId: reader.sourceId, anchor }),
        // The list beside the line offers the same places to a keyboard.
        attributes: [h.Tabindex(-1), h.AriaHidden(true), at(marked)],
      },
      [color === undefined ? h.span([h.Class("note-pip")], []) : bookmarkColorView(color, h)],
    );
  return h.div(
    [h.Key("progress"), h.Class("reader-progress"), h.Role("group"), h.AriaLabel("Progress")],
    [
      turn("previous", "Previous page", arrowIconView(h, "left"), reader.loading || reader.atStart),
      h.div(
        [h.Class("reader-menu places-menu")],
        [
          toolView(
            h,
            {
              title: "Contents, bookmarks and notes",
              disabled: reader.loading,
              expanded: listing,
              onClick: ToggledReaderMenu({ menu: "places" }),
            },
            listIconView(h),
          ),
          listing ? placesListView(reader, context, h) : null,
        ],
      ),
      h.span(
        [h.Class("page-field")],
        [
          h.input([
            h.AriaLabel("Page"),
            h.InputMode("numeric"),
            h.Disabled(uncounted),
            h.Value(pageDraft ?? (uncounted ? "" : String(page))),
            h.OnInput((value) => ChangedPageDraft({ page: value })),
            h.OnBlur(ChangedPageDraft({ page: null })),
            h.OnKeyDownPreventDefault((key) =>
              key === "Enter" ? Option.some(SubmittedPageDraft()) : Option.none(),
            ),
          ]),
          `/ ${uncounted ? "\u2026" : totalPages}`,
        ],
      ),
      h.div(
        [h.Class("progress-line")],
        [
          h.input([
            h.Type("range"),
            h.AriaLabel("Place in book"),
            h.AriaValuetext(`Page ${page} of ${totalPages}`),
            h.Min("1"),
            h.Max(String(Math.max(1, totalPages))),
            h.Disabled(uncounted),
            h.Value(pageDraft ?? String(Math.max(1, page))),
            h.OnInput((value) => ChangedPageDraft({ page: value })),
            h.OnChange(() => SubmittedPageDraft()),
          ]),
          ...(uncounted
            ? []
            : [
                ...context.notePlaces.flatMap(({ page: marked, authors, anchor }) =>
                  marked === null
                    ? []
                    : markView(
                        "progress-mark",
                        marked,
                        `Page ${marked}: ${authors.join(", ")}`,
                        anchor,
                      ),
                ),
                ...liveBookmarks(reader).map(({ color, position }) =>
                  markView(
                    "progress-mark progress-mark--bookmark",
                    pageOf(position, totalPages),
                    `${capitalized(color)} bookmark`,
                    anchorOf(position),
                    color,
                  ),
                ),
              ]),
        ],
      ),
      turn("next", "Next page", arrowIconView(h, "right"), reader.loading || reader.atEnd),
    ],
  );
};

/** All that is left when everything else is hidden. It stays while the progress
 *  bar is open, to close it again. */
const handleView = <Message>(
  reader: ReaderWorkspace,
  { onCommand, progressShown }: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html => {
  const { barsHidden, page, totalPages } = reader;
  const title = barsHidden
    ? "Show controls"
    : progressShown
      ? "Hide progress bar"
      : "Show progress bar";
  return h.div(
    [h.Key("handle"), h.Class("reader-handle")],
    [
      buttonView(
        h,
        {
          title,
          onClick: onCommand(barsHidden ? "reader.chrome" : "reader.progress"),
          attributes: [h.AriaExpanded(!barsHidden && progressShown)],
        },
        [
          h.span(
            [h.Class("page-count"), h.Role("status")],
            [totalPages === 0 ? "" : `${page} / ${totalPages}`],
          ),
        ],
      ),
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
      h.Style({ "--x": `${selection.point.x}px`, "--y": `${selection.point.y}px` }),
    ],
    [
      action("reader.highlight", "Highlight this selection", "Highlight"),
      action("reader.note", "Add a note on this selection", "Add Note"),
    ],
  );
};

/** Leaves the keyboard with the book, whose last page may still be unread. */
const readPromptView = <Message>(
  { onCommand }: ReaderViewContext<Message>,
  h: ReaderBuilder<Message>,
): Html =>
  h.dialog(
    [
      h.Key("read-prompt"),
      h.Open(true),
      h.Class("popover read-prompt"),
      h.AriaLabel("Mark as read?"),
    ],
    [
      h.p([], ["Mark as read?"]),
      h.div(
        [h.Class("confirm-actions")],
        [
          buttonView<Message | ReaderMessage>(h, { onClick: AnsweredReadPrompt() }, ["Not yet"]),
          buttonView<Message | ReaderMessage>(
            h,
            { className: "primary-button", onClick: onCommand("reader.read") },
            ["Mark as read"],
          ),
        ],
      ),
    ],
  );

export const openReader = (input: typeof SelectedReaderSource.Type): ReaderWorkspace => ({
  openMenu: null,
  renamingBook: false,
  bookTitleDraft: "",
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
  readPrompt: "idle",
  layout: "single",
  margins: "medium",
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
  barsHidden: false,
  progressShown: null,
  pageDraft: null,
  chapters: null,
  pane: "reader",
  snapshot: null,
  error: null,
});

const NO_MATCHES = { searchMatches: [], activeSearchMatch: 0 };

export type ReaderUpdate = readonly [
  ReaderWorkspace,
  readonly Command.Command<ReaderMessage, never, never>[],
];

/** What the shared reader asks of whichever renderer is open. EPUB and PDF keep
 *  their imperative library handles inside their own Mounts. */
export interface ReaderBackend {
  search(query: string): Effect.Effect<readonly (typeof ReaderSearchMatch.Type)[], unknown>;
  turnPage(direction: "next" | "previous", smartArrows: SmartArrows): Effect.Effect<void, unknown>;
  setLayout(layout: PdfPageLayout, margins: Margins): Effect.Effect<void, unknown>;
  goTo(anchor: HighlightAnchor): Effect.Effect<void, unknown>;
  goToPage(page: number): Effect.Effect<void, unknown>;
  readonly chapters: Effect.Effect<readonly Chapter[], unknown>;
  setSearchHighlight(match: typeof ReaderSearchMatch.Type | null): Effect.Effect<void, never>;
  syncHighlights(highlights: readonly ReaderHighlight[]): Effect.Effect<void, never>;
  dismissSelection: Effect.Effect<void, never>;
}

const SWIPE_DELTA_PX = 50;
const TAP_DELTA_PX = 10;
const TOUCH_DURATION_MS = 500;
/** What the next press anywhere is for: letting go of these. */
const DISMISSIBLE = ".selection-actions, .reader-menu [aria-expanded=true]";

/** A swipe that starts inside something the user can pan sideways belongs to
 *  that scroller, not to the book. */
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
  return true;
};

/** A highlight answers a tap itself. Its marks take no presses, so only their boxes tell. */
const isOnHighlight = (x: number, y: number): boolean =>
  [
    ...document.querySelectorAll(
      ".pdf-highlights .bc-highlight, .reader-surface g.bc-highlight rect",
    ),
  ]
    .map((mark) => mark.getBoundingClientRect())
    .some(({ left, right, top, bottom }) => x >= left && x <= right && y >= top && y <= bottom);

interface TouchStarted {
  readonly x: number;
  readonly y: number;
  readonly at: number;
  readonly pans: boolean;
  readonly taps: boolean;
}

/** A sideways swipe over the book turns its page; a tap hides or shows the bars. */
const readerTouchStream: Stream.Stream<ReaderMessage> = Stream.callback<ReaderMessage>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let start: TouchStarted | null = null;
      const onStart = ({ touches, target, timeStamp }: TouchEvent) => {
        const touch = touches[0];
        start =
          touch === undefined ||
          touches.length > 1 ||
          !(target instanceof Element) ||
          target.closest(".reader-stage") === null
            ? null
            : {
                x: touch.clientX,
                y: touch.clientY,
                at: timeStamp,
                pans: startedOnHorizontalScroller(target),
                taps:
                  target.closest("button") === null && document.querySelector(DISMISSIBLE) === null,
              };
      };
      const onEnd = ({ changedTouches, timeStamp }: TouchEvent) => {
        const began = start;
        start = null;
        const touch = changedTouches[0];
        if (began === null || touch === undefined || timeStamp - began.at > TOUCH_DURATION_MS)
          return;
        const deltaX = touch.clientX - began.x;
        const across = Math.abs(deltaX);
        const down = Math.abs(touch.clientY - began.y);
        if (across < TAP_DELTA_PX && down < TAP_DELTA_PX) {
          if (began.taps && !isOnHighlight(began.x, began.y))
            Queue.offerUnsafe(queue, ToggledReaderBars());
        } else if (!began.pans && across >= SWIPE_DELTA_PX && across > down)
          Queue.offerUnsafe(
            queue,
            TurnedReaderPage({ direction: deltaX < 0 ? "next" : "previous", whole: true }),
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

/** Presses outside `selector`. One inside an EPUB is only heard as the window losing focus to it. */
export const pressOutsideStream = <Message>(
  selector: string,
  message: Message,
): Stream.Stream<Message> =>
  Stream.merge(
    Subscription.fromEventFilterMap<PointerEvent, Message>({
      target: () => globalThis.document,
      type: "pointerdown",
      toMessage: ({ target }) =>
        target instanceof Element && target.closest(selector) !== null
          ? Option.none()
          : Option.some(message),
    }),
    Subscription.fromEvent<Event, Message>({
      target: () => globalThis.window,
      type: "blur",
      toMessage: () => message,
    }),
  );

export const makeReaderSubscriptions = <Model>(
  modelToReader: (model: Model) => ReaderWorkspace | null,
  canUseKeyboard: (model: Model) => boolean = () => true,
) => {
  const whenPageIs = (state: DocumentVisibilityState, message: () => ReaderMessage) =>
    Subscription.fromEventFilterMap<Event, ReaderMessage>({
      target: globalThis.document,
      type: "visibilitychange",
      toMessage: () =>
        document.visibilityState === state ? Option.some(message()) : Option.none(),
    });

  return Subscription.make<Model, ReaderMessage>()((entry) => ({
    readerKeyboard: entry(
      {
        open: Schema.Boolean,
        menuOpen: Schema.Boolean,
        searchOpen: Schema.Boolean,
        searchMarked: Schema.Boolean,
      },
      {
        modelToDependencies: (model) => {
          const reader = modelToReader(model);
          return {
            open: reader !== null && canUseKeyboard(model),
            menuOpen: reader !== null && reader.openMenu !== null,
            searchOpen: reader?.searchOpen ?? false,
            searchMarked: reader?.searchMarked ?? false,
          };
        },
        dependenciesToStream: ({ open, menuOpen, searchOpen, searchMarked }) =>
          open
            ? Subscription.fromEventFilterMap<KeyboardEvent, ReaderMessage>({
                target: globalThis.document,
                type: "keydown",
                options: { capture: true },
                toMessage: (event) => {
                  if (refocusOpenReaderSearch(event, searchOpen) || event.key !== "Escape")
                    return Option.none();
                  if (menuOpen) return Option.some(ClosedReaderMenus());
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
        modelToDependencies: (model) => ({
          open: (modelToReader(model)?.openMenu ?? null) !== null,
        }),
        dependenciesToStream: ({ open }) =>
          open ? pressOutsideStream(".reader-menu", ClosedReaderMenus()) : Stream.empty,
      },
    ),
    readerSelectionDismissal: entry(
      { selecting: Schema.Boolean },
      {
        modelToDependencies: (model) => ({
          selecting: (modelToReader(model)?.selection ?? null) !== null,
        }),
        dependenciesToStream: ({ selecting }) =>
          selecting
            ? pressOutsideStream(".selection-actions", DismissedReaderSelection())
            : Stream.empty,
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
          open
            ? Stream.merge(
                whenPageIs("visible", RequestedPositionSync),
                Subscription.fromEvent<Event, ReaderMessage>({
                  target: globalThis.window,
                  type: "online",
                  toMessage: () => RequestedPositionSync(),
                }),
              )
            : Stream.empty,
      },
    ),
    readerTouch: entry(
      { open: Schema.Boolean },
      {
        modelToDependencies: (model) => ({ open: modelToReader(model) !== null }),
        dependenciesToStream: ({ open }) => (open ? readerTouchStream : Stream.empty),
      },
    ),
  }));
};

/** One per running application: its Mounts hold the live book. */
export const makeReaderSlice = () => {
  const epub = makeEpubMount(loadBookBytes);
  const pdf = makePdfMount({ loadSource: loadBookBytes });
  const backendFor = (kind: SourceKind): ReaderBackend => (kind === "epub" ? epub : pdf);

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
      smartArrows: SmartArrows,
    },
    ({ direction, kind, smartArrows }) => backendFor(kind).turnPage(direction, smartArrows),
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
  const GoToReaderPage = readerAction(
    "GoToReaderPage",
    { page: Schema.Number, kind: SourceKind },
    ({ page, kind }) => backendFor(kind).goToPage(page),
  );
  const LoadChapters = Command.define("LoadChapters", {
    args: { sourceId: Schema.String, kind: SourceKind },
    messages: [LoadedChapters],
    execute: ({ sourceId, kind }) =>
      backendFor(kind).chapters.pipe(
        Effect.catch(() => Effect.succeed([])),
        Effect.map((chapters) => LoadedChapters({ sourceId, chapters })),
      ),
  });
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
  const SetReaderLayout = readerAction(
    "SetReaderLayout",
    { layout: PdfPageLayout, margins: Margins, kind: SourceKind },
    ({ layout, margins, kind }) => backendFor(kind).setLayout(layout, margins),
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
      Effect.promise(() => getRenderSnapshot(sourceId)).pipe(
        // Safari can leave IndexedDB pending, which must not hold the book shut.
        Effect.timeoutOrElse({ duration: "100 millis", orElse: () => Effect.succeed(null) }),
        Effect.map((snapshot) => ShowedReaderSnapshot({ sourceId, snapshot })),
      ),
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
    const moveTo = (next: ReaderWorkspace): ReaderUpdate => {
      const arrived = !reader.loading && !reader.atEnd && next.atEnd;
      const moved: ReaderWorkspace = {
        ...next,
        // A renderer can report the same page again while the next one is being typed.
        pageDraft: next.page === reader.page ? next.pageDraft : null,
        readPrompt:
          next.readPrompt === "answered"
            ? "answered"
            : next.atEnd && (arrived || next.readPrompt === "asking")
              ? "asking"
              : "idle",
      };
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
        return [
          openReader(message),
          message.kind === "pdf" ? [LoadReaderSnapshot({ sourceId: message.sourceId })] : [],
        ];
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
        const { layout, margins } = message;
        if (layout === reader.layout && margins === reader.margins) return unchanged;
        const spreadPaneExpanded = reader.spreadPaneExpanded || layout === "auto";
        return set(
          { layout, margins, spreadPaneExpanded },
          SetReaderLayout({ layout, margins, kind }),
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
        const smartArrows = message.whole === true ? "off" : reader.smartArrows;
        const turn = TurnReaderPage({ direction: message.direction, kind, smartArrows });
        // Turning on from the page search found is moving on from its match.
        return reader.searchMarked
          ? set({ searchMarked: false }, ClearSearchHighlight({ kind }), turn)
          : [reader, [turn]];
      }
      case "ShowedReaderHighlights": {
        const { highlights } = message;
        return set({ highlights }, PaintReaderHighlights({ highlights, kind }));
      }
      case "SubmittedPageDraft": {
        const wanted = Math.round(Number(reader.pageDraft));
        if (!(wanted >= 1)) return set({ pageDraft: null });
        const page = clamp(wanted, 1, reader.totalPages);
        // The field keeps showing the page asked for until the book is there.
        return set(
          { pageDraft: page === reader.page ? null : String(page) },
          GoToReaderPage({ page, kind }),
        );
      }
      case "ChangedPageDraft":
        return set({ pageDraft: message.page });
      case "LoadedChapters":
        return set({ chapters: message.chapters });
      case "ShowedReaderProgress":
        return set({ progressShown: message.shown, barsHidden: false, openMenu: null });
      case "ToggledReaderBars":
        return set({ barsHidden: !reader.barsHidden, openMenu: null });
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
          openMenu: null,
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
        const used = new Set(liveBookmarks(reader).map((bookmark) => bookmark.color));
        const color = BOOKMARK_COLORS.find((candidate) => !used.has(candidate));
        return color === undefined || bookmarkAtCurrentPlace(reader) !== null
          ? set({ openMenu: reader.openMenu === "bookmark" ? null : "bookmark", barsHidden: false })
          : [reader, saveBookmark(reader.position, null, color)];
      }
      case "ChangedBookmarkColor":
      case "RemovedBookmark": {
        const current = bookmarkAtCurrentPlace(reader);
        const newColor = message._tag === "RemovedBookmark" ? null : message.color;
        return current === null
          ? unchanged
          : set({ openMenu: null }, ...saveBookmark(current.position, current.color, newColor));
      }
      case "ShowedReaderSnapshot":
        return set({ snapshot: message.snapshot });
      case "CommittedReaderSelection":
        return reader.selection === null
          ? unchanged
          : set({ selection: null }, DismissReaderSelection({ kind }));
      case "DismissedReaderSelection":
        return set({ selection: null }, DismissReaderSelection({ kind }));
      case "JumpedToHighlight":
        return set(
          { pane: "reader", openMenu: null },
          GoToReaderAnchor({ anchor: message.anchor, kind }),
        );
      case "ToggledReaderMenu": {
        const openMenu = message.menu === reader.openMenu ? null : message.menu;
        // The list hangs off the progress bar. An EPUB's page numbers follow its layout.
        return openMenu === "places"
          ? set(
              { openMenu, progressShown: true, barsHidden: false },
              LoadChapters({ sourceId: reader.sourceId, kind }),
            )
          : set({ openMenu, barsHidden: false });
      }
      case "ClosedReaderMenus":
        return set({ openMenu: null });
      case "StartedBookRename":
        return set({ renamingBook: true, bookTitleDraft: message.title, openMenu: null });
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
        return set(
          { title: message.title },
          PaintReaderHighlights({ highlights: reader.highlights, kind }),
        );
      case "PdfSpreadRendered": {
        const { pages, percentage, zoom } = message;
        // A place on the right-hand page is still on screen.
        const stayed = reader.position?.kind === "pdf" && pages.includes(reader.position.page);
        return moveTo({
          ...reader,
          loading: false,
          page: pages[0] ?? 1,
          facingPage: pages[1] ?? null,
          totalPages: message.total,
          percentage,
          zoomPercent: zoom,
          atStart: message.atStart,
          atEnd: message.atEnd,
          position: stayed
            ? reader.position
            : { kind: "pdf", page: pages[0] ?? 1, scrollRatio: 0, zoom, percentage },
        });
      }
      case "PdfSelectionChanged": {
        const { anchor, quote, point } = message;
        return set({
          selection:
            anchor === null || quote === null || point === null ? null : { anchor, quote, point },
        });
      }
      case "AnsweredReadPrompt":
        return set({ readPrompt: "answered" });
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
    const { sourceId, groupRef, position, layout, margins, snapshot } = reader;
    const mount =
      reader.kind === "epub"
        ? epub.Mount({
            sourceId,
            groupRef,
            initialCfi: position?.kind === "epub" ? position.cfi : null,
            layout,
            margins,
            fontSizePoints: reader.fontSizePoints,
            colors: context.colors,
          })
        : pdf.Mount({
            sourceId,
            groupRef,
            initialPage: position?.kind === "pdf" ? position.page : reader.page || 1,
            layout,
            margins,
            colors: { background: context.colors.background, text: context.colors.text },
          });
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
    return h.section(
      [h.AriaLabel("Reader"), h.Class("reader")],
      [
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
                h.Key(`${reader.kind}:${sourceId}:${reader.positionStatus}`),
                ...(reader.positionStatus === "loading" ? [] : [h.OnMount(mount)]),
                h.Class("reader-surface"),
              ],
              [reader.loading ? loadingSurface : null],
            ),
            reader.loading || reader.atStart
              ? null
              : pageTurn("reader.previous", "prev", "Previous page"),
            reader.loading || reader.atEnd ? null : pageTurn("reader.next", "next", "Next page"),
            reader.readPrompt === "asking" &&
            reader.userId !== null &&
            !context.readBooks.has(reader.sourceId)
              ? readPromptView(context, h)
              : null,
          ],
        ),
        handleView(reader, context, h),
        context.progressShown && !reader.barsHidden ? progressView(reader, context, h) : null,
        reader.selection === null ? null : selectionActions(reader.selection, context, h),
      ],
    );
  };

  return { update: updateReader, view: readerView, epub, pdf };
};
