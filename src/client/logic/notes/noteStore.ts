import * as Effect from "effect/Effect";
import type { ApplyOpsResult, Note, NoteAuthor, NoteOp } from "../../../shared/types/notes.ts";
import {
  applyOperations,
  emptyNoteState,
  type NoteState,
} from "../../../shared/notes/noteState.ts";
import {
  applyNoteChanges,
  type NoteChanges,
  type NoteCursor,
} from "../../../shared/notes/noteSync.ts";
import { loadNotes, saveNotes, type StoredNotes } from "./notesCache.ts";

export interface NoteView {
  ready: boolean;
  notes: Note[];
  pendingNoteIds: ReadonlySet<string>;
  failedNoteIds: ReadonlySet<string>;
  pendingCount: number;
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
  failedOps: NoteOp[];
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

  isHydrated = (): boolean => this.state.hydrated;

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
    const diverged = this.state.hydrated || this.state.pendingOps.length > 0;
    let restored = 0;
    if (stored && stored.userId === this.author.id) {
      const snapshot = this.state.hydrated ? this.state.snapshot : stored.snapshot;
      const cursor = this.state.hydrated ? this.state.cursor : (stored.cursor ?? null);
      const applied = new Set(snapshot.appliedOpIds ?? []);
      const seen = new Set(this.state.pendingOps.map((op) => op.opId));
      const cachedPending = stored.pendingOps.filter(
        (op) => !seen.has(op.opId) && !applied.has(op.opId),
      );
      restored = cachedPending.length;
      this.state = {
        ...this.state,
        hydrated: true,
        loaded: true,
        snapshot,
        cursor,
        pendingOps: [...this.state.pendingOps, ...cachedPending],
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
      const pendingBefore = this.state.pendingOps.length;
      yield* Effect.sync(() => {
        const applied = new Set(changes.appliedOpIds);
        this.state = {
          ...this.state,
          hydrated: true,
          snapshot: outcome.state,
          cursor: outcome.cursor,
          pendingOps: this.state.pendingOps.filter((op) => !applied.has(op.opId)),
        };
        this.recompute();
      });
      if (this.state.pendingOps.length === pendingBefore) this.persistSoon();
      else yield* this.persist();
      return outcome.kind;
    },
  );

  enqueue = Effect.fn("NoteStore.enqueue")({ self: this }, function* (this: NoteStore, op: NoteOp) {
    yield* Effect.sync(() => {
      this.state = { ...this.state, pendingOps: [...this.state.pendingOps, op] };
      this.recompute();
    });
    yield* this.persist();
  });

  settle = Effect.fn("NoteStore.settle")(
    { self: this },
    function* (this: NoteStore, result: ApplyOpsResult) {
      yield* Effect.sync(() => {
        const applied = new Set(result.appliedOpIds);
        const rejected = new Set(result.rejectedOps.map((rejection) => rejection.opId));
        const failed = this.state.pendingOps.filter((op) => rejected.has(op.opId));
        this.state = {
          ...this.state,
          pendingOps: this.state.pendingOps.filter(
            (op) => !applied.has(op.opId) && !rejected.has(op.opId),
          ),
          failedOps: [...this.state.failedOps, ...failed],
        };
        this.recompute();
      });
      yield* this.persist();
    },
  );

  private saveQueued = false;

  private persistSoon(): void {
    if (this.saveQueued) return;
    this.saveQueued = true;
    setTimeout(() => {
      this.saveQueued = false;
      Effect.runFork(this.persist());
    }, SERVER_COPY_SAVE_DELAY_MS);
  }

  private readonly persist = Effect.fn("NoteStore.persist")(
    { self: this },
    function* (this: NoteStore) {
      if (!this.state.loaded) return;
      const record: StoredNotes = {
        userId: this.author.id,
        snapshot: this.state.snapshot,
        cursor: this.state.cursor,
        pendingOps: this.state.pendingOps,
        updatedAt: new Date().toISOString(),
      };
      yield* this.persistence.save(this.groupId, record).pipe(Effect.ignore);
    },
  );

  private recompute(): void {
    const { snapshot, pendingOps, failedOps } = this.state;
    const { state } = applyOperations(snapshot, pendingOps, {
      author: this.author,
      isOwner: this.isOwner,
    });
    this.view = {
      ready: this.state.hydrated,
      notes: state.notes,
      pendingNoteIds: new Set(pendingOps.map((op) => op.noteId)),
      failedNoteIds: new Set(failedOps.map((op) => op.noteId)),
      pendingCount: pendingOps.length,
    };
    for (const listener of this.listeners) listener();
  }
}

function emptyView(): NoteView {
  return {
    ready: false,
    notes: [],
    pendingNoteIds: new Set(),
    failedNoteIds: new Set(),
    pendingCount: 0,
  };
}
