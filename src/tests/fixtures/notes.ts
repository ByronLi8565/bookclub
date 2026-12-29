import * as Effect from "effect/Effect";
import type { NotePersistence } from "../../client/logic/notes/noteStore.ts";
import type { StoredNotes } from "../../client/logic/notes/notesCache.ts";
import { emptyNoteState, type NoteState } from "../../shared/notes/noteState.ts";
import type { NoteChanges } from "../../shared/notes/noteSync.ts";
import type { Highlight, Note, NoteOp } from "../../shared/types/notes.ts";

export const makeNote = (over: Partial<Note> = {}): Note => ({
  id: "id",
  seq: 1,
  sourceId: "book",
  author: { id: "u-local", name: "local" },
  parent: null,
  body: "",
  highlights: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  editedAt: null,
  deletedAt: null,
  version: 1,
  ...over,
});

export const makeHighlight = (over: Partial<Highlight> = {}): Highlight => ({
  id: "highlight-1",
  sourceId: "source-1",
  anchor: { kind: "epub-cfi", value: "epubcfi(/6/2)" },
  quote: { type: "TextQuoteSelector", exact: "passage", prefix: "", suffix: "" },
  createdAt: "2026-08-15T00:00:00.000Z",
  ...over,
});

export const addOp = (
  opId: string,
  noteId: string,
  body: string,
  createdAt = "2026-01-01T00:00:00.000Z",
): Extract<NoteOp, { kind: "add" }> => ({
  opId,
  kind: "add",
  noteId,
  sourceId: "src",
  body,
  highlights: [],
  createdAt,
});

/** The server's whole history at `rev`, as a reader with no copy receives it. */
export const everything = (state: NoteState, rev = 1): NoteChanges => ({
  epoch: "history-1",
  baseRev: null,
  rev,
  notes: state.notes,
  removedIds: [],
  appliedOpIds: state.appliedOpIds ?? [],
  nextSeq: state.nextSeq,
});

export const makeStored = (userId: string, over: Partial<StoredNotes> = {}): StoredNotes => ({
  userId,
  snapshot: emptyNoteState(),
  pendingOps: [],
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

/** A device's disk, keeping every record saved to it and loading the latest. */
export const memoryDisk = (
  ...saved: StoredNotes[]
): NotePersistence & { readonly saved: StoredNotes[] } => ({
  saved,
  load: () => Effect.sync(() => saved.at(-1) ?? null),
  save: (_groupId, value) => Effect.sync(() => void saved.push(value)),
});
