import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "vitest";
import type { NoteOp } from "../shared/types/notes.ts";
import { applyOperations, emptyNoteState, type NoteState } from "../shared/notes/noteState.ts";
import type { NoteChanges } from "../shared/notes/noteSync.ts";
import { NoteStore, type NotePersistence } from "../client/logic/notes/noteStore.ts";
import type { StoredNotes } from "../client/logic/notes/notesCache.ts";

const author = { id: "u1", name: "Alice" };
const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e);

/** The server's whole history at `rev`, as a reader with no copy receives it. */
const everything = (state: NoteState, rev = 1): NoteChanges => ({
  epoch: "history-1",
  baseRev: null,
  rev,
  notes: state.notes,
  removedIds: [],
  appliedOpIds: state.appliedOpIds ?? [],
  nextSeq: state.nextSeq,
});

function addOp(opId: string, noteId: string, body: string): NoteOp {
  return {
    opId,
    kind: "add",
    noteId,
    sourceId: "src",
    body,
    highlights: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("NoteStore", () => {
  it("renders an enqueued op optimistically", async () => {
    const store = new NoteStore("g1", author, false);
    await run(store.enqueue(addOp("op1", "n1", "hi")));
    const view = store.getView();
    expect(view.notes.map((n) => n.body)).toEqual(["hi"]);
    expect(store.pending()).toHaveLength(1);
    expect(view.pendingNoteIds.has("n1")).toBe(true);
  });

  it("preserves unsynced pending ops when a foreign server copy arrives", async () => {
    const store = new NoteStore("g1", author, false);
    await run(store.enqueue(addOp("op1", "mine", "my note")));

    // Another user's note arrives; it does NOT contain my still-unsynced op.
    const theirs = applyOperations(emptyNoteState(), [addOp("opX", "theirs", "their note")], {
      author: { id: "u2", name: "Bob" },
      isOwner: false,
    }).state;
    await run(store.ingestChanges(everything(theirs)));

    const view = store.getView();
    // Both my optimistic note and theirs are visible; nothing dropped.
    expect(view.notes.map((n) => n.body).toSorted()).toEqual(["my note", "their note"]);
    expect(store.pending()).toHaveLength(1);
  });

  it("prunes pending ops the server reports as applied", async () => {
    const store = new NoteStore("g1", author, false);
    await run(store.enqueue(addOp("op1", "n1", "hi")));

    const confirmed = applyOperations(emptyNoteState(), [addOp("op1", "n1", "hi")], {
      author,
      isOwner: false,
    }).state;
    await run(store.ingestChanges(everything(confirmed)));

    expect(store.pending()).toHaveLength(0);
    expect(store.hasPending()).toBe(false);
    expect(store.getView().notes.map((n) => n.body)).toEqual(["hi"]);
  });

  it("keeps a newer server copy when IndexedDB hydration finishes later", async () => {
    const cached = applyOperations(emptyNoteState(), [addOp("old", "old", "cached snapshot")], {
      author,
      isOwner: false,
    }).state;
    const server = applyOperations(emptyNoteState(), [addOp("live", "live", "server copy")], {
      author: { id: "u2", name: "Bob" },
      isOwner: false,
    }).state;
    const hydration = await run(Deferred.make<StoredNotes | null>());
    const persistence: NotePersistence = {
      load: () => Deferred.await(hydration),
      save: () => Effect.void,
    };
    const store = new NoteStore("g1", author, false, persistence);
    const fiber = Effect.runFork(store.hydrate());

    await run(store.ingestChanges(everything(server)));
    await run(
      Deferred.succeed(hydration, {
        userId: author.id,
        snapshot: cached,
        pendingOps: [addOp("pending", "pending", "offline note")],
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await run(Fiber.join(fiber));

    expect(
      store
        .getView()
        .notes.map((note) => note.body)
        .toSorted(),
    ).toEqual(["offline note", "server copy"]);
  });

  it("never overwrites offline ops on disk with a server copy that arrived before they were read", async () => {
    const offline = addOp("pending", "pending", "offline note");
    const disk: StoredNotes[] = [
      {
        userId: author.id,
        snapshot: emptyNoteState(),
        pendingOps: [offline],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const hydration = await run(Deferred.make<StoredNotes | null>());
    const persistence: NotePersistence = {
      load: () => Deferred.await(hydration),
      save: (_groupId, value) => Effect.sync(() => void disk.push(value)),
    };
    const store = new NoteStore("g1", author, false, persistence);
    const fiber = Effect.runFork(store.hydrate());

    await run(store.ingestChanges(everything(emptyNoteState())));
    expect(disk.at(-1)?.pendingOps, "the unread disk copy still holds the offline op").toEqual([
      offline,
    ]);

    await run(Deferred.succeed(hydration, disk[0]!));
    expect(await run(Fiber.join(fiber)), "hydration reports it restored work to send").toBe(true);
    expect(disk.at(-1)?.pendingOps, "the merged state is written back").toEqual([offline]);
  });

  it("moves rejected ops to the failed set instead of dropping them", async () => {
    const store = new NoteStore("g1", author, false);
    await run(store.enqueue(addOp("op1", "n1", "ok")));
    await run(store.enqueue(addOp("op2", "n2", "bad")));

    await run(
      store.settle({ appliedOpIds: ["op1"], rejectedOps: [{ opId: "op2", reason: "forbidden" }] }),
    );

    const view = store.getView();
    expect(store.pending()).toHaveLength(0);
    expect(view.failedNoteIds.has("n2")).toBe(true);
  });
});
