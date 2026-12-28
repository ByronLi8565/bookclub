import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "vitest";
import { applyOperations, emptyNoteState } from "../shared/notes/noteState.ts";
import { NoteStore, type NotePersistence } from "../client/logic/notes/noteStore.ts";
import type { StoredNotes } from "../client/logic/notes/notesCache.ts";
import { addOp, everything, makeNote } from "./fixtures/notes.ts";

const author = { id: "u1", name: "Alice" };
const editOp = (opId: string, noteId: string, minute: number) =>
  ({ opId, noteId, kind: "edit", body: opId, at: `2026-01-01T00:0${minute}:00.000Z` }) as const;
const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e);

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
    expect(view.notes.map((note) => note.body)).toContain("bad");
  });

  it("drops a note's failure mark once a later change to it applies", async () => {
    const store = new NoteStore("g1", author, false);
    const { state } = applyOperations(emptyNoteState(), [addOp("op1", "n1", "first")], {
      author,
      isOwner: false,
    });
    await run(store.ingestChanges(everything(state)));

    await run(
      store.enqueue({ opId: "refused", noteId: "n1", kind: "update-tags", add: ["x"], remove: [] }),
    );
    await run(
      store.settle({ appliedOpIds: [], rejectedOps: [{ opId: "refused", reason: "forbidden" }] }),
    );
    expect([...store.getView().failedNoteIds]).toEqual(["n1"]);
    expect(store.getView().notes.map((note) => note.body)).toEqual(["first"]);

    await run(store.enqueue(editOp("accepted", "n1", 2)));
    await run(store.settle({ appliedOpIds: ["accepted"], rejectedOps: [] }));
    expect([...store.getView().failedNoteIds]).toEqual([]);
  });

  it.each([
    ["removed", []],
    [
      "left as a tombstone",
      [makeNote({ id: "n1", author, deletedAt: "2026-01-02T00:00:00.000Z" })],
    ],
  ])("keeps an offline edit to a note someone else deleted, once it is %s", async (_how, left) => {
    let disk: StoredNotes | null = null;
    const persistence: NotePersistence = {
      load: () => Effect.sync(() => disk),
      save: (_groupId, value) => Effect.sync(() => void (disk = value)),
    };
    const store = new NoteStore("g1", author, false, persistence);
    await run(store.hydrate());
    const held = makeNote({ id: "n1", author, sourceId: "src", tags: ["theme"], body: "first" });
    await run(store.ingestChanges(everything({ notes: [held], nextSeq: 2 })));
    await run(store.enqueue(editOp("draft", "n1", 1)));
    await run(store.enqueue(editOp("final words", "n1", 2)));

    // Reconnecting brings the deletion before the server answers the edits.
    await run(store.ingestChanges(everything({ notes: left, nextSeq: 2 }, 2)));
    const rejectedOps = ["draft", "final words"].map((opId) => ({ opId, reason: "gone" as const }));
    await run(store.settle({ appliedOpIds: [], rejectedOps }));

    const reopened = new NoteStore("g1", author, false, persistence);
    await run(reopened.hydrate());
    for (const { notes, failedNoteIds } of [store.getView(), reopened.getView()]) {
      const kept = notes.filter((note) => failedNoteIds.has(note.id));
      expect(kept).toMatchObject([{ body: "final words", sourceId: "src", tags: ["theme"] }]);
    }
  });

  it("keeps a refused edit beside the note it could not change, until the reader deletes it", async () => {
    const store = new NoteStore("g1", author, false);
    const held = makeNote({ id: "n1", author, body: "first" });
    await run(store.ingestChanges(everything({ notes: [held], nextSeq: 2 })));
    await run(store.enqueue(editOp("mine", "n1", 1)));
    await run(
      store.settle({ appliedOpIds: [], rejectedOps: [{ opId: "mine", reason: "forbidden" }] }),
    );
    expect(store.getView().notes.map((note) => note.body)).toEqual(["first", "mine"]);

    const copy = store.getView().notes[1]!;
    const at = "2026-01-01T00:03:00.000Z";
    await run(store.enqueue({ opId: "bin", noteId: copy.id, kind: "remove", at }));
    expect(store.getView().notes.map((note) => note.body)).toEqual(["first"]);
    expect(store.getView().failedNoteIds.size).toBe(0);
  });

  it("words a deletion in the reader's own time, whatever the stored text says", async () => {
    const store = new NoteStore("g1", author, false);
    const deletedAt = "2026-03-04T01:00:00.000Z";
    const tombstone = makeNote({ body: "*This note was deleted on Jan 1, 3:33 AM*", deletedAt });
    await run(store.ingestChanges(everything({ notes: [tombstone], nextSeq: 2 })));

    const local = new Date(deletedAt).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    expect(store.getView().notes.map((note) => note.body)).toEqual([
      `*This note was deleted on ${local}*`,
    ]);
  });
});
