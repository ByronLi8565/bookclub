import { Effect, Option, Schema } from "effect";
import { Command } from "foldkit";
import * as FoldkitFile from "foldkit/file";
import { createKeyedLazy, type Html, type HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { afterPaint } from "foldkit/render";
import { UPLOAD_FILE_FIELD } from "../../shared/http/uploads.ts";
import { noteImageIds } from "../../shared/notes/images.ts";
import {
  isHiddenTag,
  isReservedTag,
  normalizeTag,
  processNoteHashtags,
} from "../../shared/notes/tags.ts";
import {
  HIGHLIGHT_TAG,
  Highlight,
  Note,
  NoteOp,
  type HighlightAnchor,
  type NoteAuthor,
} from "../../shared/types/notes.ts";
import { effectiveHighlight } from "../logic/notes/conversation.ts";
import { keepUnchangedNotes } from "../logic/notes/stableNotes.ts";
import { blockquote, highlightMark, noteSnippet, noteTitle } from "../logic/notes/format.ts";
import { bookclubClient } from "../logic/net/bookclubClient.ts";
import {
  filterConversation,
  filterTermKey,
  filterTermLabel,
  noteFilterSuggestions,
} from "../logic/notes/noteQuery.ts";
import { addNoteOp, addReplyOp, editNoteOp, removeNoteOp } from "../logic/notes/noteOps.ts";
import { canDeleteNote, canEditNote, type NoteViewer } from "../logic/notes/permissions.ts";
import { confirmRowView } from "./confirmRow.ts";
import { editIconView } from "./icons.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import type { UserCommand } from "./userCommands.ts";
import { noteBodyView } from "./noteBody.ts";
import { sessionImageView } from "./sessionImage.ts";
import {
  NoteFilterMode,
  NoteFilterTerm,
  NotesScopeKind,
  noteQueryContextOf,
  notesScopeOf,
} from "./notesFilters.ts";
import {
  ChangedNoteDraft,
  ExtractedNoteDraftTags,
  FailedNoteEditor,
  NoteDraftEditor,
  PastedNoteImage,
  RetriedNoteImage,
  noteEditor,
} from "./mounts/lexical.ts";
import {
  ChangedNoteAgentPresence,
  ChangedNotes,
  ConnectedNoteAgent,
  DroppedNoteOperation,
  FailedNoteAgentConnection,
  QueuedNoteOperation,
  RejectedNoteOperations,
  ReleasedNoteAgent,
  enqueueNoteOperation,
} from "./resources/noteAgent.ts";

const OnlinePeer = ChangedNoteAgentPresence.fields.peers;

export const NotesModel = Schema.Struct({
  ready: Schema.Boolean,
  /**
   * The group whose socket is actually acquired, null until `ConnectedNoteAgent`
   * arrives and again once it is released. The event Subscription gates on this
   * rather than on the requirements, so it never starts before the queue it
   * reads exists and restarts when a club switch hands out a new one.
   */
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
  uploadedImageIds: Schema.Array(Schema.String),
  /** Images in the editor whose upload has not settled. */
  unresolvedImages: Schema.Number,
  /** The club whose draft the editor is holding, learned from the editor
   *  itself, so an abandoned upload can be cleaned up without the view. */
  groupRef: Schema.NullOr(Schema.String),
  /** Uploads still in flight, by the token that ties each back to its image.
   *  Several pasted images upload at once, so one flag would clear on the first. */
  uploadingImageTokens: Schema.Array(Schema.String),
  /**
   * Bumped whenever the composer must be re-seeded from the Model rather than
   * from what the reader has typed. The editor element is keyed on it, so the
   * Mount is torn down and rebuilt only on those transitions — never on the
   * draft changes the editor itself published.
   */
  composerGeneration: Schema.Number,
  editingNoteId: Schema.NullOr(Schema.String),
  /** The composer is open for a new note, which is what the reader's "Add Note"
   *  and an attached quote both mean. */
  composing: Schema.Boolean,
  /** The note the composer is answering, which is where it renders. */
  replyingToNoteId: Schema.NullOr(Schema.String),
  /** The note whose delete confirmation is showing; only ever one. */
  confirmingDeleteNoteId: Schema.NullOr(Schema.String),
  scope: NotesScopeKind,
  filterTerms: Schema.Array(NoteFilterTerm),
  filterMode: NoteFilterMode,
  filterInput: Schema.String,
});
export type NotesModel = typeof NotesModel.Type;

export const StartedNoteEdit = m("StartedNoteEdit", {
  noteId: Schema.String,
  body: Schema.String,
  tags: Schema.Array(Schema.String),
  highlights: Schema.Array(Highlight),
});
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
export const ChangedNotesScope = m("ChangedNotesScope", { scope: NotesScopeKind });
export const ChangedNoteFilterInput = m("ChangedNoteFilterInput", { value: Schema.String });
export const AddedNoteFilterTerm = m("AddedNoteFilterTerm", { term: NoteFilterTerm });
export const ToggledNoteFilterTerm = m("ToggledNoteFilterTerm", { key: Schema.String });
export const RemovedNoteFilterTerm = m("RemovedNoteFilterTerm", { key: Schema.String });
export const ToggledNoteFilterMode = m("ToggledNoteFilterMode");
export const ClearedNoteFilters = m("ClearedNoteFilters");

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
  RetriedNoteImage,
  ConnectedNoteAgent,
  FailedNoteAgentConnection,
  ReleasedNoteAgent,
  ChangedNoteAgentPresence,
  ChangedNotes,
  RejectedNoteOperations,
  QueuedNoteOperation,
  DroppedNoteOperation,
  ChangedNoteDraft,
  ExtractedNoteDraftTags,
  FailedNoteEditor,
  PastedNoteImage,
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
  ...(model.composing || model.editingNoteId !== null || model.replyingToNoteId !== null
    ? [
        {
          id: "notes.cancel",
          title: "Cancel note editing",
          category: "Notes",
          message: CancelledNoteComposer(),
        },
      ]
    : []),
];

export const isNotesMessage = tagGuard(NotesMessage);

export const EnqueueNoteOperation = Command.define("EnqueueNoteOperation", {
  args: { op: NoteOp },
  messages: [QueuedNoteOperation, DroppedNoteOperation],
  execute: ({ op }) => enqueueNoteOperation(op),
});

/**
 * The upload rides the generated client on the shared contract. The file is
 * handed over as a multipart part rather than as bytes, so the browser streams
 * it from disk and the whole image never lands in the Model.
 */
export const UploadNoteImage = Command.define("UploadNoteImage", {
  args: { groupRef: Schema.String, token: Schema.String, file: FoldkitFile.File },
  messages: [UploadedNoteImage, FailedNoteImageUpload],
  execute: ({ groupRef, token, file }) => {
    const payload = new FormData();
    payload.append(UPLOAD_FILE_FIELD, file);
    return bookclubClient.pipe(
      Effect.flatMap((client) => client.groups.uploadImage({ params: { groupRef }, payload })),
      Effect.map(({ id }) => UploadedNoteImage({ token, imageId: id })),
      Effect.catch(() => Effect.succeed(FailedNoteImageUpload({ token }))),
    );
  },
});

/** The image shows in the document while its bytes are still going up, so the
 *  editor is told about it before the upload starts. */
export const ShowPendingNoteImage = Command.define("ShowPendingNoteImage", {
  args: { token: Schema.String, file: FoldkitFile.File },
  messages: [CompletedImageAction],
  execute: ({ token, file }) =>
    noteEditor.insertPendingImage(token, file).pipe(Effect.as(CompletedImageAction())),
});

export const ResolveNoteImage = Command.define("ResolveNoteImage", {
  args: { token: Schema.String, imageId: Schema.String },
  messages: [CompletedImageAction],
  execute: ({ token, imageId }) =>
    noteEditor.resolvePendingImage(token, imageId).pipe(Effect.as(CompletedImageAction())),
});

export const MarkNoteImageFailed = Command.define("MarkNoteImageFailed", {
  args: { token: Schema.String },
  messages: [CompletedImageAction],
  execute: ({ token }) =>
    noteEditor.failPendingImage(token).pipe(Effect.as(CompletedImageAction())),
});

/** An image uploaded for a draft is deleted rather than left behind for a note
 *  that never arrives. */
export const DiscardNoteImage = Command.define("DiscardNoteImage", {
  args: { groupRef: Schema.String, imageId: Schema.String },
  messages: [CompletedImageAction],
  execute: ({ groupRef, imageId }) =>
    bookclubClient.pipe(
      Effect.flatMap((client) => client.groups.deleteImage({ params: { groupRef, imageId } })),
      Effect.as(CompletedImageAction()),
      Effect.catch(() => Effect.succeed(CompletedImageAction())),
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

export const initialNotesModel = (): NotesModel => ({
  ready: false,
  connectionKey: null,
  notes: [],
  pendingNoteIds: [],
  failedNoteIds: [],
  peers: [],
  draft: "",
  draftTags: [],
  draftHighlights: [],
  focusedNoteId: null,
  uploadedImageIds: [],
  unresolvedImages: 0,
  groupRef: null,
  uploadingImageTokens: [],
  composerGeneration: 0,
  editingNoteId: null,
  composing: false,
  replyingToNoteId: null,
  confirmingDeleteNoteId: null,
  scope: "current-book",
  filterTerms: [],
  filterMode: "all",
  filterInput: "",
});

const withoutUpload = (model: NotesModel, token: string): readonly string[] =>
  model.uploadingImageTokens.filter((pending) => pending !== token);

const opBody = (op: NoteOp): string => ("body" in op && typeof op.body === "string" ? op.body : "");

/** Clears away the draft's uploads, except those `keptBody` carries or a posted
 *  note shows: an image can be copied out of the draft into another tab's note. */
const discardDraftUploads = (model: NotesModel, keptBody: string): readonly NotesCommand[] => {
  const groupRef = model.groupRef;
  if (groupRef === null) return [];
  const kept = new Set(
    [keptBody, ...model.notes.map((note) => note.body)].flatMap((body) => [...noteImageIds(body)]),
  );
  return model.uploadedImageIds
    .filter((imageId) => !kept.has(imageId))
    .map((imageId) => DiscardNoteImage({ groupRef, imageId }));
};

const clearComposer = (model: NotesModel): NotesModel => ({
  ...model,
  draft: "",
  draftTags: [],
  draftHighlights: [],
  uploadedImageIds: [],
  uploadingImageTokens: [],
  unresolvedImages: 0,
  composerGeneration: model.composerGeneration + 1,
  editingNoteId: null,
  replyingToNoteId: null,
  composing: false,
});

/** The composer sits on the note it edits or answers. When someone deletes that
 *  note, what the reader wrote goes on as a new note instead of vanishing. */
const releaseLostTarget = (model: NotesModel, notes: readonly Note[]): NotesModel => {
  const targetId = model.editingNoteId ?? model.replyingToNoteId;
  const isTarget = (note: Note) => note.id === targetId && note.deletedAt === null;
  const target = model.notes.find(isTarget);
  if (target === undefined || notes.some(isTarget)) return model;
  const written = model.draft !== (model.editingNoteId === null ? "" : target.body);
  return written
    ? {
        ...model,
        editingNoteId: null,
        replyingToNoteId: null,
        composing: true,
        composerGeneration: model.composerGeneration + 1,
      }
    : clearComposer(model);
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
  if (model.editingNoteId !== null || model.replyingToNoteId !== null) {
    const text = model.draft.trimEnd();
    return { ...reseeded, draft: `${text === "" ? "" : `${text}\n\n`}${quoteOf(highlight)}\n\n` };
  }
  const composing = { ...model, composing: true };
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
    composing: true,
    draft: `${quoteOf(highlight)}\n\n${written}`,
    draftHighlights: [highlight],
  };
};

export type NotesCommand =
  | ReturnType<typeof EnqueueNoteOperation>
  | ReturnType<typeof UploadNoteImage>
  | ReturnType<typeof ShowPendingNoteImage>
  | ReturnType<typeof ResolveNoteImage>
  | ReturnType<typeof MarkNoteImageFailed>
  | ReturnType<typeof DiscardNoteImage>
  | ReturnType<typeof ScrollToNote>;

export const updateNotes = (
  model: NotesModel,
  message: NotesMessage,
): readonly [NotesModel, readonly NotesCommand[]] => {
  switch (message._tag) {
    case "CancelledNoteComposer":
      return [clearComposer(model), discardDraftUploads(model, "")];
    case "StartedNoteReply":
      return [
        { ...clearComposer(model), replyingToNoteId: message.noteId },
        discardDraftUploads(model, ""),
      ];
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
        { ...model, scope, filterInput: "", filterTerms: [...model.filterTerms, message.term] },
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
    case "StartedNoteEdit":
      return [
        {
          ...clearComposer(model),
          draft: message.body,
          draftTags: message.tags,
          draftHighlights: message.highlights,
          editingNoteId: message.noteId,
        },
        discardDraftUploads(model, ""),
      ];
    case "ChangedNoteDraft":
      return [
        {
          ...model,
          draft: message.body,
          unresolvedImages: message.unresolvedImages,
          groupRef: message.groupRef,
        },
        [],
      ];
    case "ExtractedNoteDraftTags":
      return [{ ...model, draftTags: withTags(model.draftTags, message.tags) }, []];
    case "PastedNoteImage": {
      // The image is part of the document from the moment it is chosen; the
      // token is what ties the upload's outcome back to it.
      const token = crypto.randomUUID();
      return [
        { ...model, uploadingImageTokens: [...model.uploadingImageTokens, token] },
        [
          ShowPendingNoteImage({ token, file: message.file }),
          UploadNoteImage({ groupRef: message.groupRef, token, file: message.file }),
        ],
      ];
    }
    case "RetriedNoteImage":
      return [
        { ...model, uploadingImageTokens: [...withoutUpload(model, message.token), message.token] },
        [UploadNoteImage({ groupRef: message.groupRef, token: message.token, file: message.file })],
      ];
    case "UploadedNoteImage":
      // The draft this was pasted into is gone, so nothing will ever show it.
      if (!model.uploadingImageTokens.includes(message.token)) {
        return [
          model,
          model.groupRef === null
            ? []
            : [DiscardNoteImage({ groupRef: model.groupRef, imageId: message.imageId })],
        ];
      }
      // The editor holds the image already, so settling the upload is a write
      // to the node rather than a rebuild of the composer.
      return [
        {
          ...model,
          uploadingImageTokens: withoutUpload(model, message.token),
          uploadedImageIds: [...model.uploadedImageIds, message.imageId],
        },
        [ResolveNoteImage({ token: message.token, imageId: message.imageId })],
      ];
    case "FailedNoteImageUpload":
      return [
        { ...model, uploadingImageTokens: withoutUpload(model, message.token) },
        [MarkNoteImageFailed({ token: message.token })],
      ];
    case "CompletedImageAction":
    case "CompletedNoteScroll":
      return [model, []];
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
          ...(message.ready ? releaseLostTarget(model, message.notes) : model),
          ready: message.ready,
          notes: keepUnchangedNotes(model.notes, message.notes),
          pendingNoteIds: message.pendingNoteIds,
          failedNoteIds: message.failedNoteIds,
        },
        [],
      ];
    case "FailedNoteAgentConnection":
      return [{ ...model, connectionKey: null }, []];
    case "ReleasedNoteAgent":
      return [{ ...model, connectionKey: null, peers: [] }, []];
    case "ConnectedNoteAgent":
      return [{ ...model, connectionKey: message.groupId }, []];
    // The panel shows each note's own sync state, and the host raises a toast
    // for a rejection; nothing here keeps a connection-wide status line.
    case "DroppedNoteOperation":
    case "RejectedNoteOperations":
    case "FailedNoteEditor":
    case "QueuedNoteOperation":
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

/** A note author's picture, already resolved to a URL (or null, in which case
 *  `initials` show on black). The panel stays ignorant of how avatars are
 *  stored, exactly as React's `AvatarResolver` does. */
export interface AuthorAvatar {
  readonly url: string | null;
  readonly initials: string;
  readonly name: string;
}

export interface NotesViewContext<Message = never> {
  readonly sourceId: string;
  readonly groupRef: string;
  /** What "show me this passage" means to the caller. Notes know which anchor a
   *  note stands on; only the workspace knows what reading it looks like. */
  readonly jumpToHighlight?: (highlight: Highlight) => Message;
  /** Who is reading, which is what decides whether a note offers edit and
   *  delete. Without one the panel is read-only. */
  readonly viewer?: NoteViewer;
  /** Whether the club accepts writes at all; defaults to the notes being ready. */
  readonly canWrite?: boolean;
  /** Avatars are the workspace's to resolve; with no resolver the rows render
   *  without the gutter, as React's do for info cards. */
  readonly avatarFor?: (author: NoteAuthor) => AuthorAvatar | null;
  /** Book titles for the ids notes carry, for the "all books" scope and the
   *  book filter chips. */
  readonly bookTitles?: ReadonlyMap<string, string>;
  /** Preferences stay outside the notes model, but govern its editor and rows. */
  readonly showTags?: boolean;
  readonly extractTags?: boolean;
}

/** The reader hands over the anchor and the quote context; the note it becomes
 *  is the notes slice's to name. */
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

const visibleTags = (tags: readonly string[] | undefined): readonly string[] =>
  (tags ?? []).filter((tag) => !isHiddenTag(tag)).toSorted();

const EMPTY_BOOK_TITLES: ReadonlyMap<string, string> = new Map();

type NoteSyncMark = "pending" | "failed" | null;

const NO_REFERENCES: ReadonlyMap<number, string> = new Map();

// One snippet map per notes array: unchanged notes keep it, and with it the
// rows that cite other notes keep their memo.
const snippetsByNotes = new WeakMap<readonly Note[], ReadonlyMap<number, string>>();

const snippetByNote = new WeakMap<Note, string>();

const snippetOf = (note: Note): string => {
  const known = snippetByNote.get(note);
  if (known !== undefined) return known;
  const snippet = noteSnippet(note);
  snippetByNote.set(note, snippet);
  return snippet;
};

const referenceSnippets = (notes: readonly Note[]): ReadonlyMap<number, string> => {
  const known = snippetsByNotes.get(notes);
  if (known !== undefined) return known;
  const snippets = new Map(notes.map((note) => [note.seq, snippetOf(note)] as const));
  snippetsByNotes.set(notes, snippets);
  return snippets;
};

const noteTagsHtml = <Message>(
  tags: readonly string[],
  editable: boolean,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const shown = visibleTags(tags);
  if (shown.length === 0) return null;
  return h.div(
    [h.Class(editable ? "note-tags note-tags--editable" : "note-tags")],
    shown.map((tag) =>
      h.span(
        [h.Key(tag), h.Class("note-tag")],
        [
          h.button(
            [
              h.Type("button"),
              h.Title(`Filter by ${tag}`),
              ...(editable
                ? []
                : [
                    h.OnClick(
                      AddedNoteFilterTerm({ term: { kind: "tag", value: tag, negated: false } }),
                    ),
                  ]),
            ],
            [tag],
          ),
          ...(editable && !isReservedTag(tag)
            ? [
                h.button(
                  [
                    h.Type("button"),
                    h.Class("note-tag-remove"),
                    h.AriaLabel(`Remove #${tag}`),
                    h.OnClick(RemovedNoteDraftTag({ tag })),
                  ],
                  ["×"],
                ),
              ]
            : []),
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
      h.button(
        [
          h.Type("button"),
          h.Class("delete"),
          h.AriaLabel("delete"),
          h.Title("Delete"),
          h.AriaExpanded(confirming),
          h.Disabled(!canWrite),
          h.OnClick(AskedNoteDelete({ noteId })),
        ],
        ["✕"],
      ),
      ...(confirming
        ? [
            confirmRowView<Message | NotesMessage>(h, {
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
            }),
          ]
        : []),
    ],
  );

const noteCardHtml = <Message>(
  note: Note,
  deleted: boolean,
  highlight: Highlight | null,
  jumpToHighlight: ((highlight: Highlight) => Message) | undefined,
  sync: NoteSyncMark,
  canEdit: boolean,
  canDelete: boolean,
  confirmingDelete: boolean,
  canWrite: boolean,
  showTags: boolean,
  refs: ReadonlyMap<number, string>,
  imageUrlBase: string,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const anchored = highlight !== null && jumpToHighlight !== undefined;
  const tags = showTags ? noteTagsHtml(note.tags ?? [], false, h) : null;
  return h.div(
    [h.Class(deleted ? "note note--deleted" : "note"), h.Id(`note-${note.seq}`)],
    [
      h.div(
        [h.Class("note-header")],
        [
          h.div(
            [h.Class("note-head")],
            [
              h.span([h.Class("note-seq")], [String(note.seq)]),
              h.button(
                [
                  h.Type("button"),
                  h.Class("quote truncate"),
                  h.Disabled(!anchored),
                  ...(anchored
                    ? [h.Title("Jump to highlight"), h.OnClick(jumpToHighlight(highlight))]
                    : []),
                ],
                [noteTitle(note)],
              ),
              ...(sync === null
                ? []
                : [
                    h.span(
                      [
                        h.Class(
                          sync === "failed"
                            ? "note-sync note-sync--failed"
                            : "note-sync note-sync--pending",
                        ),
                        h.Title(
                          sync === "failed"
                            ? "This couldn't sync, so others can't see it"
                            : "Not yet synced — will send when you reconnect",
                        ),
                      ],
                      [sync === "failed" ? "⚠ unsynced" : "• syncing"],
                    ),
                  ]),
              ...(deleted
                ? []
                : [
                    h.button(
                      [
                        h.Type("button"),
                        h.Class("reply"),
                        h.AriaLabel("reply"),
                        h.Title("Reply"),
                        h.OnClick(StartedNoteReply({ noteId: note.id })),
                      ],
                      ["↩"],
                    ),
                  ]),
              ...(!deleted && canEdit
                ? [
                    h.button(
                      [
                        h.Type("button"),
                        h.Class("edit"),
                        h.AriaLabel("edit"),
                        h.Title("Edit"),
                        h.OnClick(
                          StartedNoteEdit({
                            noteId: note.id,
                            body: note.body,
                            tags: note.tags ?? [],
                            highlights: note.highlights,
                          }),
                        ),
                      ],
                      [editIconView(h)],
                    ),
                  ]
                : []),
              ...(!deleted && canDelete
                ? [deleteControlHtml(note.id, confirmingDelete, canWrite, h)]
                : []),
            ],
          ),
        ],
      ),
      ...(tags === null ? [] : [h.div([h.Class("note-card-tags")], [tags])]),
      ...(note.body === ""
        ? []
        : [
            noteBodyView(
              note.body,
              { refs, onReference: (seq: number) => FollowedNoteReference({ seq }), imageUrlBase },
              h,
            ),
          ]),
    ],
  );
};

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
      h.button(
        [
          h.Type("button"),
          h.Class("note-book-property"),
          h.Title("Filter by book"),
          h.OnClick(
            AddedNoteFilterTerm({
              term: { kind: "property", property: "book", value: note.sourceId, negated: false },
            }),
          ),
        ],
        [bookTitle],
      ),
    ],
  );

// A long history re-renders on every keystroke in the filter and on every note
// that arrives. Rows that changed nothing come back as the same VNode, which
// skips both building and diffing them.
const noteRowLazy = createKeyedLazy();

/** Its markup follows from these arguments alone, which is what lets the row be
 *  memoized on them. An open reply box is built afresh each time, so only the
 *  row carrying it misses the memo. */
const noteRowHtml = <Message>(
  note: Note,
  deleted: boolean,
  highlight: Highlight | null,
  jumpToHighlight: ((highlight: Highlight) => Message) | undefined,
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
): Html =>
  withAvatarHtml(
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
        noteCardHtml(
          note,
          deleted,
          highlight,
          jumpToHighlight,
          sync,
          canEdit,
          canDelete,
          confirmingDelete,
          canWrite,
          showTags,
          refs,
          imageUrlBase,
          h,
        ),
        ...(bookTitle === null ? [] : [bookPropertyHtml(note, bookTitle, h)]),
        ...(replyComposer === null
          ? []
          : [h.div([h.Class("note reply-compose")], [replyComposer])]),
      ],
    ),
    h,
  );

export const notesView = <Message>(
  model: NotesModel,
  context: NotesViewContext<Message>,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const { sourceId, groupRef, jumpToHighlight, viewer, avatarFor } = context;
  const canWrite = context.canWrite ?? model.ready;
  const showTags = context.showTags ?? true;
  const extractTags = context.extractTags ?? true;
  const bookTitles = context.bookTitles ?? EMPTY_BOOK_TITLES;
  const imageUrlBase = `/groups/${groupRef}/images`;
  const query = { terms: model.filterTerms, mode: model.filterMode };
  const { conversation, contextIds } = filterConversation(
    model.notes,
    notesScopeOf(model.scope, sourceId),
    query,
  );
  const queryContext = noteQueryContextOf(model.notes, bookTitles);
  const references = referenceSnippets(model.notes);
  // Most bodies cite no other note; handing those the shared map would tie
  // every row's memo to every edit anywhere in the club.
  const refsFor = (note: Note): ReadonlyMap<number, string> =>
    note.body.includes("[[") ? references : NO_REFERENCES;
  const pendingIds = new Set(model.pendingNoteIds);
  const failedIds = new Set(model.failedNoteIds);
  const showBookTitles = model.scope === "all-books";
  const loading = !model.ready;
  const drafting = model.composing || model.draft !== "" || model.draftHighlights.length > 0;
  const composing = drafting && model.editingNoteId === null && model.replyingToNoteId === null;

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
    return h.div(
      [h.Class("note-editor")],
      [
        ...(!showTags || visibleTags(model.draftTags).length === 0
          ? []
          : [h.div([h.Class("note-editor-header")], [noteTagsHtml(model.draftTags, true, h)])]),
        h.div([
          h.Id("note-body"),
          // The Mount is re-seeded from the Model only on the transitions that
          // change what it should be holding, never on what the reader typed.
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
        ...(model.unresolvedImages === 0
          ? []
          : [
              h.p(
                [h.Class("note-editor-hint"), h.Role("status")],
                ["Finish or remove image uploads before saving."],
              ),
            ]),
        h.div(
          [h.Class("note-editor-actions")],
          [
            ...(model.uploadingImageTokens.length > 0
              ? [h.span([h.Class("note-editor-hint"), h.Role("status")], ["Uploading image"])]
              : []),
            h.button(
              [
                h.Type("button"),
                h.Class("primary"),
                h.Title(`${label} (⌘↵)`),
                // An image that has not settled carries no id to write into the
                // note, so the draft waits for it either way.
                h.Disabled(!canWrite || body.trim() === "" || model.unresolvedImages > 0),
                h.OnClick(
                  SubmittedNoteDraft({ op: operation(body, withTags(model.draftTags, tags)) }),
                ),
              ],
              [label],
            ),
            h.button(
              [h.Type("button"), h.Title("Cancel"), h.OnClick(CancelledNoteComposer())],
              ["Cancel"],
            ),
          ],
        ),
      ],
    );
  };

  const withAvatar = (note: Note, content: Html): Html =>
    withAvatarHtml(note.id, avatarFor?.(note.author) ?? null, content, h);

  const syncOf = (note: Note): NoteSyncMark =>
    failedIds.has(note.id) ? "failed" : pendingIds.has(note.id) ? "pending" : null;

  const noteRowView = (note: Note): Html => {
    const deleted = note.deletedAt !== null;
    if (!deleted && model.editingNoteId === note.id) {
      return withAvatar(
        note,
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
      );
    }
    const avatar = avatarFor?.(note.author) ?? null;
    return noteRowLazy(note.id, noteRowHtml<Message>, [
      note,
      deleted,
      effectiveHighlight(note, conversation.byId),
      jumpToHighlight,
      syncOf(note),
      viewer !== undefined && canEditNote(note, viewer),
      viewer !== undefined && canDeleteNote(note, viewer),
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
      !deleted && model.replyingToNoteId === note.id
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
  const suggestions = noteFilterSuggestions(model.notes, queryContext)
    .filter(
      (suggestion) =>
        !activeKeys.has(filterTermKey(suggestion.term)) &&
        (needle === "" || suggestion.label.toLocaleLowerCase("en-US").includes(needle)),
    )
    .slice(0, 12);
  const freeformTag = normalizeTag(model.filterInput);

  const enteredFilter = (key: string): Option.Option<NotesMessage> => {
    if (key !== "Enter" || model.filterInput.trim() === "") return Option.none();
    const first = suggestions[0];
    if (first !== undefined) return Option.some(AddedNoteFilterTerm({ term: first.term }));
    return freeformTag === null
      ? Option.none()
      : Option.some(
          AddedNoteFilterTerm({ term: { kind: "tag", value: freeformTag, negated: false } }),
        );
  };

  const suggestionsView = (): Html =>
    h.div(
      [h.Class("note-filter-suggestions")],
      [
        ...suggestions.map((suggestion) =>
          h.button(
            [
              h.Key(`${suggestion.group}:${filterTermKey(suggestion.term)}`),
              h.Type("button"),
              h.OnClick(AddedNoteFilterTerm({ term: suggestion.term })),
            ],
            [
              h.span([], [suggestion.group]),
              `${suggestion.label} `,
              h.small([], [String(suggestion.count)]),
            ],
          ),
        ),
        ...(freeformTag !== null &&
        !suggestions.some((suggestion) => suggestion.label === freeformTag)
          ? [
              h.button(
                [
                  h.Key("create"),
                  h.Type("button"),
                  h.OnClick(
                    AddedNoteFilterTerm({
                      term: { kind: "tag", value: freeformTag, negated: false },
                    }),
                  ),
                ],
                [h.span([], ["Tags"]), `Create ${freeformTag} filter`],
              ),
            ]
          : []),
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
          [
            h.button(
              [
                h.Type("button"),
                h.Class(model.scope === "current-book" ? "active" : ""),
                h.OnClick(ChangedNotesScope({ scope: "current-book" })),
              ],
              ["This book"],
            ),
            h.button(
              [
                h.Type("button"),
                h.Class(model.scope === "all-books" ? "active" : ""),
                h.OnClick(ChangedNotesScope({ scope: "all-books" })),
              ],
              ["All books"],
            ),
          ],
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
                  h.button(
                    [
                      h.Type("button"),
                      h.Title("Include or exclude"),
                      h.OnClick(ToggledNoteFilterTerm({ key })),
                    ],
                    [`${term.negated ? "Not " : ""}${label}`],
                  ),
                  h.button(
                    [
                      h.Type("button"),
                      h.AriaLabel(`Remove ${label} filter`),
                      h.OnClick(RemovedNoteFilterTerm({ key })),
                    ],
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
                ...(model.filterInput === "" ? [] : [suggestionsView()]),
              ],
            ),
            h.div(
              [h.Key("status"), h.Class("note-filter-status")],
              model.filterTerms.length === 0
                ? []
                : [
                    ...(model.filterTerms.filter((term) => !term.negated).length > 1
                      ? [
                          h.button(
                            [h.Type("button"), h.OnClick(ToggledNoteFilterMode())],
                            [`Match ${model.filterMode}`],
                          ),
                        ]
                      : []),
                    h.button([h.Type("button"), h.OnClick(ClearedNoteFilters())], ["Clear"]),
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
      h.div(
        [h.Class("note-panel-toolbar")],
        [h.h2([h.Class("label")], ["Notes"]), filterBarView()],
      ),
      ...(loading && !composing ? [loadingView(h, "loading--note-panel")] : []),
      ...(!loading && roots.length === 0 && !composing
        ? [
            h.p(
              [h.Class("empty")],
              [
                model.filterTerms.length > 0
                  ? "No notes match these filters."
                  : "Select text to add a note.",
              ],
            ),
          ]
        : []),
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
          ...(composing
            ? [
                h.li(
                  [h.Key("compose"), h.Class("note compose")],
                  [
                    composerView(
                      "Publish",
                      (body, tags) => addNoteOp(sourceId, body, [...model.draftHighlights], tags),
                      "compose",
                    ),
                  ],
                ),
              ]
            : []),
        ],
      ),
    ],
  );
};
