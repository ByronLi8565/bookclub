import * as Schema from "effect/Schema";
import {
  Note,
  NoteRejectionReason,
  type ApplyOpsResult,
  type NoteAuthor,
  type NoteOp,
  type RejectedOp,
} from "../types/notes.ts";
import { GroupAction, permits } from "../groupPermissions.ts";
import { extractReferences } from "../references.ts";
import type { GroupRole } from "../types/groups.ts";
import { isReservedTag, normalizeTags } from "./tags.ts";

export const NoteState = Schema.Struct({
  notes: Schema.mutable(Schema.Array(Note)),
  nextSeq: Schema.Number,
  // R2 cleanup is retried with the originating local-first operation if the
  // object store is temporarily unavailable.
  pendingImageDeletes: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  // Defense in depth for replays. The checks on note ids and edit times are what
  // keep a replay harmless, so forgetting old ids loses nothing.
  appliedOpIds: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
});
export interface NoteState extends Schema.Schema.Type<typeof NoteState> {}

export const APPLIED_OP_RING = 2000;

export function emptyNoteState(): NoteState {
  return { notes: [], nextSeq: 1, appliedOpIds: [] };
}

/** The note itself when its tags end up as they were, since a commit sends
 *  only the notes that are no longer the same object. */
function retagNote(note: Note, add: readonly string[], remove: readonly string[]): Note {
  const additions = normalizeTags(add).filter((tag) => !isReservedTag(tag));
  const removals = new Set(normalizeTags(remove).filter((tag) => !isReservedTag(tag)));
  const current = normalizeTags(note.tags ?? []);
  const next = normalizeTags([...current.filter((tag) => !removals.has(tag)), ...additions]);
  if (current.length === next.length && current.every((tag, index) => tag === next[index])) {
    return note;
  }
  const { tags: _tags, ...untagged } = note;
  return next.length > 0 ? { ...untagged, tags: next } : untagged;
}

const replaceNote = (state: NoteState, next: Note): NoteState => ({
  ...state,
  notes: state.notes.map((note) => (note.id === next.id ? next : note)),
});

function removeNote(state: NoteState, target: Note, now: string): NoteState {
  const isNeeded = state.notes.some(
    (note) =>
      note.parent === target.id ||
      (note.id !== target.id && extractReferences(note.body).includes(target.seq)),
  );
  if (!isNeeded) return { ...state, notes: state.notes.filter((note) => note.id !== target.id) };
  return replaceNote(state, {
    ...target,
    // Without the time: this runs in the server's zone, and each
    // reader's client words it from `deletedAt` in their own.
    body: "*This note was deleted*",
    highlights: [],
    editedAt: now,
    deletedAt: now,
    version: target.version + 1,
  });
}

export function removeSourceNotes(state: NoteState, sourceId: string): NoteState {
  return { ...state, notes: state.notes.filter((note) => note.sourceId !== sourceId) };
}

function appendNote(
  state: NoteState,
  op: Extract<NoteOp, { kind: "add" | "reply" }>,
  author: NoteAuthor,
): NoteState {
  const note: Note = {
    id: op.noteId,
    seq: state.nextSeq,
    sourceId: op.sourceId,
    author,
    parent: op.kind === "reply" ? op.parent : null,
    body: op.body,
    highlights: op.kind === "add" ? op.highlights : [],
    createdAt: op.createdAt,
    editedAt: null,
    deletedAt: null,
    version: 1,
  };
  // Only carry the field when there's something to say, so untagged notes
  // stay byte-for-byte identical to their pre-tags shape.
  const tags = normalizeTags(op.tags ?? []);
  return {
    ...state,
    notes: [...state.notes, tags.length > 0 ? { ...note, tags } : note],
    nextSeq: state.nextSeq + 1,
  };
}

function hideNote(
  { hiddenBy = [], hiddenForClub = false, ...rest }: Note,
  readerId: string,
  { audience, hidden }: Extract<NoteOp, { kind: "hide" }>,
): Note {
  const readers = hiddenBy.filter((id) => id !== readerId);
  if (audience === "me" && hidden) readers.push(readerId);
  const fromClub = audience === "club" ? hidden : hiddenForClub;
  let note: Note = rest;
  if (readers.length > 0) note = { ...note, hiddenBy: readers };
  if (fromClub) note = { ...note, hiddenForClub: true };
  return note;
}

export interface ApplyContext {
  author: NoteAuthor;
  role: GroupRole;
}

/** The next state, or why the op was refused. The same state back means it was
 *  idempotent or superseded: the client prunes it and nothing changes. */
type OpOutcome = NoteState | RejectedOp["reason"];

function applyOp(state: NoteState, op: NoteOp, { author, role }: ApplyContext): OpOutcome {
  // Hiding a note writes nothing anyone else reads, so visitors may too.
  if (op.kind !== "hide" && !permits(role, GroupAction.CreateNote)) {
    return NoteRejectionReason.Forbidden;
  }
  const moderates = permits(role, GroupAction.ModerateNotes);
  const note = state.notes.find((candidate) => candidate.id === op.noteId);
  const isAuthor = note?.author.id === author.id;
  switch (op.kind) {
    case "add":
    case "reply":
      // Structural idempotency: a stable client-generated id means a replayed
      // add is recognised and skipped, so retries never duplicate a note and
      // never consume a fresh seq.
      if (note) return state;
      // A reply can be authored offline against a parent that was hard-deleted
      // meanwhile; landing it would leave a thread pointing at nothing.
      if (op.kind === "reply" && !state.notes.some(({ id }) => id === op.parent)) {
        return NoteRejectionReason.Gone;
      }
      return appendNote(state, op, author);
    case "edit": {
      if (!note || note.deletedAt !== null) return NoteRejectionReason.Gone;
      if (!isAuthor) return NoteRejectionReason.Forbidden;
      // Last-write-wins: an edit older than the note's current revision is
      // silently superseded (a no-op to prune), never an error.
      if (op.at <= (note.editedAt ?? note.createdAt)) return state;
      const edited = { ...note, body: op.body, editedAt: op.at, version: note.version + 1 };
      return replaceNote(state, retagNote(edited, op.addTags ?? [], op.removeTags ?? []));
    }
    case "update-tags": {
      if (!note || note.deletedAt !== null) return NoteRejectionReason.Gone;
      if (!isAuthor) return NoteRejectionReason.Forbidden;
      const retagged = retagNote(note, op.add, op.remove);
      return retagged === note
        ? state
        : replaceNote(state, { ...retagged, version: note.version + 1 });
    }
    case "remove":
      if (!note) return state; // already gone
      return isAuthor || moderates ? removeNote(state, note, op.at) : NoteRejectionReason.Forbidden;
    case "rebind": {
      if (!note?.highlights.some(({ id }) => id === op.highlightId)) return state;
      if (!isAuthor && !moderates) return NoteRejectionReason.Forbidden;
      const highlights = note.highlights.map((highlight) =>
        highlight.id === op.highlightId ? { ...highlight, anchor: op.anchor } : highlight,
      );
      return replaceNote(state, { ...note, highlights });
    }
    case "hide":
      if (!note) return state;
      if (isAuthor || (op.audience === "club" && !permits(role, GroupAction.HideNoteForClub))) {
        return NoteRejectionReason.Forbidden;
      }
      return replaceNote(state, hideNote(note, author.id, op));
  }
}

// Folds ops into state in order. Ops already applied, or that come to nothing,
// count as applied so the client prunes them; only real refusals are rejected.
export function applyOperations(
  state: NoteState,
  ops: readonly NoteOp[],
  ctx: ApplyContext,
): { state: NoteState } & ApplyOpsResult {
  let next = state;
  const knownOpIds = new Set(state.appliedOpIds ?? []);
  const appliedOpIds: string[] = [];
  const rejectedOps: RejectedOp[] = [];

  for (const op of ops) {
    if (knownOpIds.has(op.opId)) {
      appliedOpIds.push(op.opId);
      continue;
    }
    const outcome = applyOp(next, op, ctx);
    if (typeof outcome === "string") {
      rejectedOps.push({ opId: op.opId, reason: outcome });
      continue;
    }
    next = outcome;
    knownOpIds.add(op.opId);
    appliedOpIds.push(op.opId);
  }

  return {
    state: { ...next, appliedOpIds: [...knownOpIds].slice(-APPLIED_OP_RING) },
    appliedOpIds,
    rejectedOps,
  };
}
