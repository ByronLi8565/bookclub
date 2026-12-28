import * as Effect from "effect/Effect";
import type { ApplyOpsResult, Note, NoteAuthor, NoteOp } from "../../../shared/types/notes.ts";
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
import { deletedNoteBody } from "./format.ts";
import { loadNotes, saveNotes, type StoredNotes } from "./notesCache.ts";

export interface NoteView {
  ready: boolean;
  notes: Note[];
  pendingNoteIds: ReadonlySet<string>;
  failedNoteIds: ReadonlySet<string>;
}

interface Internal {
  hydrated: boolean;
  /** The disk copy has been read. Until then a save would overwrite pending
   *  ops this device authored offline before they were ever loaded. */
  loaded: boolean;
  snapshot: NoteState;
  /** Where `snapshot` stands in the server's history; null until it has one. */
  cursor: NoteCursor | null;
  pendingOps: NoteOp[];
  /** What the server refused. A refused add or reply exists nowhere else, so it
   *  and the later ops on it are kept until the reader deletes the note. A
   *  refused edit is kept the same way, as a note of its own. */
  failedOps: NoteOp[];
}

type OpQueues = Pick<Internal, "pendingOps" | "failedOps">;

const isRefusedNote = (failedOps: readonly NoteOp[], noteId: string): boolean =>
  failedOps.some((op) => op.noteId === noteId && (op.kind === "add" || op.kind === "reply"));

/** The server never held a refused note, so later ops on it are settled here. */
const amendRefusedNote = (failedOps: NoteOp[], op: NoteOp): NoteOp[] =>
  op.kind === "remove"
    ? failedOps.filter((failed) => failed.noteId !== op.noteId)
    : [...failedOps, op];

const editCopyId = (noteId: string): string => `${noteId}:edit`;

/** Keeps the text of edits to notes the reader can no longer edit, each as an
 *  unsynced note of its own. `held` is a copy that still has those notes. */
function keepLostEdits(failedOps: NoteOp[], lost: readonly NoteOp[], held: NoteState): NoteOp[] {
  const edits = lost.filter((op) => op.kind === "edit");
  return [...new Set(edits.map((op) => op.noteId))].reduce((failed, noteId) => {
    const ops = edits.filter((op) => op.noteId === noteId);
    const original = held.notes.find((note) => note.id === noteId);
    const last = ops.at(-1);
    if (!original || !last || failed.some((op) => op.opId === last.opId)) return failed;
    // Edits older than the note's last change would be skipped as superseded.
    const editable = { ...original, editedAt: null, deletedAt: null };
    const edited = applyOperations({ ...emptyNoteState(), notes: [editable] }, ops, {
      author: original.author,
      isOwner: false,
    }).state.notes[0];
    if (!edited) return failed;
    const { sourceId, parent, body, highlights, tags = [] } = edited;
    const copy = {
      opId: last.opId,
      noteId: editCopyId(noteId),
      sourceId,
      body,
      tags,
      createdAt: last.at,
    };
    return [
      ...failed.filter((op) => op.noteId !== copy.noteId),
      parent === null
        ? { ...copy, kind: "add" as const, highlights }
        : { ...copy, kind: "reply" as const, parent },
    ];
  }, failedOps);
}

const isEditable = (state: NoteState, noteId: string): boolean =>
  state.notes.some((note) => note.id === noteId && note.deletedAt === null);

/** Edits waiting on notes that `after` no longer lets anyone edit. The server
 *  will refuse them, but by then no copy says what they were edits of. */
const strandedEdits = (pendingOps: readonly NoteOp[], before: NoteState, after: NoteState) =>
  pendingOps.filter(
    (op) => op.kind === "edit" && isEditable(before, op.noteId) && !isEditable(after, op.noteId),
  );

/** Moves each pending op the server has answered out of the queue. */
function settleOps(
  { pendingOps, failedOps }: OpQueues,
  applied: ReadonlySet<string>,
  rejected: ReadonlySet<string>,
  held: NoteState,
): OpQueues {
  const lost = pendingOps.filter((op) => rejected.has(op.opId));
  let pending: NoteOp[] = [];
  let failed = keepLostEdits(failedOps, lost, held);
  for (const op of pendingOps) {
    if (isRefusedNote(failed, op.noteId)) {
      failed = amendRefusedNote(failed, op);
    } else if (rejected.has(op.opId)) {
      const kept = failed.some((other) => other.noteId === editCopyId(op.noteId));
      if (op.kind !== "edit" || !kept) failed = [...failed, op];
    } else if (applied.has(op.opId)) {
      failed = failed.filter((other) => other.noteId !== op.noteId && other.opId !== op.opId);
      // The broadcast of a removal can land before the refusal of the add it
      // followed, and must not leave that add behind to come back.
      if (op.kind === "remove") pending = pending.filter((other) => other.noteId !== op.noteId);
    } else {
      pending.push(op);
    }
  }
  return { pendingOps: pending, failedOps: failed };
}

function withRefusedNotes(
  snapshot: NoteState,
  refusedOps: readonly NoteOp[],
  context: ApplyContext,
): NoteState {
  return refusedOps.reduce((state, op) => {
    const replayed = applyOperations(state, [op], context);
    if (op.kind !== "reply" || replayed.rejectedOps.length === 0) return replayed.state;
    // A reply is refused because its parent is gone; it shows without one.
    return applyOperations(state, [{ ...op, kind: "add", highlights: [] }], context).state;
  }, snapshot);
}

export interface NotePersistence {
  load: (groupId: string, userId: string) => Effect.Effect<StoredNotes | null, unknown>;
  save: (groupId: string, value: StoredNotes) => Effect.Effect<void, unknown>;
}

const indexedDbPersistence: NotePersistence = { load: loadNotes, save: saveNotes };

// A copy of the server's notes can always be fetched again, and its cursor is
// saved with it, so an older copy on disk only means a longer catch-up. Saving
// it is coalesced: each save clones the club's whole history. Pending ops are
// the reader's own work and are saved at once.
const SERVER_COPY_SAVE_DELAY_MS = 1000;

// Incoming server snapshots never clear pending ops except by confirmed opId.
export class NoteStore {
  private state: Internal = {
    hydrated: false,
    loaded: false,
    snapshot: emptyNoteState(),
    cursor: null,
    pendingOps: [],
    failedOps: [],
  };
  private view: NoteView = emptyView();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly groupId: string,
    private readonly author: NoteAuthor,
    private readonly isOwner: boolean,
    private readonly persistence: NotePersistence = indexedDbPersistence,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getView = (): NoteView => this.view;

  pending = (): NoteOp[] => this.state.pendingOps;

  hasPending = (): boolean => this.state.pendingOps.length > 0;

  cursor = (): NoteCursor | null => this.state.cursor;

  /** Merges the disk copy under whatever arrived first, and answers whether it
   *  restored pending ops: nothing else will ask for those to be sent if the
   *  socket already opened and flushed an empty queue. */
  hydrate = Effect.fn("NoteStore.hydrate")({ self: this }, function* (this: NoteStore) {
    const stored = yield* this.persistence
      .load(this.groupId, this.author.id)
      .pipe(Effect.orElseSucceed(() => null));
    const diverged =
      this.state.hydrated || this.state.pendingOps.length > 0 || this.state.failedOps.length > 0;
    let restored = 0;
    if (stored && stored.userId === this.author.id) {
      const snapshot = this.state.hydrated ? this.state.snapshot : stored.snapshot;
      const cursor = this.state.hydrated ? this.state.cursor : (stored.cursor ?? null);
      const applied = new Set(snapshot.appliedOpIds ?? []);
      const seen = new Set(this.state.pendingOps.map((op) => op.opId));
      const cached = settleOps(
        {
          pendingOps: stored.pendingOps.filter((op) => !seen.has(op.opId)),
          failedOps: stored.failedOps ?? [],
        },
        applied,
        new Set(),
        snapshot,
      );
      const stranded = strandedEdits(cached.pendingOps, stored.snapshot, snapshot);
      restored = cached.pendingOps.length;
      this.state = {
        ...this.state,
        hydrated: true,
        loaded: true,
        snapshot,
        cursor,
        pendingOps: [...this.state.pendingOps, ...cached.pendingOps],
        failedOps: [
          ...keepLostEdits(cached.failedOps, stranded, stored.snapshot),
          ...this.state.failedOps,
        ],
      };
    } else {
      this.state = { ...this.state, hydrated: true, loaded: true };
    }
    this.recompute();
    if (diverged) yield* this.persist();
    return restored > 0;
  });

  /** Folds in changes from the server. A gap means changes were missed, and
   *  only a resync from `cursor()` can close it. */
  ingestChanges = Effect.fn("NoteStore.ingestChanges")(
    { self: this },
    function* (this: NoteStore, changes: NoteChanges) {
      const outcome = applyNoteChanges(this.state.snapshot, this.state.cursor, changes);
      if (outcome.kind !== "applied") return outcome.kind;
      const before = this.state;
      const settled = settleOps(before, new Set(changes.appliedOpIds), new Set(), before.snapshot);
      const stranded = strandedEdits(settled.pendingOps, before.snapshot, outcome.state);
      this.state = {
        ...this.state,
        hydrated: true,
        snapshot: outcome.state,
        cursor: outcome.cursor,
        pendingOps: settled.pendingOps,
        failedOps: keepLostEdits(settled.failedOps, stranded, before.snapshot),
      };
      this.recompute();
      const answered = this.state.pendingOps.length !== before.pendingOps.length;
      if (!answered && stranded.length === 0) this.persistSoon();
      else yield* this.persist();
      return outcome.kind;
    },
  );

  enqueue = Effect.fn("NoteStore.enqueue")({ self: this }, function* (this: NoteStore, op: NoteOp) {
    const { pendingOps, failedOps } = this.state;
    this.state = isRefusedNote(failedOps, op.noteId)
      ? { ...this.state, failedOps: amendRefusedNote(failedOps, op) }
      : { ...this.state, pendingOps: [...pendingOps, op] };
    this.recompute();
    yield* this.persist();
  });

  settle = Effect.fn("NoteStore.settle")(
    { self: this },
    function* (this: NoteStore, result: ApplyOpsResult) {
      const rejected = new Set(result.rejectedOps.map((rejection) => rejection.opId));
      this.state = {
        ...this.state,
        ...settleOps(this.state, new Set(result.appliedOpIds), rejected, this.state.snapshot),
      };
      this.recompute();
      yield* this.persist();
    },
  );

  private queuedSave: ReturnType<typeof setTimeout> | null = null;

  private persistSoon(): void {
    this.queuedSave ??= setTimeout(() => {
      this.queuedSave = null;
      Effect.runFork(this.persist());
    }, SERVER_COPY_SAVE_DELAY_MS);
  }

  /** Saves what is still queued now: left to its timer, it could land on top of
   *  the record of the store that replaces this one. */
  release = Effect.fn("NoteStore.release")({ self: this }, function* (this: NoteStore) {
    if (this.queuedSave === null) return;
    clearTimeout(this.queuedSave);
    this.queuedSave = null;
    yield* this.persist();
  });

  private readonly persist = Effect.fn("NoteStore.persist")(
    { self: this },
    function* (this: NoteStore) {
      if (!this.state.loaded) return;
      const record: StoredNotes = {
        userId: this.author.id,
        snapshot: this.state.snapshot,
        cursor: this.state.cursor,
        pendingOps: this.state.pendingOps,
        failedOps: this.refusedOps(),
        updatedAt: new Date().toISOString(),
      };
      yield* this.persistence.save(this.groupId, record).pipe(Effect.ignore);
    },
  );

  private refusedOps(): NoteOp[] {
    const { failedOps } = this.state;
    return failedOps.filter((op) => isRefusedNote(failedOps, op.noteId));
  }

  private recompute(): void {
    const { snapshot, pendingOps, failedOps } = this.state;
    const context = { author: this.author, isOwner: this.isOwner };
    const { state } = applyOperations(
      withRefusedNotes(snapshot, this.refusedOps(), context),
      pendingOps,
      context,
    );
    this.view = {
      ready: this.state.hydrated,
      notes: state.notes.map((note) =>
        note.deletedAt === null ? note : { ...note, body: deletedNoteBody(note.deletedAt) },
      ),
      pendingNoteIds: new Set(pendingOps.map((op) => op.noteId)),
      failedNoteIds: new Set(failedOps.map((op) => op.noteId)),
    };
    for (const listener of this.listeners) listener();
  }
}

function emptyView(): NoteView {
  return { ready: false, notes: [], pendingNoteIds: new Set(), failedNoteIds: new Set() };
}
