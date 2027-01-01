import * as Schema from "effect/Schema";
import { GroupAction, permits } from "../groupPermissions.ts";
import type { GroupRole } from "../types/groups.ts";
import { Note } from "../types/notes.ts";
import { APPLIED_OP_RING, type NoteState } from "./noteState.ts";

/**
 * Where a copy of a club's notes stands. `rev` counts the server's commits;
 * `epoch` names one unbroken history of them, and changes whenever the history
 * is replaced wholesale (a club cleared, a backup restored), so a revision
 * number is never compared across two different histories.
 */
export const NoteCursor = Schema.Struct({ epoch: Schema.String, rev: Schema.Number });
export interface NoteCursor extends Schema.Schema.Type<typeof NoteCursor> {}

/**
 * The notes that changed between two revisions, each in its state at `rev`.
 * `baseRev` null means the changes are the whole history, replacing whatever
 * the reader held. Because every note carries its latest state, changes from
 * `baseRev` also bring any copy between `baseRev` and `rev` up to `rev`.
 */
export const NoteChanges = Schema.Struct({
  epoch: Schema.String,
  baseRev: Schema.NullOr(Schema.Number),
  rev: Schema.Number,
  notes: Schema.mutable(Schema.Array(Note)),
  removedIds: Schema.mutable(Schema.Array(Schema.String)),
  appliedOpIds: Schema.mutable(Schema.Array(Schema.String)),
  nextSeq: Schema.Number,
});
export interface NoteChanges extends Schema.Schema.Type<typeof NoteChanges> {}

/** Moderators are sent notes that others are not, so theirs is a history of its
 *  own: a reader whose role changes starts over instead of keeping the old view. */
export const epochSeenBy = (epoch: string, role: GroupRole): string =>
  permits(role, GroupAction.ModerateNotes) ? `${epoch}:moderator` : epoch;

/**
 * `changes` as one reader may see them. A note hidden for the club arrives as
 * removed by everyone but its author and the moderators, who can bring it back.
 */
export function changesSeenBy(
  changes: NoteChanges,
  reader: { readonly id: string; readonly role: GroupRole },
): NoteChanges {
  const seesHidden = permits(reader.role, GroupAction.ModerateNotes);
  const withheld = changes.notes.filter(
    (note) => note.hiddenForClub && note.author.id !== reader.id && !seesHidden,
  );
  return {
    ...changes,
    epoch: epochSeenBy(changes.epoch, reader.role),
    notes: changes.notes
      .filter((note) => !withheld.includes(note))
      .map((note) => noteSeenBy(note, reader.id)),
    removedIds: [...changes.removedIds, ...withheld.map((note) => note.id)],
  };
}

function noteSeenBy(note: Note, readerId: string): Note {
  if (!note.hiddenBy && !note.hiddenForClub) return note;
  const { hiddenBy, hiddenForClub, ...rest } = note;
  let seen: Note = rest;
  if (note.author.id === readerId) return seen;
  if (hiddenBy?.includes(readerId)) seen = { ...seen, hiddenBy: [readerId] };
  if (hiddenForClub) seen = { ...seen, hiddenForClub: true };
  return seen;
}

/** The socket frame that carries a commit's changes to every reader. */
export const NOTES_CHANGED = "notes";

/** The notes `after` holds that `before` did not hold as the same object, and
 *  the ids it dropped. Note folds return untouched notes as they were, so
 *  identity is exactly "unchanged". */
export interface NotesDiff {
  readonly changed: Note[];
  readonly removedIds: string[];
}

export function diffNotes(before: readonly Note[], after: readonly Note[]): NotesDiff {
  const previous = new Map(before.map((note) => [note.id, note]));
  const changed = after.filter((note) => previous.get(note.id) !== note);
  const kept = new Set(after.map((note) => note.id));
  const removedIds = before.filter((note) => !kept.has(note.id)).map((note) => note.id);
  return { changed, removedIds };
}

/** What a reader's copy does with changes that arrive. */
export type NoteChangesOutcome =
  | { readonly kind: "applied"; readonly state: NoteState; readonly cursor: NoteCursor }
  | { readonly kind: "stale" }
  | { readonly kind: "gap" };

/**
 * Folds `changes` into a reader's copy. Changes this copy already has are
 * stale; changes that start after it leave a gap only a resync can close.
 */
export function applyNoteChanges(
  state: NoteState,
  cursor: NoteCursor | null,
  changes: NoteChanges,
): NoteChangesOutcome {
  const sameHistory = cursor !== null && cursor.epoch === changes.epoch;
  if (sameHistory && changes.rev <= cursor.rev) return { kind: "stale" };
  const next = { epoch: changes.epoch, rev: changes.rev };
  if (changes.baseRev === null) {
    return {
      kind: "applied",
      cursor: next,
      state: {
        notes: changes.notes.toSorted((a, b) => a.seq - b.seq),
        nextSeq: changes.nextSeq,
        appliedOpIds: changes.appliedOpIds.slice(-APPLIED_OP_RING),
      },
    };
  }
  if (!sameHistory || changes.baseRev > cursor.rev) return { kind: "gap" };
  const removed = new Set(changes.removedIds);
  const incoming = new Map(changes.notes.map((note) => [note.id, note]));
  const notes = state.notes
    .filter((note) => !removed.has(note.id))
    .map((note) => {
      const replacement = incoming.get(note.id);
      if (replacement === undefined) return note;
      incoming.delete(note.id);
      return replacement;
    });
  const known = new Set(state.appliedOpIds ?? []);
  const appliedOpIds = [
    ...(state.appliedOpIds ?? []),
    ...changes.appliedOpIds.filter((id) => !known.has(id)),
  ].slice(-APPLIED_OP_RING);
  return {
    kind: "applied",
    cursor: next,
    state: {
      // A note that was hidden comes back among older ones, not after them.
      notes: [...notes, ...incoming.values()].toSorted((a, b) => a.seq - b.seq),
      nextSeq: changes.nextSeq,
      appliedOpIds,
    },
  };
}
