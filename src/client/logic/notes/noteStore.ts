import * as Effect from "effect/Effect";
import type { ApplyOpsResult, Note, NoteAuthor, NoteOp } from "../../../shared/types/notes.ts";
import {
  applyOperations,
  emptyNoteState,
  type NoteState,
} from "../../../shared/notes/noteState.ts";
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
  pendingOps: NoteOp[];
  failedOps: NoteOp[];
}

export interface NotePersistence {
  load: (groupId: string, userId: string) => Effect.Effect<StoredNotes | null, unknown>;
  save: (groupId: string, value: StoredNotes) => Effect.Effect<void, unknown>;
}

const indexedDbPersistence: NotePersistence = { load: loadNotes, save: saveNotes };

// Incoming server snapshots never clear pending ops except by confirmed opId.
export class NoteStore {
  private state: Internal = {
    hydrated: false,
    loaded: false,
    snapshot: emptyNoteState(),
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
        pendingOps: [...this.state.pendingOps, ...cachedPending],
      };
    } else {
      this.state = { ...this.state, hydrated: true, loaded: true };
    }
    this.recompute();
    if (diverged) yield* this.persist();
    return restored > 0;
  });

  ingestServer = Effect.fn("NoteStore.ingestServer")(
    { self: this },
    function* (this: NoteStore, snapshot: NoteState) {
      yield* Effect.sync(() => {
        const applied = new Set(snapshot.appliedOpIds ?? []);
        this.state = {
          ...this.state,
          hydrated: true,
          snapshot,
          pendingOps: this.state.pendingOps.filter((op) => !applied.has(op.opId)),
        };
        this.recompute();
      });
      yield* this.persist();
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

  private readonly persist = Effect.fn("NoteStore.persist")(
    { self: this },
    function* (this: NoteStore) {
      if (!this.state.loaded) return;
      const record: StoredNotes = {
        userId: this.author.id,
        snapshot: this.state.snapshot,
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
