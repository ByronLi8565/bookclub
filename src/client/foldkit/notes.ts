import { Effect, Option, Schema } from "effect";
import { Command } from "foldkit";
import * as FoldkitFile from "foldkit/file";
import { createKeyedLazy, type Html, type HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { afterPaint } from "foldkit/render";
import { UPLOAD_FILE_FIELD } from "../../shared/http/uploads.ts";
import { noteImageIds } from "../../shared/notes/images.ts";
import { isReservedTag, normalizeTag, processNoteHashtags } from "../../shared/notes/tags.ts";
import {
  HIGHLIGHT_TAG,
  Highlight,
  Note,
  NoteOp,
  type HighlightAnchor,
  type NoteAuthor,
} from "../../shared/types/notes.ts";
import { effectiveHighlight } from "../logic/notes/conversation.ts";
import {
  blockquote,
  highlightMark,
  noteSnippet,
  noteText,
  noteTitle,
} from "../logic/notes/format.ts";
import { requestApi } from "../logic/net/bookclubClient.ts";
import {
  NoteFilterMode,
  NoteFilterTerm,
  bookTerm,
  filterConversation,
  filterTermKey,
  filterTermLabel,
  noteFilterSuggestions,
  tagTerm,
} from "../logic/notes/noteQuery.ts";
import { addNoteOp, addReplyOp, editNoteOp, removeNoteOp } from "../logic/notes/noteOps.ts";
import { buttonView } from "./button.ts";
import { confirmRowView } from "./confirmRow.ts";
import { editIconView } from "./icons.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import type { UserCommand } from "./userCommands.ts";
import { noteBodyView } from "./noteBody.ts";
import { sessionImageView } from "./sessionImage.ts";
import {
  ChangedNoteDraft,
  ExtractedNoteDraftTags,
  NoteDraftEditor,
  StartedNoteImageUpload,
  noteEditor,
} from "./mounts/lexical.ts";
import {
  ChangedNoteAgentPresence,
  ChangedNotes,
  ConnectedNoteAgent,
  CompletedNoteOperation,
  RejectedNoteOperations,
  ReleasedNoteAgent,
  enqueueNoteOperation,
} from "./resources/noteAgent.ts";

const OnlinePeer = ChangedNoteAgentPresence.fields.peers;

const NotesScope = Schema.Literals(["current-book", "all-books"]);

const ComposerTarget = Schema.Union([
  Schema.Struct({ kind: Schema.tag("new") }),
  Schema.Struct({ kind: Schema.Literals(["edit", "reply"]), noteId: Schema.String }),
]);

const UploadedImage = Schema.Struct({ groupRef: Schema.String, imageId: Schema.String });

export const NotesModel = Schema.Struct({
  /** Whose panel this is: one reader's, in one club. Null until a club opens. */
  owner: Schema.NullOr(Schema.String),
  ready: Schema.Boolean,
  /** The group whose event queue there is to read: set by `ConnectedNoteAgent`,
   *  null again once that connection is released. */
  connectionKey: Schema.NullOr(Schema.String),
  notes: Schema.Array(Note),
  pendingNoteIds: Schema.Array(Schema.String),
  failedNoteIds: Schema.Array(Schema.String),
  peers: OnlinePeer,
  draft: Schema.String,
  draftTags: Schema.Array(Schema.String),
  draftHighlights: Schema.Array(Highlight),
  focusedNoteId: Schema.NullOr(Schema.String),
  /** Images uploaded for this draft, whether or not it still shows them. They
   *  are the only ones it may delete: an image the edited note arrived with
   *  belongs to that note, and never appears here. */
  uploadedImages: Schema.Array(UploadedImage),
  /** Images in the editor whose upload has not settled. */
  unresolvedImages: Schema.Number,
  /** Uploads still in flight, by the token that ties each back to its image.
   *  Several pasted images upload at once, so one flag would clear on the first. */
  uploadingImageTokens: Schema.Array(Schema.String),
  /** The editor element is keyed on this. Bumped whenever the editor must show
   *  something it did not itself report, never for what the reader typed. */
  composerGeneration: Schema.Number,
  /** What the open composer writes, which is also where it renders. */
  composer: Schema.NullOr(ComposerTarget),
  /** The note whose delete confirmation is showing; only ever one. */
  confirmingDeleteNoteId: Schema.NullOr(Schema.String),
  scope: NotesScope,
  filterTerms: Schema.Array(NoteFilterTerm),
  filterMode: NoteFilterMode,
  filterInput: Schema.String,
  filterOpen: Schema.Boolean,
});
export type NotesModel = typeof NotesModel.Type;

export const StartedNoteEdit = m("StartedNoteEdit", { noteId: Schema.String });
export const CancelledNoteComposer = m("CancelledNoteComposer");
export const AttachedNoteHighlight = m("AttachedNoteHighlight", { highlight: Highlight });
/** A note the reader pointed at, by the highlight the reader was showing. */
export const FocusedNoteHighlight = m("FocusedNoteHighlight", {
  highlightId: Schema.NullOr(Schema.String),
});
/** An operation the composer did not write, such as a highlight. */
export const SubmittedNoteOperation = m("SubmittedNoteOperation", { op: NoteOp });
export const SubmittedNoteDraft = m("SubmittedNoteDraft", { op: NoteOp });
export const UploadedNoteImage = m("UploadedNoteImage", {
  groupRef: Schema.String,
  token: Schema.String,
  imageId: Schema.String,
});
export const FailedNoteImageUpload = m("FailedNoteImageUpload", { token: Schema.String });
export const CompletedImageAction = m("CompletedImageAction");
export const CompletedNoteScroll = m("CompletedNoteScroll");
export const StartedNoteReply = m("StartedNoteReply", { noteId: Schema.String });
export const RemovedNoteDraftTag = m("RemovedNoteDraftTag", { tag: Schema.String });
export const AskedNoteDelete = m("AskedNoteDelete", { noteId: Schema.String });
export const DismissedNoteDelete = m("DismissedNoteDelete");
export const ConfirmedNoteDelete = m("ConfirmedNoteDelete", { noteId: Schema.String });
/** A `[[n]]` reference in a posted note, followed to the note it names. */
export const FollowedNoteReference = m("FollowedNoteReference", { seq: Schema.Number });
export const ChangedNotesScope = m("ChangedNotesScope", { scope: NotesScope });
export const ChangedNoteFilterInput = m("ChangedNoteFilterInput", { value: Schema.String });
export const AddedNoteFilterTerm = m("AddedNoteFilterTerm", { term: NoteFilterTerm });
export const ToggledNoteFilterTerm = m("ToggledNoteFilterTerm", { key: Schema.String });
export const RemovedNoteFilterTerm = m("RemovedNoteFilterTerm", { key: Schema.String });
export const ToggledNoteFilterMode = m("ToggledNoteFilterMode");
export const ClearedNoteFilters = m("ClearedNoteFilters");
export const ToggledNoteFilter = m("ToggledNoteFilter");

export const NotesMessage = Schema.Union([
  StartedNoteEdit,
  CancelledNoteComposer,
  AttachedNoteHighlight,
  FocusedNoteHighlight,
  SubmittedNoteOperation,
  SubmittedNoteDraft,
  UploadedNoteImage,
  FailedNoteImageUpload,
  CompletedImageAction,
  CompletedNoteScroll,
  StartedNoteReply,
  RemovedNoteDraftTag,
  AskedNoteDelete,
  DismissedNoteDelete,
  ConfirmedNoteDelete,
  FollowedNoteReference,
  ChangedNotesScope,
  ChangedNoteFilterInput,
  AddedNoteFilterTerm,
  ToggledNoteFilterTerm,
  RemovedNoteFilterTerm,
  ToggledNoteFilterMode,
  ClearedNoteFilters,
  ToggledNoteFilter,
  ConnectedNoteAgent,
  ReleasedNoteAgent,
  ChangedNoteAgentPresence,
  ChangedNotes,
  RejectedNoteOperations,
  CompletedNoteOperation,
  ChangedNoteDraft,
  ExtractedNoteDraftTags,
  StartedNoteImageUpload,
]);
export type NotesMessage = typeof NotesMessage.Type;

export const notesUserCommands = (model: NotesModel): readonly UserCommand<NotesMessage>[] => [
  {
    id: "notes.scope",
    title:
      model.scope === "current-book" ? "Show notes from all books" : "Show notes from this book",
    category: "Notes",
    message: ChangedNotesScope({
      scope: model.scope === "current-book" ? "all-books" : "current-book",
    }),
  },
  ...(model.filterTerms.length === 0
    ? []
    : [
        {
          id: "notes.clear-filters",
          title: "Clear note filters",
          category: "Notes",
          message: ClearedNoteFilters(),
        },
        {
          id: "notes.filter-mode",
          title: model.filterMode === "all" ? "Match any note filter" : "Match all note filters",
          category: "Notes",
          message: ToggledNoteFilterMode(),
        },
      ]),
  ...(model.composer === null
    ? []
    : [
        {
          id: "notes.cancel",
          title: "Cancel note editing",
          category: "Notes",
          message: CancelledNoteComposer(),
        },
      ]),
];

export const isNotesMessage = tagGuard(NotesMessage);

export const EnqueueNoteOperation = Command.define("EnqueueNoteOperation", {
  args: { op: NoteOp },
  messages: [CompletedNoteOperation],
  execute: ({ op }) => enqueueNoteOperation(op),
});

/** The file goes as a multipart part rather than as bytes, so the browser
 *  streams it from disk. */
export const UploadNoteImage = Command.define("UploadNoteImage", {
  args: { groupRef: Schema.String, token: Schema.String, file: FoldkitFile.File },
  messages: [UploadedNoteImage, FailedNoteImageUpload],
  execute: ({ groupRef, token, file }) => {
    const payload = new FormData();
    payload.append(UPLOAD_FILE_FIELD, file);
    return requestApi(
      (client) => client.groups.uploadImage({ params: { groupRef }, payload }),
      ({ id }) => UploadedNoteImage({ groupRef, token, imageId: id }),
      () => FailedNoteImageUpload({ token }),
    ).pipe(
      Effect.tap((outcome) =>
        outcome._tag === "FailedNoteImageUpload" ? noteEditor.failUpload(token) : Effect.void,
      ),
    );
  },
});

export const ResolveNoteImage = Command.define("ResolveNoteImage", {
  args: { token: Schema.String, imageId: Schema.String },
  messages: [CompletedImageAction],
  execute: ({ token, imageId }) =>
    noteEditor.finishUpload(token, imageId).pipe(Effect.as(CompletedImageAction())),
});

/** An image uploaded for a draft is deleted rather than left behind for a note
 *  that never arrives. */
export const DiscardNoteImage = Command.define("DiscardNoteImage", {
  args: { groupRef: Schema.String, imageId: Schema.String },
  messages: [CompletedImageAction],
  execute: ({ groupRef, imageId }) =>
    requestApi(
      (client) => client.groups.deleteImage({ params: { groupRef, imageId } }),
      () => CompletedImageAction(),
      () => CompletedImageAction(),
    ),
});

/**
 * Moves only the list. `scrollIntoView` would also scroll the clipped
 * containers around it, which drags a hidden notes pane over the book.
 */
export const ScrollToNote = Command.define("ScrollToNote", {
  args: { seq: Schema.Number },
  messages: [CompletedNoteScroll],
  execute: ({ seq }) =>
    afterPaint.pipe(
      Effect.andThen(
        Effect.sync(() => {
          const note = document.getElementById(`note-${seq}`);
          const panel = note?.closest(".note-panel");
          if (!note || !panel) return;
          const noteBox = note.getBoundingClientRect();
          const panelBox = panel.getBoundingClientRect();
          const above = Math.max(0, (panelBox.height - noteBox.height) / 2);
          panel.scrollBy({ top: noteBox.top - panelBox.top - above, behavior: "smooth" });
        }),
      ),
      Effect.as(CompletedNoteScroll()),
    ),
});

const NEW_NOTE = { kind: "new" } as const;

const emptyComposer = {
  draft: "",
  draftTags: [],
  draftHighlights: [],
  uploadedImages: [],
  uploadingImageTokens: [],
  unresolvedImages: 0,
  composer: null,
} satisfies Partial<NotesModel>;

export const initialNotesModel = (): NotesModel => ({
  owner: null,
  ready: false,
  connectionKey: null,
  notes: [],
  pendingNoteIds: [],
  failedNoteIds: [],
  peers: [],
  ...emptyComposer,
  focusedNoteId: null,
  composerGeneration: 0,
  confirmingDeleteNoteId: null,
  scope: "current-book",
  filterTerms: [],
  filterMode: "all",
  filterInput: "",
  filterOpen: false,
});

const withoutUpload = (model: NotesModel, token: string): readonly string[] =>
  model.uploadingImageTokens.filter((pending) => pending !== token);

const opBody = (op: NoteOp): string => ("body" in op ? op.body : "");

/** Clears away the draft's uploads, except those `keptBody` carries or a posted
 *  note shows: an image can be copied out of the draft into another tab's note. */
const discardDraftUploads = (model: NotesModel, keptBody: string): readonly NotesCommand[] => {
  const isKept = (imageId: string): boolean =>
    noteImageIds(keptBody).has(imageId) ||
    model.notes.some((note) => noteImageIds(note.body).has(imageId));
  return model.uploadedImages.filter(({ imageId }) => !isKept(imageId)).map(DiscardNoteImage);
};

const clearComposer = (model: NotesModel): NotesModel => ({
  ...model,
  ...emptyComposer,
  composerGeneration: model.composerGeneration + 1,
});

/** Starts the panel over for a new owner. The same reader coming back to the same
 *  club finds their draft and filters where they left them. */
export const openNotesFor = (model: NotesModel, owner: string): NotesUpdate => {
  if (model.owner === owner) return [model, []];
  if (model.owner === null) return [{ ...model, owner }, []];
  const { connectionKey, composerGeneration } = clearComposer(model);
  return [
    { ...initialNotesModel(), owner, connectionKey, composerGeneration },
    discardDraftUploads(model, ""),
  ];
};

/** Puts the open draft away, uploads and all, and opens the composer on `opened`. */
const reopenComposer = (model: NotesModel, opened: Partial<NotesModel>): NotesUpdate => [
  { ...clearComposer(model), ...opened },
  discardDraftUploads(model, ""),
];

/** The composer sits on the note it edits or answers. When someone deletes that
 *  note, what the reader wrote goes on as a new note instead of vanishing. */
const releaseLostTarget = (model: NotesModel, notes: readonly Note[]): NotesModel => {
  const { composer } = model;
  if (composer === null || composer.kind === "new") return model;
  const isTarget = (note: Note) => note.id === composer.noteId && note.deletedAt === null;
  const target = model.notes.find(isTarget);
  if (target === undefined || notes.some(isTarget)) return model;
  return model.draft === (composer.kind === "edit" ? target.body : "")
    ? clearComposer(model)
    : { ...model, composer: NEW_NOTE, composerGeneration: model.composerGeneration + 1 };
};

const withTags = (existing: readonly string[], added: readonly string[]): string[] => [
  ...new Set([...existing, ...added]),
];

const editOperation = (note: Note, body: string, tags: readonly string[]): NoteOp => {
  const originalTags = note.tags ?? [];
  const original = new Set(originalTags);
  const edited = new Set(tags);
  return editNoteOp(
    note.id,
    body,
    tags.filter((tag) => !original.has(tag)),
    originalTags.filter((tag) => !edited.has(tag)),
  );
};

/**
 * A highlight carries a fresh id every time the reader publishes a selection, so
 * identity has to come from where it points rather than from the id.
 */
const anchorKey = (anchor: HighlightAnchor): string =>
  anchor.kind === "epub-cfi"
    ? `epub:${anchor.value}`
    : `pdf:${anchor.page}:${JSON.stringify(anchor.rects)}`;

const quoteOf = (highlight: Highlight): string => blockquote(highlight.quote.exact);

const attachHighlight = (model: NotesModel, highlight: Highlight): NotesModel => {
  const reseeded = { ...model, composerGeneration: model.composerGeneration + 1 };
  // Neither an edit nor a reply can carry a highlight, so there the passage
  // joins the text as a quote.
  if (model.composer !== null && model.composer.kind !== "new") {
    const text = model.draft.trimEnd();
    return { ...reseeded, draft: `${text === "" ? "" : `${text}\n\n`}${quoteOf(highlight)}\n\n` };
  }
  const composing = { ...model, composer: NEW_NOTE };
  const key = anchorKey(highlight.anchor);
  if (model.draftHighlights.some(({ anchor }) => anchorKey(anchor) === key)) return composing;
  // The composer holds one passage, so a second selection takes the place of
  // the first and leaves what the reader wrote under it.
  const replaced = model.draftHighlights
    .map(quoteOf)
    .find((quote) => model.draft.startsWith(quote));
  const written = model.draft.slice(replaced?.length ?? 0).trimStart();
  return {
    ...reseeded,
    composer: NEW_NOTE,
    draft: `${quoteOf(highlight)}\n\n${written}`,
    draftHighlights: [highlight],
  };
};

export type NotesCommand =
  | ReturnType<typeof EnqueueNoteOperation>
  | ReturnType<typeof UploadNoteImage>
  | ReturnType<typeof ResolveNoteImage>
  | ReturnType<typeof DiscardNoteImage>
  | ReturnType<typeof ScrollToNote>;

type NotesUpdate = readonly [NotesModel, readonly NotesCommand[]];

export const updateNotes = (model: NotesModel, message: NotesMessage): NotesUpdate => {
  switch (message._tag) {
    case "ToggledNoteFilter":
      return [{ ...model, filterOpen: !isNoteFilterOpen(model) }, []];
    case "CancelledNoteComposer":
      return reopenComposer(model, {});
    case "StartedNoteReply":
      return reopenComposer(model, { composer: { kind: "reply", noteId: message.noteId } });
    case "RemovedNoteDraftTag":
      return [{ ...model, draftTags: model.draftTags.filter((tag) => tag !== message.tag) }, []];
    case "AskedNoteDelete":
      return [{ ...model, confirmingDeleteNoteId: message.noteId }, []];
    case "DismissedNoteDelete":
      return [{ ...model, confirmingDeleteNoteId: null }, []];
    case "ConfirmedNoteDelete":
      return [
        { ...model, confirmingDeleteNoteId: null },
        [EnqueueNoteOperation({ op: removeNoteOp(message.noteId) })],
      ];
    case "FollowedNoteReference": {
      const target = model.notes.find((note) => note.seq === message.seq);
      return target === undefined
        ? [model, []]
        : [{ ...model, focusedNoteId: target.id }, [ScrollToNote({ seq: target.seq })]];
    }
    case "ChangedNotesScope":
      return [{ ...model, scope: message.scope }, []];
    case "ChangedNoteFilterInput":
      return [{ ...model, filterInput: message.value }, []];
    case "AddedNoteFilterTerm": {
      const key = filterTermKey(message.term);
      if (model.filterTerms.some((term) => filterTermKey(term) === key)) return [model, []];
      // Filtering by book is only answerable once the panel is looking at them all.
      const scope =
        message.term.kind === "property" && message.term.property === "book"
          ? "all-books"
          : model.scope;
      return [
        {
          ...model,
          scope,
          filterOpen: true,
          filterInput: "",
          filterTerms: [...model.filterTerms, message.term],
        },
        [],
      ];
    }
    case "ToggledNoteFilterTerm":
      return [
        {
          ...model,
          filterTerms: model.filterTerms.map((term) =>
            filterTermKey(term) === message.key ? { ...term, negated: !term.negated } : term,
          ),
        },
        [],
      ];
    case "RemovedNoteFilterTerm":
      return [
        {
          ...model,
          filterTerms: model.filterTerms.filter((term) => filterTermKey(term) !== message.key),
        },
        [],
      ];
    case "ToggledNoteFilterMode":
      return [{ ...model, filterMode: model.filterMode === "all" ? "any" : "all" }, []];
    case "ClearedNoteFilters":
      return [{ ...model, filterTerms: [] }, []];
    case "StartedNoteEdit": {
      const note = model.notes.find(({ id }) => id === message.noteId);
      if (note === undefined) return [model, []];
      return reopenComposer(model, {
        draft: note.body,
        draftTags: note.tags ?? [],
        composer: { kind: "edit", noteId: note.id },
      });
    }
    case "ChangedNoteDraft":
      return [{ ...model, draft: message.body, unresolvedImages: message.unresolvedImages }, []];
    case "ExtractedNoteDraftTags":
      return [{ ...model, draftTags: withTags(model.draftTags, message.tags) }, []];
    case "StartedNoteImageUpload": {
      const { groupRef, token, file } = message;
      return [
        { ...model, uploadingImageTokens: [...withoutUpload(model, token), token] },
        [UploadNoteImage({ groupRef, token, file })],
      ];
    }
    case "UploadedNoteImage": {
      const { token, imageId, groupRef } = message;
      // The draft this was pasted into is gone, so nothing will ever show it.
      if (!model.uploadingImageTokens.includes(token)) {
        return [model, [DiscardNoteImage({ groupRef, imageId })]];
      }
      return [
        {
          ...model,
          uploadingImageTokens: withoutUpload(model, token),
          uploadedImages: [...model.uploadedImages, { groupRef, imageId }],
        },
        [ResolveNoteImage({ token, imageId })],
      ];
    }
    case "FailedNoteImageUpload":
      return [{ ...model, uploadingImageTokens: withoutUpload(model, message.token) }, []];
    case "AttachedNoteHighlight":
      return [attachHighlight(model, message.highlight), []];
    case "FocusedNoteHighlight": {
      // The reader points at a highlight; the note that carries it is the one
      // the list should be showing.
      const focused =
        message.highlightId === null
          ? undefined
          : model.notes.find((note) =>
              note.highlights.some((highlight) => highlight.id === message.highlightId),
            );
      return [
        { ...model, focusedNoteId: focused?.id ?? null },
        focused ? [ScrollToNote({ seq: focused.seq })] : [],
      ];
    }
    case "SubmittedNoteOperation":
      return [model, [EnqueueNoteOperation({ op: message.op })]];
    case "SubmittedNoteDraft":
      // The club's notes are still opening, with nowhere to keep this one yet.
      if (model.connectionKey === null) return [model, []];
      return [
        clearComposer(model),
        [
          EnqueueNoteOperation({ op: message.op }),
          // Images the reader took back out before posting are not kept.
          ...discardDraftUploads(model, opBody(message.op)),
        ],
      ];
    case "ChangedNoteAgentPresence":
      return [{ ...model, peers: message.peers }, []];
    case "ChangedNotes":
      return [
        {
          ...releaseLostTarget(model, message.notes),
          ready: true,
          notes: message.notes,
          pendingNoteIds: message.pendingNoteIds,
          failedNoteIds: message.failedNoteIds,
        },
        [],
      ];
    case "ReleasedNoteAgent":
      return [{ ...model, connectionKey: null, peers: [] }, []];
    case "ConnectedNoteAgent":
      return [{ ...model, connectionKey: message.groupId }, []];
    case "CompletedImageAction":
    case "CompletedNoteScroll":
    case "CompletedNoteOperation":
    case "RejectedNoteOperations":
      return [model, []];
  }
};

/** Every highlight the reader should be painting for a source: the committed
 *  ones carried by live notes, plus the ones on the note being composed. */
export const notesHighlights = (
  model: NotesModel,
  sourceId: string,
): readonly { id: string; anchor: Highlight["anchor"] }[] =>
  [
    ...model.notes.filter((note) => note.deletedAt === null).flatMap((note) => note.highlights),
    ...model.draftHighlights,
  ]
    .filter((highlight) => highlight.sourceId === sourceId)
    .map((highlight) => ({ id: highlight.id, anchor: highlight.anchor }));

/** The filters stay in sight for as long as they hold any note back. */
export const isNoteFilterOpen = ({ filterOpen, filterTerms, scope }: NotesModel): boolean =>
  filterOpen || filterTerms.length > 0 || scope === "all-books";

export const notesInScope = ({ notes, scope }: NotesModel, sourceId: string): readonly Note[] =>
  notes.filter(
    (note) => note.deletedAt === null && (scope === "all-books" || note.sourceId === sourceId),
  );

/** `initials` show in place of a missing picture. */
export interface AuthorAvatar {
  readonly url: string | null;
  readonly initials: string;
  readonly name: string;
}

export interface NotesViewContext<Message> {
  readonly sourceId: string;
  readonly groupRef: string;
  /** What "show me this passage" means to the workspace around the panel. */
  readonly jumpToHighlight: (highlight: Highlight) => Message;
  readonly viewer: { readonly userId: string; readonly isOwner: boolean };
  readonly canWrite: boolean;
  /** Absent when the reader has turned avatars off. */
  readonly avatarFor?: (author: NoteAuthor) => AuthorAvatar;
  /** Book titles for the ids notes carry. */
  readonly bookTitles: ReadonlyMap<string, string>;
  readonly showTags: boolean;
  readonly extractTags: boolean;
}

export const selectionHighlight = (
  sourceId: string,
  selection: Pick<Highlight, "anchor" | "quote">,
): Highlight => ({
  id: crypto.randomUUID(),
  sourceId,
  anchor: selection.anchor,
  quote: selection.quote,
  createdAt: new Date().toISOString(),
});

/** A highlight committed on its own is a note whose body is the marked quote,
 *  tagged so the reader can tell it from a written note. */
export const highlightNoteOp = (sourceId: string, highlight: Highlight): NoteOp =>
  addNoteOp(sourceId, highlightMark(highlight.quote.exact), [highlight], [HIGHLIGHT_TAG]);

/** Past this depth a reply keeps its place in the thread but stops being
 *  indented further, or the column runs out of room. */
const MAX_INDENT = 4;

const NO_REFERENCES: ReadonlyMap<number, string> = new Map();

/** Remembers one answer per object, for as long as the object itself is kept. */
const memoized = <Key extends object, Value>(compute: (key: Key) => Value) => {
  const known = new WeakMap<Key, Value>();
  return (key: Key): Value => {
    const held = known.get(key);
    if (held !== undefined) return held;
    const value = compute(key);
    known.set(key, value);
    return value;
  };
};

const snippetOf = memoized((note: Note) => noteSnippet(note));

// One snippet map per notes array: unchanged notes keep it, and with it the
// rows that cite other notes keep their memo.
const referenceSnippets = memoized(
  (notes: readonly Note[]): ReadonlyMap<number, string> =>
    new Map(notes.map((note) => [note.seq, snippetOf(note)])),
);

const noteTagsHtml = <Message>(
  tags: readonly string[],
  editable: boolean,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const shown = tags.filter((tag) => !isReservedTag(tag)).toSorted();
  if (shown.length === 0) return null;
  return h.div(
    [h.Class(editable ? "note-tags note-tags--editable" : "note-tags")],
    shown.map((tag) =>
      h.span(
        [h.Key(tag), h.Class("note-tag")],
        editable
          ? [
              h.button([h.Type("button"), h.Title(`Filter by ${tag}`)], [tag]),
              buttonView(
                h,
                {
                  className: "note-tag-remove",
                  ariaLabel: `Remove #${tag}`,
                  onClick: RemovedNoteDraftTag({ tag }),
                },
                ["×"],
              ),
            ]
          : [
              buttonView(
                h,
                { title: `Filter by ${tag}`, onClick: AddedNoteFilterTerm({ term: tagTerm(tag) }) },
                [tag],
              ),
            ],
      ),
    ),
  );
};

/** Chat-style row: the author's picture floats to the left of the card and
 *  everything else shares one column, so an inline editor stays aligned to
 *  the avatar's gutter. */
const withAvatarHtml = <Message>(
  noteId: string,
  avatar: AuthorAvatar | null,
  content: Html,
  h: HtmlBuilder<Message | NotesMessage>,
): Html =>
  avatar === null
    ? content
    : h.div(
        [h.Key(noteId), h.Class("note-row")],
        [
          h.span(
            [h.Class("note-avatar"), h.Title(avatar.name)],
            [
              avatar.url === null
                ? h.span([h.AriaHidden(true)], [avatar.initials])
                : sessionImageView({ src: avatar.url, alt: "" }, h),
            ],
          ),
          h.div([h.Class("note-row-body")], [content]),
        ],
      );

const deleteControlHtml = <Message>(
  noteId: string,
  confirming: boolean,
  canWrite: boolean,
  h: HtmlBuilder<Message | NotesMessage>,
): Html =>
  h.div(
    [h.Class("delete-wrap")],
    [
      buttonView(
        h,
        {
          className: "delete",
          ariaLabel: "delete",
          title: "Delete",
          disabled: !canWrite,
          onClick: AskedNoteDelete({ noteId }),
          attributes: [h.AriaExpanded(confirming)],
        },
        ["✕"],
      ),
      confirming
        ? confirmRowView<Message | NotesMessage>(h, {
            className: "delete-confirm",
            ariaLabel: "Confirm delete",
            prompt: ["Really delete?"],
            cancel: {
              ariaLabel: "cancel delete",
              title: "Keep note",
              message: DismissedNoteDelete(),
            },
            confirm: {
              ariaLabel: "confirm delete",
              title: "Delete note",
              message: ConfirmedNoteDelete({ noteId }),
              disabled: !canWrite,
            },
          })
        : null,
    ],
  );

/** Whatever a row shows beside its card: the book it belongs to, in the
 *  all-books scope. */
const bookPropertyHtml = <Message>(
  note: Note,
  bookTitle: string,
  h: HtmlBuilder<Message | NotesMessage>,
): Html =>
  h.div(
    [h.Class("note-metadata")],
    [
      buttonView(
        h,
        {
          className: "note-book-property",
          title: "Filter by book",
          onClick: AddedNoteFilterTerm({ term: bookTerm(note.sourceId) }),
        },
        [bookTitle],
      ),
    ],
  );

const SYNC_MARKS = {
  pending: { title: "Not yet synced — will send when you reconnect", label: "• syncing" },
  failed: { title: "This couldn't sync, so others can't see it", label: "⚠ unsynced" },
} as const;

type NoteSyncMark = keyof typeof SYNC_MARKS | null;

// A long history re-renders on every keystroke in the filter and on every note
// that arrives. Rows that changed nothing come back as the same VNode, which
// skips both building and diffing them.
const noteRowLazy = createKeyedLazy();

/** Its markup follows from these arguments alone, which is what lets the row be
 *  memoized on them. An open reply box is built afresh each time, so only the
 *  row carrying it misses the memo. */
const noteRowHtml = <Message>(
  note: Note,
  highlight: Highlight | null,
  jumpToHighlight: (highlight: Highlight) => Message,
  sync: NoteSyncMark,
  canEdit: boolean,
  canDelete: boolean,
  confirmingDelete: boolean,
  canWrite: boolean,
  showTags: boolean,
  refs: ReadonlyMap<number, string>,
  imageUrlBase: string,
  inContext: boolean,
  focused: boolean,
  bookTitle: string | null,
  avatarUrl: string | null,
  avatarInitials: string | null,
  avatarName: string | null,
  replyComposer: Html | null,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const deleted = note.deletedAt !== null;
  const tags = showTags ? noteTagsHtml(note.tags ?? [], false, h) : null;
  const head = h.div(
    [h.Class("note-head")],
    [
      h.span([h.Class("note-seq")], [String(note.seq)]),
      h.button(
        [
          h.Type("button"),
          h.Class("quote truncate"),
          h.Disabled(highlight === null),
          ...(highlight === null
            ? []
            : [h.Title("Jump to highlight"), h.OnClick(jumpToHighlight(highlight))]),
        ],
        [noteTitle(note)],
      ),
      sync === null
        ? null
        : h.span(
            [h.Class(`note-sync note-sync--${sync}`), h.Title(SYNC_MARKS[sync].title)],
            [SYNC_MARKS[sync].label],
          ),
      deleted
        ? null
        : buttonView(
            h,
            {
              className: "reply",
              ariaLabel: "reply",
              title: "Reply",
              onClick: StartedNoteReply({ noteId: note.id }),
            },
            ["↩"],
          ),
      !deleted && canEdit
        ? buttonView(
            h,
            {
              className: "edit",
              ariaLabel: "edit",
              title: "Edit",
              onClick: StartedNoteEdit({ noteId: note.id }),
            },
            [editIconView(h)],
          )
        : null,
      !deleted && canDelete ? deleteControlHtml(note.id, confirmingDelete, canWrite, h) : null,
    ],
  );
  const card = h.div(
    [h.Class(deleted ? "note note--deleted" : "note"), h.Id(`note-${note.seq}`)],
    [
      h.div([h.Class("note-header")], [head]),
      tags === null ? null : h.div([h.Class("note-card-tags")], [tags]),
      note.body === ""
        ? null
        : noteBodyView(
            noteText(note),
            { refs, onReference: (seq: number) => FollowedNoteReference({ seq }), imageUrlBase },
            h,
          ),
    ],
  );
  return withAvatarHtml(
    note.id,
    avatarInitials === null || avatarName === null
      ? null
      : { url: avatarUrl, initials: avatarInitials, name: avatarName },
    h.div(
      [
        h.Key(note.id),
        h.Class(inContext ? "note-result note-result--context" : "note-result"),
        ...(focused ? [h.AriaCurrent("true")] : []),
      ],
      [
        card,
        bookTitle === null ? null : bookPropertyHtml(note, bookTitle, h),
        replyComposer === null ? null : h.div([h.Class("note reply-compose")], [replyComposer]),
      ],
    ),
    h,
  );
};

export const notesView = <Message>(
  model: NotesModel,
  context: NotesViewContext<Message>,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const { sourceId, groupRef, jumpToHighlight, viewer, canWrite, bookTitles } = context;
  const { avatarFor, showTags, extractTags } = context;
  const imageUrlBase = `/groups/${groupRef}/images`;
  const { conversation, contextIds } = filterConversation(
    model.notes,
    model.scope === "all-books" ? null : sourceId,
    { terms: model.filterTerms, mode: model.filterMode },
  );
  // Authors are in the notes themselves; only book titles come from the host.
  const queryContext = {
    sources: bookTitles,
    authors: new Map(model.notes.map(({ author }) => [author.id, author.name] as const)),
  };
  // Most bodies cite no other note; handing those the shared map would tie
  // every row's memo to every edit anywhere in the club.
  const refsFor = (note: Note): ReadonlyMap<number, string> =>
    note.body.includes("[[") ? referenceSnippets(model.notes) : NO_REFERENCES;
  const pendingIds = new Set(model.pendingNoteIds);
  const failedIds = new Set(model.failedNoteIds);
  const showBookTitles = model.scope === "all-books";
  const loading = !model.ready;
  const composing = model.composer?.kind === "new";
  const isComposing = (kind: "edit" | "reply", noteId: string): boolean =>
    model.composer?.kind === kind && model.composer.noteId === noteId;

  const composerView = (
    label: string,
    operation: (body: string, tags: string[]) => NoteOp,
    target: string,
  ): Html => {
    // The editor leaves a hashtag alone while the reader may still be typing
    // it, so one that ends the note is only taken here.
    const { body, tags } = extractTags
      ? processNoteHashtags(model.draft)
      : { body: model.draft, tags: [] };
    const draftTags = showTags ? noteTagsHtml(model.draftTags, true, h) : null;
    return h.div(
      [h.Class("note-editor")],
      [
        draftTags === null ? null : h.div([h.Class("note-editor-header")], [draftTags]),
        h.div([
          h.Id("note-body"),
          h.Key(`composer:${target}:${model.composerGeneration}`),
          h.OnMount(
            NoteDraftEditor({
              initialBody: model.draft,
              validSeqs: model.notes.map((note) => note.seq),
              groupRef,
              imageUrlBase,
              extractHashtags: extractTags,
            }),
          ),
        ]),
        model.unresolvedImages === 0
          ? null
          : h.p(
              [h.Class("note-editor-hint"), h.Role("status")],
              ["Finish or remove image uploads before saving."],
            ),
        h.div(
          [h.Class("note-editor-actions")],
          [
            model.uploadingImageTokens.length > 0
              ? h.span([h.Class("note-editor-hint"), h.Role("status")], ["Uploading image"])
              : null,
            buttonView(
              h,
              {
                className: "primary",
                title: `${label} (⌘↵)`,
                disabled: !canWrite || body.trim() === "" || model.unresolvedImages > 0,
                onClick: SubmittedNoteDraft({
                  op: operation(body, withTags(model.draftTags, tags)),
                }),
              },
              [label],
            ),
            buttonView(h, { title: "Cancel", onClick: CancelledNoteComposer() }, ["Cancel"]),
          ],
        ),
      ],
    );
  };

  const syncOf = (note: Note): NoteSyncMark =>
    failedIds.has(note.id) ? "failed" : pendingIds.has(note.id) ? "pending" : null;

  const noteRowView = (note: Note): Html => {
    const deleted = note.deletedAt !== null;
    const avatar = avatarFor?.(note.author) ?? null;
    if (!deleted && isComposing("edit", note.id)) {
      return withAvatarHtml(
        note.id,
        avatar,
        h.div(
          [h.Key(note.id), h.Class("note editing"), h.Id(`note-${note.seq}`)],
          [
            h.div(
              [h.Class("note-head")],
              [
                h.span([h.Class("note-seq")], [String(note.seq)]),
                h.button(
                  [h.Type("button"), h.Class("quote truncate"), h.Disabled(true)],
                  [`${noteTitle(note)} (editing)`],
                ),
              ],
            ),
            composerView(
              "Save",
              (body, tags) => editOperation(note, body, tags),
              `edit:${note.id}`,
            ),
          ],
        ),
        h,
      );
    }
    const isMine = note.author.id === viewer.userId;
    return noteRowLazy(note.id, noteRowHtml<Message>, [
      note,
      effectiveHighlight(note, conversation.byId),
      jumpToHighlight,
      syncOf(note),
      isMine,
      isMine || viewer.isOwner,
      model.confirmingDeleteNoteId === note.id,
      canWrite,
      showTags,
      refsFor(note),
      imageUrlBase,
      contextIds.has(note.id),
      model.focusedNoteId === note.id,
      showBookTitles ? (bookTitles.get(note.sourceId) ?? "Untitled book") : null,
      avatar?.url ?? null,
      avatar?.initials ?? null,
      avatar?.name ?? null,
      !deleted && isComposing("reply", note.id)
        ? composerView(
            "Reply",
            (body, tags) => addReplyOp(note.sourceId, note.id, body, tags),
            `reply:${note.id}`,
          )
        : null,
      h,
    ]);
  };

  const repliesView = (parent: Note, depth: number): readonly Html[] => {
    const children = conversation.childrenOf(parent.id);
    if (children.length === 0) return [];
    const content = children.flatMap((child) => [
      noteRowView(child),
      ...repliesView(child, depth + 1),
    ]);
    return depth <= MAX_INDENT
      ? [h.div([h.Key(`replies:${parent.id}`), h.Class("replies")], content)]
      : content;
  };

  const activeKeys = new Set(model.filterTerms.map(filterTermKey));
  const needle = model.filterInput.trim().toLocaleLowerCase("en-US").replace(/^#/u, "");
  const suggestions = (needle === "" ? [] : noteFilterSuggestions(model.notes, queryContext))
    .filter(
      ({ term, label }) =>
        !activeKeys.has(filterTermKey(term)) && label.toLocaleLowerCase("en-US").includes(needle),
    )
    .slice(0, 12);
  const freeformTag = normalizeTag(model.filterInput);

  const enteredFilter = (key: string): Option.Option<NotesMessage> => {
    const term = suggestions[0]?.term ?? (freeformTag === null ? undefined : tagTerm(freeformTag));
    return key === "Enter" && term !== undefined
      ? Option.some(AddedNoteFilterTerm({ term }))
      : Option.none();
  };

  const suggestionsView = (): Html =>
    h.div(
      [h.Class("note-filter-suggestions")],
      [
        ...suggestions.map(({ group, term, label, count }) =>
          buttonView(
            h,
            {
              onClick: AddedNoteFilterTerm({ term }),
              attributes: [h.Key(`${group}:${filterTermKey(term)}`)],
            },
            [h.span([], [group]), `${label} `, h.small([], [String(count)])],
          ),
        ),
        freeformTag === null || suggestions.some(({ label }) => label === freeformTag)
          ? null
          : buttonView(
              h,
              {
                onClick: AddedNoteFilterTerm({ term: tagTerm(freeformTag) }),
                attributes: [h.Key("create")],
              },
              [h.span([], ["Tags"]), `Create ${freeformTag} filter`],
            ),
      ],
    );

  const filterBarView = (): Html =>
    h.div(
      [
        h.Class(
          model.filterTerms.length > 0
            ? "note-filter-bar note-filter-bar--active"
            : "note-filter-bar",
        ),
      ],
      [
        h.div(
          [h.Class("note-scope"), h.AriaLabel("Notes scope")],
          (
            [
              ["current-book", "This book"],
              ["all-books", "All books"],
            ] as const
          ).map(([scope, label]) =>
            buttonView(
              h,
              {
                className: model.scope === scope ? "active" : "",
                onClick: ChangedNotesScope({ scope }),
              },
              [label],
            ),
          ),
        ),
        h.div(
          [h.Class("note-filter-terms")],
          [
            ...model.filterTerms.map((term) => {
              const key = filterTermKey(term);
              const label = filterTermLabel(term, queryContext);
              return h.span(
                [
                  h.Key(key),
                  h.Class(term.negated ? "note-filter-chip excluded" : "note-filter-chip"),
                ],
                [
                  buttonView(
                    h,
                    { title: "Include or exclude", onClick: ToggledNoteFilterTerm({ key }) },
                    [`${term.negated ? "Not " : ""}${label}`],
                  ),
                  buttonView(
                    h,
                    {
                      ariaLabel: `Remove ${label} filter`,
                      onClick: RemovedNoteFilterTerm({ key }),
                    },
                    ["×"],
                  ),
                ],
              );
            }),
            // The entry must stay put in the page while filters come and go: a moved
            // or rebuilt input drops its focus, losing what the reader types next.
            // Its key and the always-present status after it are what anchor it.
            h.div(
              [h.Key("entry"), h.Class("note-filter-entry")],
              [
                h.input([
                  h.Value(model.filterInput),
                  h.Placeholder("Filter"),
                  h.AriaLabel("Filter notes"),
                  h.OnInput((value) => ChangedNoteFilterInput({ value })),
                  h.OnKeyDownPreventDefault(enteredFilter),
                ]),
                model.filterInput === "" ? null : suggestionsView(),
              ],
            ),
            h.div(
              [h.Key("status"), h.Class("note-filter-status")],
              model.filterTerms.length === 0
                ? []
                : [
                    model.filterTerms.filter((term) => !term.negated).length > 1
                      ? buttonView(h, { onClick: ToggledNoteFilterMode() }, [
                          `Match ${model.filterMode}`,
                        ])
                      : null,
                    buttonView(h, { onClick: ClearedNoteFilters() }, ["Clear"]),
                  ],
            ),
          ],
        ),
      ],
    );

  const roots = conversation.roots;
  return h.aside(
    [h.Class("note-panel")],
    [
      isNoteFilterOpen(model) ? h.div([h.Class("note-panel-toolbar")], [filterBarView()]) : null,
      loading && !composing ? loadingView(h, "loading--note-panel") : null,
      !loading && roots.length === 0 && !composing
        ? h.p(
            [h.Class("empty")],
            [
              model.filterTerms.length > 0
                ? "No notes match these filters."
                : "Select text to add a note.",
            ],
          )
        : null,
      h.ul(
        [],
        [
          ...(loading
            ? []
            : roots.map((root) =>
                h.li(
                  [h.Key(root.id), h.Class("note-thread")],
                  [noteRowView(root), ...repliesView(root, 1)],
                ),
              )),
          composing
            ? h.li(
                [h.Key("compose"), h.Class("note compose")],
                [
                  composerView(
                    "Publish",
                    (body, tags) => addNoteOp(sourceId, body, [...model.draftHighlights], tags),
                    "compose",
                  ),
                ],
              )
            : null,
        ],
      ),
    ],
  );
};
