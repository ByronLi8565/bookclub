import { Effect, Option, Schema, Stream } from "effect";
import { Command, Subscription } from "foldkit";
import * as FoldkitFile from "foldkit/file";
import { createKeyedLazy, type Html, type HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { afterPaint } from "foldkit/render";
import { UPLOAD_FILE_FIELD } from "../../shared/http/uploads.ts";
import { GroupAction, permits } from "../../shared/groupPermissions.ts";
import { noteImageIds } from "../../shared/notes/images.ts";
import { UNTITLED_BOOK } from "../../shared/sources.ts";
import { isReservedTag, normalizeTag, processNoteHashtags } from "../../shared/notes/tags.ts";
import type { GroupRole } from "../../shared/types/groups.ts";
import {
  HIGHLIGHT_TAG,
  HideAudience,
  Highlight,
  Note,
  NoteOp,
  type HighlightAnchor,
  type NoteAuthor,
} from "../../shared/types/notes.ts";
import {
  buildConversation,
  effectiveHighlight,
  inBookOrder,
  type Conversation,
} from "../logic/notes/conversation.ts";
import {
  blockquote,
  formatNoteTimestamp,
  highlightMark,
  noteSnippet,
  notePassage,
  noteText,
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
import {
  addNoteOp,
  addReplyOp,
  editNoteOp,
  hideNoteOp,
  removeNoteOp,
} from "../logic/notes/noteOps.ts";
import { buttonView } from "./button.ts";
import { confirmView } from "./confirm.ts";
import { loadingView } from "./loading.ts";
import { menuView } from "./menu.ts";
import { tagGuard } from "./messageGuard.ts";
import { dialogKeyStream, pressOutsideModalStream } from "./modal.ts";
import type { UserCommand } from "./userCommands.ts";
import { noteBodyView } from "./noteBody.ts";
import { sessionImageView } from "./sessionImage.ts";
import {
  ChangedNoteDraft,
  ExtractedNoteDraftTags,
  NoteDraftEditor,
  PressedNotePost,
  StartedNoteImageUpload,
  noteEditor,
} from "./mounts/lexical.ts";
import { KeepPassageInSight, MeasuredNotesDock } from "./mounts/notesDock.ts";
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
  /** Kept out of `notes`, so only the club dialog lists them. */
  hiddenNotes: Schema.Array(Note),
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
  /** The one note whose menu is open, and whether it is asking about a delete. */
  noteMenu: Schema.NullOr(
    Schema.Struct({ noteId: Schema.String, showing: Schema.Literals(["actions", "delete"]) }),
  ),
  /** Whether a phone shows the focused note's conversation under the book. */
  conversationOpen: Schema.Boolean,
  dock: Schema.Struct({ bookLift: Schema.Number, keyboard: Schema.Number }),
  filterOpen: Schema.Boolean,
  scope: NotesScope,
  filterTerms: Schema.Array(NoteFilterTerm),
  filterMode: NoteFilterMode,
  filterInput: Schema.String,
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
export const CompletedNoteAction = m("CompletedNoteAction");
export const StartedNoteReply = m("StartedNoteReply", { noteId: Schema.String });
export const RemovedNoteDraftTag = m("RemovedNoteDraftTag", { tag: Schema.String });
export const AskedNoteDelete = m("AskedNoteDelete", { noteId: Schema.String });
export const ToggledNoteMenu = m("ToggledNoteMenu", { noteId: Schema.String });
export const ClosedNoteMenu = m("ClosedNoteMenu");
export const ClosedConversation = m("ClosedConversation");
export const ConfirmedNoteDelete = m("ConfirmedNoteDelete", { noteId: Schema.String });
export const ChoseNoteHiding = m("ChoseNoteHiding", {
  noteId: Schema.String,
  audience: HideAudience,
  hidden: Schema.Boolean,
});
/** A `[[n]]` reference in a posted note, followed to the note it names. */
export const FollowedNoteReference = m("FollowedNoteReference", { seq: Schema.Number });
export const ChangedNotesScope = m("ChangedNotesScope", { scope: NotesScope });
export const ChangedNoteFilterInput = m("ChangedNoteFilterInput", { value: Schema.String });
export const AddedNoteFilterTerm = m("AddedNoteFilterTerm", { term: NoteFilterTerm });
export const ToggledNoteFilterTerm = m("ToggledNoteFilterTerm", { key: Schema.String });
export const RemovedNoteFilterTerm = m("RemovedNoteFilterTerm", { key: Schema.String });
export const ToggledNoteFilter = m("ToggledNoteFilter");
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
  CompletedNoteAction,
  StartedNoteReply,
  RemovedNoteDraftTag,
  AskedNoteDelete,
  ToggledNoteMenu,
  ClosedNoteMenu,
  ClosedConversation,
  MeasuredNotesDock,
  ConfirmedNoteDelete,
  ChoseNoteHiding,
  FollowedNoteReference,
  ChangedNotesScope,
  ChangedNoteFilterInput,
  AddedNoteFilterTerm,
  ToggledNoteFilterTerm,
  RemovedNoteFilterTerm,
  ToggledNoteFilter,
  ToggledNoteFilterMode,
  ClearedNoteFilters,
  ConnectedNoteAgent,
  ReleasedNoteAgent,
  ChangedNoteAgentPresence,
  ChangedNotes,
  RejectedNoteOperations,
  CompletedNoteOperation,
  ChangedNoteDraft,
  ExtractedNoteDraftTags,
  StartedNoteImageUpload,
  PressedNotePost,
]);
export type NotesMessage = typeof NotesMessage.Type;

/** The filter row outlasts its icon while it is narrowing or widening the list. */
const isFiltering = (model: NotesModel): boolean =>
  model.filterTerms.length > 0 || model.scope === "all-books";

export const isNoteFilterOpen = (model: NotesModel): boolean =>
  model.filterOpen || isFiltering(model);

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
  {
    id: "notes.filter",
    title: isNoteFilterOpen(model) ? "Hide note filters" : "Filter notes",
    category: "Notes",
    message: ToggledNoteFilter(),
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
const scrollList = (
  selector: string,
  distance: (item: DOMRect, list: DOMRect) => number,
  behavior: ScrollBehavior = "smooth",
) =>
  afterPaint.pipe(
    Effect.andThen(
      Effect.sync(() => {
        for (const item of document.querySelectorAll(selector)) {
          const list = item.closest(".note-list");
          list?.scrollBy({
            top: distance(item.getBoundingClientRect(), list.getBoundingClientRect()),
            behavior,
          });
        }
      }),
    ),
    Effect.as(CompletedNoteAction()),
  );

export const ScrollToNote = Command.define("ScrollToNote", {
  args: { noteId: Schema.String },
  messages: [CompletedNoteAction],
  execute: ({ noteId }) =>
    scrollList(
      `[data-note="${CSS.escape(noteId)}"]`,
      (note, list) => note.top - list.top - Math.max(0, (list.height - note.height) / 2),
    ),
});

/** Held while the list scrolls to the note, then faded. */
const FlashNote = Command.define("FlashNote", {
  args: { noteId: Schema.String },
  messages: [CompletedNoteAction],
  execute: ({ noteId }) =>
    afterPaint.pipe(
      Effect.andThen(
        Effect.sync(() => {
          const shade = "color-mix(in srgb, var(--color-text) 14%, transparent)";
          for (const note of document.querySelectorAll(`[data-note="${CSS.escape(noteId)}"]`))
            note.animate({ backgroundColor: [shade, shade, "transparent"] }, 1400);
        }),
      ),
      Effect.as(CompletedNoteAction()),
    ),
});

const jumpToNote = (noteId: string) => [ScrollToNote({ noteId }), FlashNote({ noteId })];

const RevealNoteMenu = Command.define("RevealNoteMenu", {
  messages: [CompletedNoteAction],
  execute: scrollList(".note-more .popover", (menu, list) =>
    Math.max(0, menu.bottom + 12 - list.bottom),
  ),
});

/** All of the draft if it fits, and its top if not. At once, since typing stops a smooth scroll. */
const RevealNoteComposer = Command.define("RevealNoteComposer", {
  messages: [CompletedNoteAction],
  execute: scrollList(
    ".note-thread--draft, .note-thread:not(.note-thread--draft) .note-composer",
    (draft, list) => {
      const above = draft.top - 12 - list.top;
      return Math.min(above, Math.max(0, draft.bottom + 12 - list.bottom));
    },
    "instant",
  ),
});

const FocusNoteFilter = Command.define("FocusNoteFilter", {
  messages: [CompletedNoteAction],
  execute: afterPaint.pipe(
    Effect.andThen(
      Effect.sync(() =>
        document.querySelector<HTMLInputElement>(".note-filter-entry input")?.focus(),
      ),
    ),
    Effect.as(CompletedNoteAction()),
  ),
});

const FocusNoteEditor = Command.define("FocusNoteEditor", {
  messages: [CompletedNoteAction],
  execute: noteEditor.focus.pipe(Effect.as(CompletedNoteAction())),
});

/** Leaves whether the draft can be posted, and as what, to the button. */
const PressPostButton = Command.define("PressPostButton", {
  messages: [CompletedNoteAction],
  execute: afterPaint.pipe(
    Effect.andThen(
      Effect.sync(() =>
        document.querySelector<HTMLButtonElement>(".note-composer .primary-button")?.click(),
      ),
    ),
    Effect.as(CompletedNoteAction()),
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
  hiddenNotes: [],
  pendingNoteIds: [],
  failedNoteIds: [],
  peers: [],
  ...emptyComposer,
  focusedNoteId: null,
  composerGeneration: 0,
  noteMenu: null,
  conversationOpen: false,
  dock: { bookLift: 0, keyboard: 0 },
  filterOpen: false,
  scope: "current-book",
  filterTerms: [],
  filterMode: "all",
  filterInput: "",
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
  [...discardDraftUploads(model, ""), RevealNoteComposer()],
];

/** Whoever hid it: a reader is only sent marks that hide the note from them. */
const isHidden = (note: Note): boolean =>
  note.hiddenForClub === true || note.hiddenBy !== undefined;

/** The composer sits on the note it edits or answers. When someone deletes that
 *  note, what the reader wrote goes on as a new note instead of vanishing. */
const releaseLostTarget = (model: NotesModel, notes: readonly Note[]): NotesModel => {
  const { composer } = model;
  if (composer === null || composer.kind === "new") return model;
  const isTarget = (note: Note) => note.id === composer.noteId && note.deletedAt === null;
  const target = model.notes.find(isTarget);
  if (target === undefined || notes.some(isTarget)) return model;
  return model.draft === (composer.kind === "edit" ? noteText(target) : "")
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

const attachHighlight = (model: NotesModel, highlight: Highlight): NotesModel => {
  // Neither an edit nor a reply can carry a highlight, so there the passage
  // joins the text as a quote.
  if (model.composer !== null && model.composer.kind !== "new") {
    const text = model.draft.trimEnd();
    return {
      ...model,
      composerGeneration: model.composerGeneration + 1,
      draft: `${text === "" ? "" : `${text}\n\n`}${blockquote(highlight.quote.exact)}\n\n`,
    };
  }
  const key = anchorKey(highlight.anchor);
  return {
    ...model,
    composer: NEW_NOTE,
    draftHighlights: model.draftHighlights.some(({ anchor }) => anchorKey(anchor) === key)
      ? model.draftHighlights
      : [highlight],
  };
};

export type NotesCommand =
  | ReturnType<typeof EnqueueNoteOperation>
  | ReturnType<typeof UploadNoteImage>
  | ReturnType<typeof ResolveNoteImage>
  | ReturnType<typeof DiscardNoteImage>
  | ReturnType<typeof ScrollToNote>
  | ReturnType<typeof FlashNote>
  | ReturnType<typeof RevealNoteMenu>
  | ReturnType<typeof RevealNoteComposer>
  | ReturnType<typeof FocusNoteFilter>
  | ReturnType<typeof FocusNoteEditor>
  | ReturnType<typeof PressPostButton>;

type NotesUpdate = readonly [NotesModel, readonly NotesCommand[]];

export const updateNotes = (model: NotesModel, message: NotesMessage): NotesUpdate => {
  switch (message._tag) {
    case "CancelledNoteComposer":
      return [clearComposer(model), discardDraftUploads(model, "")];
    case "StartedNoteReply":
      return reopenComposer(model, {
        composer: { kind: "reply", noteId: message.noteId },
        focusedNoteId: message.noteId,
      });
    case "RemovedNoteDraftTag":
      return [{ ...model, draftTags: model.draftTags.filter((tag) => tag !== message.tag) }, []];
    case "ToggledNoteMenu":
      return model.noteMenu?.noteId === message.noteId
        ? [{ ...model, noteMenu: null }, []]
        : [
            { ...model, noteMenu: { noteId: message.noteId, showing: "actions" } },
            [RevealNoteMenu()],
          ];
    case "AskedNoteDelete":
      return [{ ...model, noteMenu: { noteId: message.noteId, showing: "delete" } }, []];
    case "ClosedNoteMenu":
      return [{ ...model, noteMenu: null }, []];
    case "ConfirmedNoteDelete":
      return [
        { ...model, noteMenu: null },
        [EnqueueNoteOperation({ op: removeNoteOp(message.noteId) })],
      ];
    case "ChoseNoteHiding":
      return [
        { ...model, noteMenu: null },
        [
          EnqueueNoteOperation({
            op: hideNoteOp(message.noteId, message.audience, message.hidden),
          }),
        ],
      ];
    case "FollowedNoteReference": {
      const target = model.notes.find((note) => note.seq === message.seq);
      return target === undefined
        ? [model, []]
        : [{ ...model, focusedNoteId: target.id, conversationOpen: true }, jumpToNote(target.id)];
    }
    case "ClosedConversation":
      return [{ ...model, conversationOpen: false }, []];
    case "MeasuredNotesDock": {
      const { bookLift, keyboard } = message;
      if (bookLift === model.dock.bookLift && keyboard === model.dock.keyboard) return [model, []];
      return [{ ...model, dock: { bookLift, keyboard } }, []];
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
    case "ToggledNoteFilter":
      return isNoteFilterOpen(model) && !isFiltering(model)
        ? [{ ...model, filterOpen: false, filterInput: "" }, []]
        : [{ ...model, filterOpen: true }, [FocusNoteFilter()]];
    case "ToggledNoteFilterMode":
      return [{ ...model, filterMode: model.filterMode === "all" ? "any" : "all" }, []];
    case "ClearedNoteFilters":
      return [{ ...model, filterTerms: [] }, []];
    case "StartedNoteEdit": {
      const note = model.notes.find(({ id }) => id === message.noteId);
      if (note === undefined) return [model, []];
      return reopenComposer(model, {
        draft: noteText(note),
        draftTags: note.tags ?? [],
        composer: { kind: "edit", noteId: note.id },
        focusedNoteId: note.id,
        noteMenu: null,
      });
    }
    case "ChangedNoteDraft":
      // The editor's last word can arrive after its draft was posted.
      if (model.composer === null) return [model, []];
      return [{ ...model, draft: message.body, unresolvedImages: message.unresolvedImages }, []];
    case "PressedNotePost":
      return [model, [PressPostButton()]];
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
      return [attachHighlight(model, message.highlight), [FocusNoteEditor(), RevealNoteComposer()]];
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
        { ...model, focusedNoteId: focused?.id ?? null, conversationOpen: focused !== undefined },
        focused ? jumpToNote(focused.id) : [],
      ];
    }
    case "SubmittedNoteOperation":
      return [model, [EnqueueNoteOperation({ op: message.op })]];
    case "SubmittedNoteDraft":
      // The club's notes are still opening, with nowhere to keep this one yet.
      if (model.connectionKey === null) return [model, []];
      return [
        { ...clearComposer(model), focusedNoteId: message.op.noteId },
        [
          EnqueueNoteOperation({ op: message.op }),
          // Images the reader took back out before posting are not kept.
          ...discardDraftUploads(model, opBody(message.op)),
        ],
      ];
    case "ChangedNoteAgentPresence":
      return [{ ...model, peers: message.peers }, []];
    case "ChangedNotes": {
      const { focusedNoteId } = model;
      const shown = message.notes.filter((note) => !isHidden(note));
      const hiddenNotes = message.notes.filter((note) => isHidden(note) && note.deletedAt === null);
      const holdsFocused = (notes: readonly Note[]) => notes.some(({ id }) => id === focusedNoteId);
      return [
        {
          ...releaseLostTarget(model, shown),
          ready: true,
          notes: shown,
          hiddenNotes,
          pendingNoteIds: message.pendingNoteIds,
          failedNoteIds: message.failedNoteIds,
        },
        // The reader's own new note lands wherever its passage puts it.
        focusedNoteId !== null && !holdsFocused(model.notes) && holdsFocused(shown)
          ? [ScrollToNote({ noteId: focusedNoteId })]
          : [],
      ];
    }
    case "ReleasedNoteAgent":
      return [{ ...model, connectionKey: null, peers: [] }, []];
    case "ConnectedNoteAgent":
      return [{ ...model, connectionKey: message.groupId }, []];
    case "CompletedImageAction":
    case "CompletedNoteAction":
    case "CompletedNoteOperation":
    case "RejectedNoteOperations":
      return [model, []];
  }
};

export const makeNotesSubscriptions = <Model>(select: (model: Model) => NotesModel) =>
  Subscription.make<Model, NotesMessage>()((entry) => ({
    noteMenuDismissal: entry(
      { open: Schema.Boolean },
      {
        modelToDependencies: (model) => ({ open: select(model).noteMenu !== null }),
        dependenciesToStream: ({ open }) =>
          open
            ? Stream.merge(
                dialogKeyStream<NotesMessage>(ClosedNoteMenu()),
                pressOutsideModalStream<NotesMessage>(ClosedNoteMenu(), ".note-more"),
              )
            : Stream.empty,
      },
    ),
  }));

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
  readonly viewer: NoteAuthor & { readonly role: GroupRole };
  readonly canWrite: boolean;
  /** Absent when the reader has turned avatars off. */
  readonly avatarFor?: (author: NoteAuthor) => AuthorAvatar;
  /** Book titles for the ids notes carry. */
  readonly bookTitles: ReadonlyMap<string, string>;
  readonly showTags: boolean;
  readonly extractTags: boolean;
  /** On a phone the composer lies under the book rather than in the panel. */
  readonly narrow: boolean;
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
    [h.Class("note-tags")],
    shown.map((tag) =>
      h.span(
        [h.Key(tag), h.Class("note-tag")],
        editable
          ? [
              h.span([h.Class("note-tag-name")], [tag]),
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
                {
                  className: "note-tag-name",
                  title: `Filter by ${tag}`,
                  onClick: AddedNoteFilterTerm({ term: tagTerm(tag) }),
                },
                [tag],
              ),
            ],
      ),
    ),
  );
};

const avatarHtml = <Message>(
  { url, initials, name }: AuthorAvatar,
  h: HtmlBuilder<Message | NotesMessage>,
): Html =>
  h.span(
    [h.Class("note-avatar"), h.Title(name)],
    [
      url === null
        ? h.span([h.AriaHidden(true)], [initials])
        : sessionImageView({ src: url, alt: "" }, h),
    ],
  );

const noteMenuHtml = <Message>(
  { id: noteId, seq }: Note,
  canEdit: boolean,
  canDelete: boolean,
  canWrite: boolean,
  moderates: boolean,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const hide = (audience: HideAudience, text: string) => ({
    text,
    onClick: ChoseNoteHiding({ noteId, audience, hidden: true }),
  });
  return h.div(
    [h.Class("popover")],
    [
      h.span([h.Class("note-seq")], [`Cite as [[${seq}]]`]),
      menuView<Message | NotesMessage>(
        h,
        `Note ${seq}`,
        [
          [
            canEdit ? { text: "Edit", onClick: StartedNoteEdit({ noteId }) } : null,
            canEdit ? null : hide("me", "Hide"),
            canEdit || !moderates ? null : hide("club", "Hide for everyone"),
            canDelete
              ? {
                  text: "Delete note",
                  danger: true,
                  disabled: !canWrite,
                  onClick: AskedNoteDelete({ noteId }),
                }
              : null,
          ],
        ],
        "menu",
      ),
    ],
  );
};

const SYNC_MARKS = {
  pending: { title: "Not yet synced — will send when you reconnect", label: "• syncing" },
  failed: { title: "This couldn't sync, so others can't see it", label: "⚠ unsynced" },
} as const;

type NoteSyncMark = keyof typeof SYNC_MARKS | null;

// A long history re-renders on every keystroke in the filter and on every note
// that arrives. Rows that changed nothing come back as the same VNode, which
// skips both building and diffing them.
const noteRowLazy = createKeyedLazy();
const passageLazy = createKeyedLazy();

/** Its markup follows from these arguments alone, which is what lets the row be
 *  memoized on them. */
const noteRowHtml = <Message>(
  note: Note,
  sync: NoteSyncMark,
  canEdit: boolean,
  canDelete: boolean,
  moderates: boolean,
  menu: "actions" | "delete" | null,
  canWrite: boolean,
  showTags: boolean,
  refs: ReadonlyMap<number, string>,
  imageUrlBase: string,
  inContext: boolean,
  focused: boolean,
  avatarUrl: string | null,
  avatarInitials: string | null,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const { id: noteId, author, createdAt, editedAt } = note;
  const deleted = note.deletedAt !== null;
  const text = noteText(note);
  return h.div(
    [
      h.Key(noteId),
      h.Class(`note${deleted ? " note--deleted" : ""}${inContext ? " note--context" : ""}`),
      h.DataAttribute("note", noteId),
      ...(focused ? [h.AriaCurrent("true")] : []),
    ],
    [
      avatarInitials === null
        ? null
        : avatarHtml({ url: avatarUrl, initials: avatarInitials, name: author.name }, h),
      h.div(
        [h.Class("note-head")],
        [
          h.div(
            [h.Class("note-byline")],
            [
              h.strong([h.Class("truncate")], [author.name]),
              h.time([h.Datetime(createdAt)], [formatNoteTimestamp(createdAt)]),
              editedAt === null || deleted
                ? null
                : h.span([h.Title(formatNoteTimestamp(editedAt))], ["edited"]),
              sync === null
                ? null
                : h.span(
                    [h.Class(`note-sync note-sync--${sync}`), h.Title(SYNC_MARKS[sync].title)],
                    [SYNC_MARKS[sync].label],
                  ),
            ],
          ),
          deleted
            ? null
            : h.div(
                [h.Class("note-actions")],
                [
                  buttonView(
                    h,
                    { className: "note-reply", onClick: StartedNoteReply({ noteId }) },
                    ["Reply"],
                  ),
                  h.div(
                    [h.Class("note-more")],
                    [
                      buttonView(
                        h,
                        {
                          ariaLabel: `More for note ${note.seq}`,
                          onClick: ToggledNoteMenu({ noteId }),
                          attributes: [h.AriaExpanded(menu !== null)],
                        },
                        ["⋯"],
                      ),
                      menu === "actions"
                        ? noteMenuHtml(note, canEdit, canDelete, canWrite, moderates, h)
                        : null,
                      menu === "delete"
                        ? confirmView<Message | NotesMessage>(h, {
                            prompt: "Delete this note?",
                            action: "Delete note",
                            disabled: !canWrite,
                            onConfirm: ConfirmedNoteDelete({ noteId }),
                            onCancel: ClosedNoteMenu(),
                          })
                        : null,
                    ],
                  ),
                ],
              ),
        ],
      ),
      text === ""
        ? null
        : noteBodyView(
            text,
            { refs, onReference: (seq: number) => FollowedNoteReference({ seq }), imageUrlBase },
            h,
          ),
      showTags ? noteTagsHtml(note.tags ?? [], false, h) : null,
    ],
  );
};

const passageHtml = <Message>(
  passage: string,
  highlight: Highlight,
  marked: boolean,
  jumpToHighlight: (highlight: Highlight) => Message,
  h: HtmlBuilder<Message | NotesMessage>,
): Html =>
  buttonView<Message | NotesMessage>(
    h,
    { className: "note-passage", title: "Jump to highlight", onClick: jumpToHighlight(highlight) },
    [
      marked
        ? h.span([h.Class("note-passage-marked")], [h.mark([], [passage])])
        : h.span([h.Class("note-passage-text")], [passage]),
      highlight.anchor.kind === "pdf-text"
        ? h.span([h.Class("note-passage-page")], [`p. ${highlight.anchor.page}`])
        : null,
    ],
  );

/** One note and everything said under it. `place` tells apart the panel and the
 *  sheet, which can show the same conversation at once. */
const conversationRows = <Message>(
  model: NotesModel,
  context: NotesViewContext<Message>,
  { childrenOf }: Conversation,
  contextIds: ReadonlySet<string>,
  place: "panel" | "sheet",
  h: HtmlBuilder<Message | NotesMessage>,
  draft: Html = null,
): ((root: Note) => readonly Html[]) => {
  const { groupRef, viewer, canWrite, avatarFor, showTags } = context;
  const moderates = permits(viewer.role, GroupAction.ModerateNotes);
  const imageUrlBase = `/groups/${groupRef}/images`;
  const pendingIds = new Set(model.pendingNoteIds);
  const failedIds = new Set(model.failedNoteIds);

  const drafting = (kind: "edit" | "reply", { id }: Note): boolean =>
    draft !== null && model.composer?.kind === kind && model.composer.noteId === id;

  const rowView = (note: Note): Html => {
    if (drafting("edit", note)) return draft;
    const avatar = avatarFor?.(note.author) ?? null;
    const isMine = note.author.id === viewer.id;
    return noteRowLazy(`${place}:${note.id}`, noteRowHtml<Message>, [
      note,
      failedIds.has(note.id) ? "failed" : pendingIds.has(note.id) ? "pending" : null,
      isMine,
      isMine || moderates,
      moderates,
      model.noteMenu?.noteId === note.id ? model.noteMenu.showing : null,
      canWrite,
      showTags,
      // Most bodies cite no other note; handing those the shared map would tie
      // every row's memo to every edit anywhere in the club.
      note.body.includes("[[") ? referenceSnippets(model.notes) : NO_REFERENCES,
      imageUrlBase,
      contextIds.has(note.id),
      model.focusedNoteId === note.id,
      avatar?.url ?? null,
      avatar?.initials ?? null,
      h,
    ]);
  };

  const repliesView = (parent: Note, depth: number): readonly Html[] => {
    const content = childrenOf(parent.id).flatMap((child) => [
      rowView(child),
      ...repliesView(child, depth + 1),
    ]);
    if (drafting("reply", parent)) content.push(draft);
    if (content.length === 0) return [];
    return depth <= MAX_INDENT
      ? [h.div([h.Key(`replies:${parent.id}`), h.Class("replies")], content)]
      : content;
  };

  return (root) => [rowView(root), ...repliesView(root, 1)];
};

/** What the open composer writes, and what it is about. */
const composition = (model: NotesModel, sourceId: string) => {
  const { composer } = model;
  if (composer === null) return null;
  const target =
    composer.kind === "new" ? undefined : model.notes.find(({ id }) => id === composer.noteId);
  if (composer.kind === "new" || target === undefined) {
    const [highlight] = model.draftHighlights;
    return {
      name: "New note",
      about: null,
      passage: highlight?.quote.exact ?? "",
      action: "Publish",
      untouched: model.draft === "",
      operation: (body: string, tags: string[]) =>
        // The reader may have moved to another book since choosing the passage.
        addNoteOp(highlight?.sourceId ?? sourceId, body, [...model.draftHighlights], tags),
    };
  }
  const editing = composer.kind === "edit";
  return {
    name: editing ? "Edit note" : `Reply to ${target.author.name}`,
    about: editing ? "Edit" : `Reply to ${target.author.name}`,
    passage: snippetOf(target),
    action: editing ? "Save" : "Reply",
    untouched: model.draft === (editing ? noteText(target) : ""),
    operation: (body: string, tags: string[]) =>
      editing
        ? editOperation(target, body, tags)
        : addReplyOp(target.sourceId, target.id, body, tags),
  };
};

/** Laid out as the note it will become. `apart` from the conversation it belongs to, it says
 *  what it is about. */
const composerView = <Message>(
  model: NotesModel,
  context: NotesViewContext<Message>,
  apart: boolean,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const { sourceId, groupRef, viewer, canWrite, avatarFor, showTags, extractTags } = context;
  const composing = composition(model, sourceId);
  if (composing === null) return null;
  const { name, about, passage, action, untouched, operation } = composing;
  // The editor leaves a hashtag alone while the reader may still be typing
  // it, so one that ends the note is only taken here.
  const { body, tags } = extractTags
    ? processNoteHashtags(model.draft)
    : { body: model.draft, tags: [] };
  const avatar = avatarFor?.(viewer) ?? null;
  const canPost = canWrite && body.trim() !== "" && model.unresolvedImages === 0;
  return h.section(
    [
      h.Key("composer"),
      h.Class("note-composer"),
      h.AriaLabel(name),
      // Words already written are too easily lost to a stray key.
      h.OnKeyDownPreventDefault((key) =>
        key === "Escape" && untouched ? Option.some(CancelledNoteComposer()) : Option.none(),
      ),
    ],
    [
      apart && (about !== null || passage !== "")
        ? h.div(
            [h.Key("about"), h.Class("note-composer-about")],
            [
              about === null ? null : h.span([h.Class("note-composer-target")], [about]),
              h.span(
                [h.Class(about === null ? "note-passage-text truncate" : "truncate")],
                [passage],
              ),
            ],
          )
        : null,
      h.div(
        [h.Key("draft"), h.Class("note-draft")],
        [
          avatar === null ? null : avatarHtml(avatar, h),
          h.div([h.Class("note-byline")], [h.strong([h.Class("truncate")], [viewer.name])]),
          h.div([
            h.Id("note-body"),
            h.Key(`editor:${model.composerGeneration}`),
            h.AriaLabel(name),
            h.OnMount(
              NoteDraftEditor({
                initialBody: model.draft,
                validSeqs: model.notes.map((note) => note.seq),
                groupRef,
                imageUrlBase: `/groups/${groupRef}/images`,
                extractHashtags: extractTags,
              }),
            ),
          ]),
          h.div(
            [h.Class("note-composer-foot")],
            [
              showTags ? noteTagsHtml(model.draftTags, true, h) : null,
              model.unresolvedImages === 0
                ? null
                : h.span(
                    [h.Class("note-composer-status"), h.Role("status")],
                    [
                      model.uploadingImageTokens.length > 0
                        ? "Uploading image"
                        : "Retry or remove the image",
                    ],
                  ),
              buttonView(h, { className: "text-button", onClick: CancelledNoteComposer() }, [
                "Cancel",
              ]),
              buttonView(
                h,
                {
                  className: "primary-button",
                  title: `${action} (⌘↵)`,
                  disabled: !canPost,
                  onClick: SubmittedNoteDraft({
                    op: operation(body, withTags(model.draftTags, tags)),
                  }),
                },
                [action],
              ),
            ],
          ),
        ],
      ),
    ],
  );
};

const filterRowView = <Message>(
  model: NotesModel,
  sources: ReadonlyMap<string, string>,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  // Authors are in the notes themselves; only book titles come from the host.
  const queryContext = {
    sources,
    authors: new Map(model.notes.map(({ author }) => [author.id, author.name] as const)),
  };
  const activeKeys = new Set(model.filterTerms.map(filterTermKey));
  const typed = model.filterInput.trim().toLocaleLowerCase("en-US");
  const needle = typed.replace(/^#/u, "");
  const matching = (typed === "" ? [] : noteFilterSuggestions(model.notes, queryContext)).filter(
    ({ term, label }) =>
      !activeKeys.has(filterTermKey(term)) && label.toLocaleLowerCase("en-US").includes(needle),
  );
  const suggestions = typed.startsWith("#")
    ? matching.filter(({ term }) => term.kind === "tag")
    : matching.slice(0, 12);
  const freeformTag = normalizeTag(model.filterInput);
  const offersNewTag =
    freeformTag !== null && !suggestions.some(({ label }) => label === freeformTag);

  const pressedKey = (key: string): Option.Option<NotesMessage> => {
    if (key === "Escape") return Option.some(ToggledNoteFilter());
    const term = suggestions[0]?.term ?? (freeformTag === null ? undefined : tagTerm(freeformTag));
    return key === "Enter" && term !== undefined
      ? Option.some(AddedNoteFilterTerm({ term }))
      : Option.none();
  };

  const chipView = (term: NoteFilterTerm): Html => {
    const key = filterTermKey(term);
    const label = filterTermLabel(term, queryContext);
    return h.span(
      [h.Key(key), h.Class(term.negated ? "note-filter-chip excluded" : "note-filter-chip")],
      [
        buttonView(h, { title: "Include or exclude", onClick: ToggledNoteFilterTerm({ key }) }, [
          `${term.negated ? "Not " : ""}${label}`,
        ]),
        buttonView(
          h,
          { ariaLabel: `Remove ${label} filter`, onClick: RemovedNoteFilterTerm({ key }) },
          ["×"],
        ),
      ],
    );
  };

  return h.div(
    [h.Key("filter"), h.Class("note-filter")],
    [
      h.div(
        [h.Class("note-scope"), h.Role("group"), h.AriaLabel("Notes scope")],
        (
          [
            ["current-book", "This book"],
            ["all-books", "All books"],
          ] as const
        ).map(([scope, label]) =>
          buttonView(
            h,
            {
              onClick: ChangedNotesScope({ scope }),
              attributes: [h.AriaPressed(String(model.scope === scope))],
            },
            [label],
          ),
        ),
      ),
      h.div(
        [h.Class("note-filter-entry")],
        [
          h.input([
            h.Value(model.filterInput),
            h.Placeholder("Filter"),
            h.AriaLabel("Filter notes"),
            h.OnInput((value) => ChangedNoteFilterInput({ value })),
            h.OnKeyDownPreventDefault(pressedKey),
          ]),
          suggestions.length === 0 && !offersNewTag
            ? null
            : h.div(
                [h.Class("popover note-filter-suggestions")],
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
                  freeformTag === null || !offersNewTag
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
              ),
        ],
      ),
      model.filterTerms.length === 0
        ? null
        : h.div(
            [h.Class("note-filter-terms")],
            [
              ...model.filterTerms.map(chipView),
              model.filterTerms.filter((term) => !term.negated).length > 1
                ? buttonView(h, { onClick: ToggledNoteFilterMode() }, [`Match ${model.filterMode}`])
                : null,
              buttonView(h, { onClick: ClearedNoteFilters() }, ["Clear"]),
            ],
          ),
    ],
  );
};

export const notesView = <Message>(
  model: NotesModel,
  context: NotesViewContext<Message>,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const { sourceId, jumpToHighlight, bookTitles } = context;
  const allBooks = model.scope === "all-books";
  const { conversation, contextIds } = filterConversation(model.notes, allBooks ? null : sourceId, {
    terms: model.filterTerms,
    mode: model.filterMode,
  });
  const { composer } = model;
  const draftsNew = composer?.kind === "new";
  // A filter can hide the note being edited or answered, but not the words being written.
  const apart = composer !== null && !draftsNew && !conversation.byId.has(composer.noteId);
  const draft = context.narrow ? null : composerView(model, context, apart, h);
  const rowsOf = conversationRows(model, context, conversation, contextIds, "panel", h, draft);

  const threadView = (root: Note): Html => {
    const [highlight] = root.highlights;
    return h.li(
      [h.Key(root.id), h.Class("note-thread")],
      [
        allBooks
          ? buttonView(
              h,
              {
                className: "note-book-property",
                title: "Filter by book",
                onClick: AddedNoteFilterTerm({ term: bookTerm(root.sourceId) }),
              },
              [bookTitles.get(root.sourceId) ?? UNTITLED_BOOK],
            )
          : null,
        highlight === undefined
          ? null
          : passageLazy(root.id, passageHtml<Message>, [
              notePassage(root),
              highlight,
              root.tags?.includes(HIGHLIGHT_TAG) ?? false,
              jumpToHighlight,
              h,
            ]),
        ...rowsOf(root),
      ],
    );
  };

  const draftThreadView = (): Html => {
    const [highlight] = model.draftHighlights;
    return h.li(
      [h.Key("draft"), h.Class("note-thread note-thread--draft")],
      [
        draftsNew && highlight !== undefined
          ? passageHtml<Message>(highlight.quote.exact, highlight, false, jumpToHighlight, h)
          : null,
        draft,
      ],
    );
  };

  const threads: { highlights: readonly Highlight[]; view: () => Html }[] = (
    model.ready ? conversation.roots : []
  ).map((root) => ({ highlights: root.highlights, view: () => threadView(root) }));
  if (draft !== null && (draftsNew || apart))
    threads.push({
      // Where it will land, when that is in the book these notes are about.
      highlights: model.draftHighlights.filter((highlight) => highlight.sourceId === sourceId),
      view: draftThreadView,
    });

  return h.aside(
    [h.Class("note-panel"), h.AriaLabel("Notes")],
    [
      isNoteFilterOpen(model) ? filterRowView(model, bookTitles, h) : null,
      h.div(
        [h.Key("list"), h.Class("note-list")],
        [
          model.ready ? null : loadingView(h, "loading--note-panel"),
          threads.length > 0
            ? h.ul(
                [h.Key("threads")],
                (allBooks ? threads : inBookOrder(threads)).map(({ view }) => view()),
              )
            : null,
          model.ready && threads.length === 0
            ? h.p(
                [h.Class("empty")],
                [model.filterTerms.length > 0 ? "No notes match these filters." : "No notes"],
              )
            : null,
        ],
      ),
    ],
  );
};

/** The conversation around the focused note, and those before and after it. */
const openConversation = (model: NotesModel, sourceId: string) => {
  const conversation = buildConversation(model.notes.filter((note) => note.sourceId === sourceId));
  const places = inBookOrder(conversation.roots).filter(({ highlights }) => highlights.length > 0);
  let root = model.focusedNoteId === null ? undefined : conversation.byId.get(model.focusedNoteId);
  while (root?.parent && conversation.byId.has(root.parent))
    root = conversation.byId.get(root.parent);
  if (root === undefined) return null;
  const at = places.indexOf(root);
  return {
    conversation,
    root,
    previous: places[at - 1],
    next: at === -1 ? undefined : places[at + 1],
  };
};

const conversationSheetView = <Message>(
  model: NotesModel,
  context: NotesViewContext<Message>,
  open: NonNullable<ReturnType<typeof openConversation>>,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const { conversation, root, previous, next } = open;
  const step = (label: string, glyph: string, target: Note | undefined): Html =>
    buttonView(
      h,
      {
        ariaLabel: label,
        disabled: target === undefined,
        onClick: FollowedNoteReference({ seq: target?.seq ?? root.seq }),
      },
      [glyph],
    );
  const rows = conversationRows(model, context, conversation, new Set(), "sheet", h)(root);
  const count = conversationSize(root, conversation);
  return h.section(
    [h.Key("conversation"), h.Class("note-sheet"), h.AriaLabel("Conversation")],
    [
      h.div(
        [h.Class("note-sheet-head")],
        [
          h.strong([], [count === 1 ? "1 note" : `${count} notes`]),
          step("Previous passage", "‹", previous),
          step("Next passage", "›", next),
          buttonView(h, { ariaLabel: "Close conversation", onClick: ClosedConversation() }, ["✕"]),
        ],
      ),
      h.div([h.Key(root.id), h.Class("note-list")], rows),
    ],
  );
};

const conversationSize = (note: Note, conversation: Conversation): number =>
  conversation
    .childrenOf(note.id)
    .reduce((size, reply) => size + conversationSize(reply, conversation), 1);

/** What lies over the bottom of the book on a phone: the composer, or else the
 *  conversation of the highlight the reader tapped. */
export const notesDockView = <Message>(
  model: NotesModel,
  context: NotesViewContext<Message>,
  bookShown: boolean,
  h: HtmlBuilder<Message | NotesMessage>,
): Html => {
  const { composer } = model;
  const open =
    composer === null && bookShown && model.conversationOpen
      ? openConversation(model, context.sourceId)
      : null;
  if (composer === null && open === null) return null;
  const about =
    composer === null || composer.kind === "new"
      ? undefined
      : model.notes.find(({ id }) => id === composer.noteId);
  const highlight =
    open?.root.highlights[0] ??
    (about === undefined
      ? model.draftHighlights[0]
      : effectiveHighlight(about, new Map(model.notes.map((note) => [note.id, note])))) ??
    null;
  return h.div(
    [h.Key("dock"), h.Class("notes-dock")],
    [
      h.div(
        [h.Class("notes-dock-body"), h.Style({ bottom: `${model.dock.keyboard}px` })],
        [
          // Its own element, so a new passage is followed without the editor being rebuilt.
          h.span(
            [
              h.Key(`passage:${highlight?.id ?? ""}`),
              h.OnMount(KeepPassageInSight({ anchor: highlight?.anchor ?? null })),
            ],
            [],
          ),
          open === null
            ? composerView(model, context, true, h)
            : conversationSheetView(model, context, open, h),
        ],
      ),
    ],
  );
};

/** What the viewer no longer sees among the club's notes, each with a way back. */
export const hiddenNotesView = <Message>(
  { hiddenNotes }: NotesModel,
  { groupRef, bookTitles }: { groupRef: string; bookTitles: ReadonlyMap<string, string> },
  h: HtmlBuilder<Message | NotesMessage>,
): Html =>
  hiddenNotes.length === 0
    ? h.p([h.Class("club-empty")], ["No hidden notes"])
    : h.ul(
        [h.Class("club-rows")],
        hiddenNotes.map((note) => {
          const passage = notePassage(note);
          const text = noteText(note);
          const audience = note.hiddenForClub ? "club" : "me";
          const title = bookTitles.get(note.sourceId) ?? UNTITLED_BOOK;
          return h.li(
            [h.Key(note.id), h.Class("hidden-note")],
            [
              h.div(
                [h.Class("hidden-note-head")],
                [
                  h.div(
                    [h.Class("group-image-info")],
                    [
                      h.span([h.Class("club-row-name")], [note.author.name]),
                      h.span(
                        [h.Class("club-row-detail truncate")],
                        [`${title} · ${formatNoteTimestamp(note.createdAt)}`],
                      ),
                    ],
                  ),
                  buttonView(
                    h,
                    {
                      className: "text-button",
                      onClick: ChoseNoteHiding({ noteId: note.id, audience, hidden: false }),
                    },
                    [audience === "club" ? "Unhide for everyone" : "Unhide"],
                  ),
                ],
              ),
              passage === "" ? null : h.p([h.Class("hidden-note-passage")], [passage]),
              text === ""
                ? null
                : noteBodyView(
                    text,
                    {
                      refs: NO_REFERENCES,
                      onReference: (seq: number) => FollowedNoteReference({ seq }),
                      imageUrlBase: `/groups/${groupRef}/images`,
                    },
                    h,
                  ),
            ],
          );
        }),
      );
