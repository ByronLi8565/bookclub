// @vitest-environment jsdom

import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  LoadedGroup,
  Model,
  Navigated,
  RenameBook,
  RequestedBookRename,
  SelectedBook,
  SaveParsedBookTitle,
  SavedParsedBookTitle,
  init,
  shellView,
  update,
  type Message,
} from "../../client/foldkit/application.ts";
import { Club } from "../../client/foldkit/routes.ts";
import { NotesMessage } from "../../client/foldkit/notes.ts";
import {
  ClickedEpubHighlight,
  OpenedEpub,
  SelectedEpubText,
} from "../../client/foldkit/mounts/epub.ts";
import { FollowedNoteReference } from "../../client/foldkit/notes.ts";
import {
  ChangedNotes,
  ConnectedNoteAgent,
  FailedNoteAgentConnection,
  ReleasedNoteAgent,
} from "../../client/foldkit/resources/noteAgent.ts";
import {
  ChangedBookTitleDraft,
  CommittedReaderSelection,
  JumpedToHighlight,
  ReaderMessage,
  SelectedReaderSource,
  StartedBookRename,
} from "../../client/foldkit/reader.ts";
import { renderFoldkit } from "../parity/render.ts";
import type { GroupSummary } from "../../shared/types/groups.ts";
import { HIGHLIGHT_TAG } from "../../shared/types/notes.ts";

/**
 * `update` dispatches to the reader and notes slices by schema guard before its
 * own switch, so a tag claimed by two unions would be silently swallowed by
 * whichever guard runs first.
 */
const unionTags = <
  const Members extends ReadonlyArray<Schema.Top & { readonly Type: { readonly _tag: string } }>,
>(
  union: Schema.Union<Members>,
): readonly string[] => union.pipe(Schema.toTaggedUnion("_tag")).discriminants;

const readerTags = unionTags(ReaderMessage);
const notesTags = unionTags(NotesMessage);

const clubWith = (sources: Record<string, "pdf" | "epub">): GroupSummary => ({
  groupId: "group-1",
  slug: "club",
  publicId: "alpha",
  displayName: "Club",
  ownerId: "reader-1",
  sources: Object.keys(sources),
  bookTitles: {},
  sourceMeta: Object.fromEntries(
    Object.entries(sources).map(([sourceId, kind]) => [
      sourceId,
      {
        kind,
        contentType: kind === "pdf" ? "application/pdf" : "application/epub+zip",
        size: 1,
        addedBy: "reader-1",
      },
    ]),
  ),
  memberCount: 1,
});

describe("Foldkit application slice seams", () => {
  it("submits the current book-title draft when a key handler carries stale text", () => {
    const [initial] = init();
    const [opened] = update(
      initial,
      SelectedReaderSource({ groupRef: "club-alpha", sourceId: "source-1", kind: "pdf" }),
    );
    const group = { ...clubWith({ "source-1": "pdf" }), bookTitles: { "source-1": "Moby Dick" } };
    const [renaming] = update(
      { ...opened, currentGroup: group },
      StartedBookRename({ title: "Moby Dick" }),
    );
    const [drafted] = update(renaming, ChangedBookTitleDraft({ title: "The Whale" }));
    const [, commands] = update(
      drafted,
      RequestedBookRename({ sourceId: "source-1", title: "Moby Dick" }),
    );

    expect(commands.map(({ name, args }) => ({ name, args }))).toContainEqual({
      name: RenameBook.name,
      args: { groupRef: "club-alpha", sourceId: "source-1", title: "The Whale" },
    });
  });

  it("saves the title a book file carries once, for a club that has none stored", () => {
    const [initial] = init();
    const group = clubWith({ "source-1": "epub" });
    const openedBy = (role: "admin" | "member", club: GroupSummary) => {
      const [opened] = update(
        {
          ...initial,
          route: Club({ groupRef: "club-alpha" }),
          currentGroup: club,
          membership: { isMember: true, role },
        },
        SelectedReaderSource({ groupRef: "club-alpha", sourceId: "source-1", kind: "epub" }),
      );
      return update(opened, OpenedEpub({ sourceId: "source-1", title: "Moby Dick", place: null }));
    };
    const saves = (commands: readonly { name: string; args?: unknown }[]) =>
      commands.flatMap(({ name, args }) => (name === SaveParsedBookTitle.name ? [args] : []));

    const [opened, commands] = openedBy("admin", group);
    expect(saves(commands)).toEqual([
      { groupRef: "club-alpha", sourceId: "source-1", title: "Moby Dick" },
    ]);

    const [, reopened] = update(
      opened,
      OpenedEpub({ sourceId: "source-1", title: "Moby Dick", place: null }),
    );
    expect(saves(reopened), "a remount of the same open book").toEqual([]);

    const meta = group.sourceMeta["source-1"]!;
    const titled = { ...group, sourceMeta: { "source-1": { ...meta, title: "Moby Dick" } } };
    const [saved] = update(opened, SavedParsedBookTitle({ group: titled }));
    expect(saved.currentGroup).toEqual(titled);

    expect(saves(openedBy("admin", titled)[1])).toEqual([]);
    const renamed = { ...group, bookTitles: { "source-1": "The Whale" } };
    expect(saves(openedBy("admin", renamed)[1])).toEqual([]);
    expect(saves(openedBy("member", group)[1]), "members may not name books").toEqual([]);
  });

  it("shows the title a book file carries while the club has none stored", async () => {
    const [initial] = init();
    const [opened] = update(
      {
        ...initial,
        route: Club({ groupRef: "club-alpha" }),
        currentGroup: clubWith({ "source-1": "epub" }),
      },
      SelectedReaderSource({ groupRef: "club-alpha", sourceId: "source-1", kind: "epub" }),
    );
    // A reader waiting for its place renders its bar without mounting the book.
    const page = await renderFoldkit<Model, Message>({
      Model,
      model: {
        ...opened,
        reader: { ...opened.reader!, title: "Moby Dick", positionStatus: "loading" },
      },
      view: shellView,
    });
    expect(page.querySelector(".reader-title")?.textContent).toBe("Moby Dick");
  });

  it("opens a deep-linked book instead of the device's remembered selection", () => {
    const [initial] = init();
    const group = clubWith({ "source-1": "epub", "source-2": "pdf" });
    const [routed] = update(
      initial,
      Navigated({ route: Club({ groupRef: "club-alpha", book: "source-2" }) }),
    );
    const [opened, commands] = update(
      routed,
      LoadedGroup({
        groupRef: "club-alpha",
        group,
        membership: { isMember: true, role: "owner" },
        members: [],
      }),
    );

    expect(opened.reader?.sourceId).toBe("source-2");
    expect(opened.pendingLinkedBook).toBeNull();
    expect(commands.map((command) => command.name)).toContain("RememberSelectedSource");
    expect(commands.map((command) => command.name)).toContain("ReplaceUrl");
  });

  it("routes each slice's tags to exactly one owner", () => {
    expect(readerTags.filter((tag) => notesTags.includes(tag))).toEqual([]);
  });

  it("opens a reader workspace and keeps the whole model serializable", () => {
    const [initial] = init();
    expect(initial.reader).toBeNull();

    const [opened] = update(
      initial,
      SelectedReaderSource({ groupRef: "club-alpha", sourceId: "source-1", kind: "epub" }),
    );
    // Opening a book is not a navigation; only a URL moves the route.
    expect(opened.route).toEqual(initial.route);
    expect(opened.reader?.sourceId).toBe("source-1");
    expect(opened.reader?.loading).toBe(true);

    // Catches drift between ReaderWorkspace/NotesModel and the Model schema.
    expect(Schema.decodeUnknownSync(Model)(JSON.parse(JSON.stringify(opened)))).toEqual(opened);
  });

  it("folds a Mount message into the open reader rather than dropping it", () => {
    const [initial] = init();
    const [opened] = update(
      initial,
      SelectedReaderSource({ groupRef: "club-alpha", sourceId: "source-1", kind: "epub" }),
    );

    const [loaded] = update(
      opened,
      OpenedEpub({
        sourceId: "source-1",
        title: "Dorian Gray",
        place: {
          spineIndex: 0,
          cfi: "epubcfi(/6/2)",
          page: 1,
          count: { page: 1, total: 4, percentage: 0.25 },
          atStart: true,
          atEnd: false,
        },
      }),
    );
    expect(loaded.reader?.loading).toBe(false);
    expect(loaded.reader?.title).toBe("Dorian Gray");
  });

  it("ignores reader messages that arrive with no reader open", () => {
    const [initial] = init();
    const [next, commands] = update(
      initial,
      OpenedEpub({ sourceId: "source-1", title: "Dorian Gray", place: null }),
    );
    expect(next).toBe(initial);
    expect(commands).toEqual([]);
  });

  it("folds note-agent messages into the notes slice without touching the reader", () => {
    const [initial] = init();
    const [next] = update(
      initial,
      ChangedNotes({ ready: true, notes: [], pendingNoteIds: [], failedNoteIds: [] }),
    );
    expect(next.notes.ready).toBe(true);
    expect(next.reader).toBeNull();
    expect(Schema.decodeUnknownSync(Model)(JSON.parse(JSON.stringify(next)))).toEqual(next);
  });

  it("claims a note connection only once acquisition reports it, and drops it on release", () => {
    const [initial] = init();
    // A stream started before acquisition has no queue to read, so the key must
    // stay null no matter what the requirements already look like.
    expect(initial.notes.connectionKey).toBeNull();

    const [connected] = update(initial, ConnectedNoteAgent({ groupId: "club-alpha" }));
    expect(connected.notes.connectionKey).toBe("club-alpha");

    // A club switch must hand out a new key rather than reuse the old stream.
    const [switched] = update(connected, ConnectedNoteAgent({ groupId: "club-beta" }));
    expect(switched.notes.connectionKey).toBe("club-beta");

    const [released] = update(switched, ReleasedNoteAgent());
    expect(released.notes.connectionKey).toBeNull();

    const [failed] = update(
      connected,
      FailedNoteAgentConnection({ groupId: "club-alpha", reason: "socket refused" }),
    );
    expect(failed.notes.connectionKey).toBeNull();
  });

  const openedReader = () => {
    const [initial] = init();
    return update(
      initial,
      SelectedReaderSource({ groupRef: "club-alpha", sourceId: "source-1", kind: "epub" }),
    )[0];
  };

  const withSelection = () =>
    update(
      openedReader(),
      SelectedEpubText({
        sourceId: "source-1",
        cfi: "epubcfi(/6/2)",
        quote: {
          type: "TextQuoteSelector",
          exact: "a passage",
          prefix: "before ",
          suffix: " after",
        },
        point: { x: 12, y: 24 },
      }),
    )[0];

  it("turns a committed highlight into a posted note carrying the passage", () => {
    const [committed, commands] = update(
      withSelection(),
      CommittedReaderSelection({ intent: "highlight" }),
    );

    expect(committed.reader?.selection).toBeNull();
    // The note is queued through the notes slice's own operation Command.
    const enqueued = commands.find((command) => command.name === "EnqueueNoteOperation");
    expect(enqueued?.args).toMatchObject({
      op: { highlights: [{ quote: { exact: "a passage", prefix: "before " } }] },
    });
    expect(committed.notes.draftHighlights).toEqual([]);
  });

  it("carries a committed note selection into the composer as a quoted passage", () => {
    const [composing] = update(withSelection(), CommittedReaderSelection({ intent: "note" }));

    expect(composing.notes.draftHighlights).toHaveLength(1);
    expect(composing.notes.draftHighlights[0]?.quote.exact).toBe("a passage");
    expect(composing.notes.draftHighlights[0]?.quote.prefix).toBe("before ");
    // The reader paints what the notes slice now holds.
    expect(composing.reader?.highlights).toHaveLength(1);
  });

  it("focuses the note a clicked highlight belongs to", () => {
    const opened = openedReader();
    const highlight = {
      id: "highlight-1",
      sourceId: "source-1",
      anchor: { kind: "epub-cfi" as const, value: "epubcfi(/6/2)" },
      quote: { type: "TextQuoteSelector" as const, exact: "a passage", prefix: "", suffix: "" },
      createdAt: "2026-08-17T00:00:00.000Z",
    };
    const withNote = {
      ...opened,
      notes: {
        ...opened.notes,
        notes: [
          {
            id: "note-1",
            seq: 1,
            sourceId: "source-1",
            author: { id: "reader-1", name: "Reader" },
            parent: null,
            body: "a passage",
            highlights: [highlight],
            tags: [HIGHLIGHT_TAG],
            createdAt: "2026-08-17T00:00:00.000Z",
            editedAt: null,
            deletedAt: null,
            version: 1,
          },
        ],
      },
    };

    const [focused] = update(
      withNote,
      ClickedEpubHighlight({ sourceId: "source-1", highlightId: "highlight-1" }),
    );
    expect(focused.notes.focusedNoteId).toBe("note-1");
  });

  const noteOn = (
    seq: number,
    sourceId: string,
    highlight: {
      anchor: { kind: "epub-cfi"; value: string } | { kind: "pdf-text"; page: number; rects: [] };
    } | null,
  ) => ({
    id: `note-${seq}`,
    seq,
    sourceId,
    author: { id: "reader-1", name: "Reader" },
    parent: null,
    body: `note ${seq}`,
    highlights:
      highlight === null
        ? []
        : [
            {
              id: `hl-${seq}`,
              sourceId,
              anchor: highlight.anchor,
              quote: {
                type: "TextQuoteSelector" as const,
                exact: "a passage",
                prefix: "",
                suffix: "",
              },
              createdAt: "2026-08-17T00:00:00.000Z",
            },
          ],
    tags: [],
    createdAt: "2026-08-17T00:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    version: 1,
  });

  it("follows a numbered reference to where that note sits in the book", () => {
    const anchor = { kind: "epub-cfi" as const, value: "epubcfi(/6/12)" };
    const reading = openedReader();
    const withNotes = {
      ...reading,
      notes: {
        ...reading.notes,
        notes: [noteOn(1, "source-1", null), noteOn(3, "source-1", { anchor })],
      },
    };

    const [followed, commands] = update(withNotes, FollowedNoteReference({ seq: 3 }));
    // Following [[3]] is clicking note 3: the panel focuses it and the reader
    // goes to its passage, rather than only the former.
    expect(followed.notes.focusedNoteId).toBe("note-3");
    expect(followed.reader?.pane).toBe("reader");
    expect(commands.map((command) => command.name)).toContain("GoToReaderAnchor");
  });

  it("opens the other book to follow a reference into it", () => {
    const group = clubWith({ "source-1": "epub", "source-2": "epub" });
    const anchor = { kind: "epub-cfi" as const, value: "epubcfi(/6/12)" };
    const reading = openedReader();
    const withNotes = {
      ...reading,
      currentGroup: group,
      notes: { ...reading.notes, notes: [noteOn(3, "source-2", { anchor })] },
    };

    const [followed] = update(withNotes, FollowedNoteReference({ seq: 3 }));
    expect(followed.reader?.sourceId).toBe("source-2");
    expect(followed.pendingJump).toEqual({ sourceId: "source-2", anchor });
  });

  it("paints a book's saved highlights when switching to it", () => {
    const reading = openedReader();
    const anchor = { kind: "epub-cfi" as const, value: "epubcfi(/6/12)" };
    const withNotes = {
      ...reading,
      currentGroup: clubWith({ "source-1": "epub", "source-2": "epub" }),
      notes: {
        ...reading.notes,
        connectionKey: "group-1",
        notes: [noteOn(3, "source-2", { anchor })],
      },
    };
    const [switched] = update(withNotes, SelectedBook({ sourceId: "source-2" }));
    expect(switched.reader?.highlights).toEqual([{ id: "hl-3", anchor }]);

    // The same file can be a book in two clubs, and a club's notes outlive the
    // visit until the next club's arrive.
    const [elsewhere] = update(
      { ...withNotes, notes: { ...withNotes.notes, connectionKey: "group-2" } },
      SelectedBook({ sourceId: "source-2" }),
    );
    expect(elsewhere.reader?.highlights).toEqual([]);
  });

  it("only focuses a referenced note that has no passage to go to", () => {
    const reading = openedReader();
    const withNotes = {
      ...reading,
      notes: { ...reading.notes, notes: [noteOn(3, "source-1", null)] },
    };

    const [followed, commands] = update(withNotes, FollowedNoteReference({ seq: 3 }));
    expect(followed.notes.focusedNoteId).toBe("note-3");
    expect(commands.map((command) => command.name)).not.toContain("GoToReaderAnchor");
  });

  it("opens the other book before jumping to a note that lives in it", () => {
    // The note list shows every book's notes, so the note clicked is often not
    // about the book on screen. Jumping used to send the open book an anchor it
    // could not resolve, and nothing happened at all.
    const group = clubWith({ "source-1": "epub", "source-2": "epub" });
    const anchor = { kind: "epub-cfi" as const, value: "epubcfi(/6/8)" };
    const reading = { ...openedReader(), currentGroup: group };

    const [switching, switchCommands] = update(
      reading,
      JumpedToHighlight({ sourceId: "source-2", anchor }),
    );
    // The other book is opened and the anchor is held, not thrown at the reader
    // that cannot resolve it.
    expect(switching.reader?.sourceId).toBe("source-2");
    expect(switching.pendingJump).toEqual({ sourceId: "source-2", anchor });
    expect(switchCommands.map((command) => command.name)).not.toContain("GoToReaderAnchor");

    // A book still loading cannot resolve an anchor either, so the jump waits.
    expect(switching.reader?.loading).toBe(true);

    const [arrived, arrivedCommands] = update(
      switching,
      OpenedEpub({ sourceId: "source-2", title: "The Other Book", place: null }),
    );
    expect(arrived.pendingJump).toBeNull();
    expect(arrived.reader?.pane).toBe("reader");
    expect(arrivedCommands.map((command) => command.name)).toContain("GoToReaderAnchor");
  });

  it("ignores an anchor meant for a book that is not open", () => {
    const [ignored, commands] = update(
      openedReader(),
      JumpedToHighlight({
        sourceId: "source-9",
        anchor: { kind: "epub-cfi", value: "epubcfi(/6/8)" },
      }),
    );
    // No club loaded, so there is no book to switch to; the open reader must not
    // be sent someone else's anchor.
    expect(ignored.reader?.sourceId).toBe("source-1");
    expect(commands.map((command) => command.name)).not.toContain("GoToReaderAnchor");
  });

  it("sends the reader back to the passage a note points at", () => {
    const [jumped, commands] = update(
      openedReader(),
      JumpedToHighlight({
        sourceId: "source-1",
        anchor: { kind: "epub-cfi", value: "epubcfi(/6/8)" },
      }),
    );
    expect(jumped.reader?.pane).toBe("reader");
    expect(commands.map((command) => command.name)).toEqual(["GoToReaderAnchor"]);
  });
});
