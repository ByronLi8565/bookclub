import * as Effect from "effect/Effect";
import type { ApplyOpsResult, Note, NoteOp } from "../../../shared/types/notes.ts";
import {
  applyOperations,
  emptyNoteState,
  type ApplyContext,
  type NoteState,
} from "../../../shared/notes/noteState.ts";
import {
  applyNoteChanges,
  type NoteChanges,
  type NoteCursor,
} from "../../../shared/notes/noteSync.ts";
import { loadNotes, saveNotes } from "./notesCache.ts";

export interface NoteView {
  readonly notes: readonly Note[];
  readonly pendingNoteIds: readonly string[];
  readonly failedNoteIds: readonly string[];
}

interface HeldNotes {
  readonly snapshot: NoteState;
  /** Where `snapshot` stands in the server's history; null until it has one. */
  readonly cursor: NoteCursor | null;
  readonly pendingOps: NoteOp[];
  /** Notes the server refused, as the ops that write them. They exist nowhere
   *  else, so they are kept until the reader deletes the note. A refused edit
   *  is kept the same way, as a note of its own. */
  readonly failedOps: NoteOp[];
}

type EditOp = Extract<NoteOp, { kind: "edit" }>;

const noteIds = (ops: readonly NoteOp[]): string[] => [...new Set(ops.map((op) => op.noteId))];

const isRefusedNote = (failedOps: readonly NoteOp[], noteId: string): boolean =>
  failedOps.some((op) => op.noteId === noteId);

/** The server never held a refused note, so later ops on it are settled here. */
const amendRefusedNote = (failedOps: NoteOp[], op: NoteOp): NoteOp[] =>
  op.kind === "remove"
    ? failedOps.filter((failed) => failed.noteId !== op.noteId)
    : [...failedOps, op];

/** Keeps the text of an edit the server will not take as an unsynced note. */
function keepLostEdit(failedOps: NoteOp[], edit: EditOp, held: NoteState): NoteOp[] {
  const copied = { ...edit, noteId: `${edit.noteId}:edit` };
  if (isRefusedNote(failedOps, copied.noteId)) return [...failedOps, copied];
  const original = held.notes.find((note) => note.id === edit.noteId);
  if (original === undefined) return failedOps;
  const { sourceId, parent, highlights, tags = [], createdAt } = original;
  const { noteId, opId, body } = copied;
  const copy = { opId, noteId, sourceId, body, tags, createdAt };
  return [
    ...failedOps,
    parent === null ? { ...copy, kind: "add", highlights } : { ...copy, kind: "reply", parent },
    copied,
  ];
}

const isEditable = (state: NoteState, noteId: string): boolean =>
  state.notes.some((note) => note.id === noteId && note.deletedAt === null);

/** Moves each pending op the server has answered out of the queue. */
function settleOps(
  { pendingOps, failedOps, snapshot }: HeldNotes,
  applied: ReadonlySet<string>,
  isRefused: (op: NoteOp) => boolean,
): Pick<HeldNotes, "pendingOps" | "failedOps"> {
  let pending: NoteOp[] = [];
  let failed = failedOps;
  for (const op of pendingOps) {
    if (isRefusedNote(failed, op.noteId)) {
      failed = amendRefusedNote(failed, op);
    } else if (applied.has(op.opId)) {
      // The broadcast of a removal can land before the refusal of the add it
      // followed, and must not leave that add behind to come back.
      if (op.kind === "remove") pending = pending.filter((other) => other.noteId !== op.noteId);
    } else if (!isRefused(op)) {
      pending.push(op);
    } else if (op.kind === "edit") {
      failed = keepLostEdit(failed, op, snapshot);
    } else if (op.kind === "add" || op.kind === "reply") {
      failed = [...failed, op];
    }
  }
  return { pendingOps: pending, failedOps: failed };
}

const withRefusedNotes = ({ snapshot, failedOps }: HeldNotes, context: ApplyContext): NoteState =>
  failedOps.reduce((state, op) => {
    const replayed = applyOperations(state, [op], context);
    if (op.kind !== "reply" || replayed.rejectedOps.length === 0) return replayed.state;
    // A reply is refused because its parent is gone; it shows without one.
    return applyOperations(state, [{ ...op, kind: "add", highlights: [] }], context).state;
  }, snapshot);

// Each save clones the club's whole history. The server's answers can always
// be fetched again, and an op it has already applied is safe to send twice, so
// only what the reader writes is saved at once.
const SERVER_COPY_SAVE_DELAY_MS = 1000;

/** One reader's notes in one club: the server's copy, and what it has yet to
 *  take. Pending ops leave only once the server has answered them. */
export class NoteStore {
  private queuedSave: ReturnType<typeof setTimeout> | undefined;
  /** Every op this store has held, so a save can tell one it has settled from
   *  one another tab wrote. */
  private readonly ownOpIds: Set<string>;

  private constructor(
    private readonly groupId: string,
    private readonly context: ApplyContext,
    private readonly onChange: (view: NoteView) => void,
    private held: HeldNotes,
  ) {
    this.ownOpIds = new Set([...held.pendingOps, ...held.failedOps].map((op) => op.opId));
    this.publish();
  }

  static open(
    groupId: string,
    context: ApplyContext,
    onChange: (view: NoteView) => void,
  ): Effect.Effect<NoteStore> {
    return Effect.map(
      loadNotes(groupId, context.author.id),
      (stored) =>
        new NoteStore(groupId, context, onChange, {
          snapshot: stored?.snapshot ?? emptyNoteState(),
          cursor: stored?.cursor ?? null,
          pendingOps: stored?.pendingOps ?? [],
          failedOps: stored?.failedOps ?? [],
        }),
    );
  }

  get pending(): NoteOp[] {
    return this.held.pendingOps;
  }

  get cursor(): NoteCursor | null {
    return this.held.cursor;
  }

  enqueue(op: NoteOp): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.ownOpIds.add(op.opId);
      const { pendingOps, failedOps } = this.held;
      this.held = isRefusedNote(failedOps, op.noteId)
        ? { ...this.held, failedOps: amendRefusedNote(failedOps, op) }
        : { ...this.held, pendingOps: [...pendingOps, op] };
      this.publish();
      return this.save();
    });
  }

  /** Folds in changes from the server. False when some before them were missed,
   *  which only a resync from `cursor` can make up. */
  ingest(changes: NoteChanges): boolean {
    const { snapshot, cursor } = this.held;
    const outcome = applyNoteChanges(snapshot, cursor, changes);
    if (outcome.kind !== "applied") return outcome.kind === "stale";
    // The server will refuse edits to a note that is now deleted, but by then
    // no copy says what they were edits of.
    const isStranded = (op: NoteOp): boolean =>
      op.kind === "edit" &&
      isEditable(snapshot, op.noteId) &&
      !isEditable(outcome.state, op.noteId);
    this.replace({
      snapshot: outcome.state,
      cursor: outcome.cursor,
      ...settleOps(this.held, new Set(changes.appliedOpIds), isStranded),
    });
    return true;
  }

  settle({ appliedOpIds, rejectedOps }: ApplyOpsResult): void {
    const rejected = new Set(rejectedOps.map((op) => op.opId));
    this.replace({
      ...this.held,
      ...settleOps(this.held, new Set(appliedOpIds), (op) => rejected.has(op.opId)),
    });
  }

  /** Saves what is still queued now: left to its timer, it could land on top of
   *  the record of the store that replaces this one. */
  release(): Effect.Effect<void> {
    return Effect.suspend(() => (this.queuedSave === undefined ? Effect.void : this.save()));
  }

  private replace(held: HeldNotes): void {
    this.held = held;
    this.publish();
    this.queuedSave ??= setTimeout(() => Effect.runFork(this.save()), SERVER_COPY_SAVE_DELAY_MS);
  }

  private save(): Effect.Effect<void> {
    clearTimeout(this.queuedSave);
    this.queuedSave = undefined;
    return saveNotes(
      this.groupId,
      { userId: this.context.author.id, ...this.held, updatedAt: new Date().toISOString() },
      this.ownOpIds,
    );
  }

  private publish(): void {
    const { pendingOps, failedOps } = this.held;
    const { state } = applyOperations(
      withRefusedNotes(this.held, this.context),
      pendingOps,
      this.context,
    );
    this.onChange({
      notes: state.notes,
      pendingNoteIds: noteIds(pendingOps),
      failedNoteIds: noteIds(failedOps),
    });
  }
}
