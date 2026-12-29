import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "vitest";
import { applyOperations, emptyNoteState } from "../shared/notes/noteState.ts";
import { NoteStore, type NotePersistence } from "../client/logic/notes/noteStore.ts";
import type { StoredNotes } from "../client/logic/notes/notesCache.ts";
import type { NoteOp } from "../shared/types/notes.ts";
import { addOp, everything, makeNote, makeStored, memoryDisk } from "./fixtures/notes.ts";

const author = { id: "u1", name: "Alice" };
const bob = { id: "u2", name: "Bob" };
const editOp = (opId: string, noteId: string, minute: number) =>
  ({ opId, noteId, kind: "edit", body: opId, at: `2026-01-01T00:0${minute}:00.000Z` }) as const;
const openStore = (persistence?: NotePersistence) =>
  new NoteStore("g1", author, false, persistence);
/** The server's copy once `ops` by one of its members have landed. */
const serverCopy = (ops: NoteOp[], member = author) =>
  everything(applyOperations(emptyNoteState(), ops, { author: member, isOwner: false }).state);
const bodies = (store: NoteStore) => store.getView().notes.map((note) => note.body);
const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e);

describe("NoteStore", () => {
  it("renders an enqueued op optimistically", async () => {
    const store = openStore();
    await run(store.enqueue(addOp("op1", "n1", "hi")));
    const view = store.getView();
    expect(bodies(store)).toEqual(["hi"]);
    expect(store.pending()).toHaveLength(1);
    expect(view.pendingNoteIds.has("n1")).toBe(true);
  });

  it("preserves unsynced pending ops when a foreign server copy arrives", async () => {
    const store = openStore();
    await run(store.enqueue(addOp("op1", "mine", "my note")));

    // Another user's note arrives; it does NOT contain my still-unsynced op.
    await run(store.ingestChanges(serverCopy([addOp("opX", "theirs", "their note")], bob)));

    // Both my optimistic note and theirs are visible; nothing dropped.
    expect(bodies(store).toSorted()).toEqual(["my note", "their note"]);
    expect(store.pending()).toHaveLength(1);
  });

  it("prunes pending ops the server reports as applied", async () => {
    const store = openStore();
    await run(store.enqueue(addOp("op1", "n1", "hi")));

    await run(store.ingestChanges(serverCopy([addOp("op1", "n1", "hi")])));

    expect(store.pending()).toHaveLength(0);
    expect(store.hasPending()).toBe(false);
    expect(bodies(store)).toEqual(["hi"]);
  });

  it("keeps a newer server copy when IndexedDB hydration finishes later", async () => {
    const cached = applyOperations(emptyNoteState(), [addOp("old", "old", "cached snapshot")], {
      author,
      isOwner: false,
    }).state;
    const hydration = await run(Deferred.make<StoredNotes | null>());
    const persistence: NotePersistence = {
      load: () => Deferred.await(hydration),
      save: () => Effect.void,
    };
    const store = openStore(persistence);
    const fiber = Effect.runFork(store.hydrate());

    await run(store.ingestChanges(serverCopy([addOp("live", "live", "server copy")], bob)));
    await run(
      Deferred.succeed(
        hydration,
        makeStored(author.id, {
          snapshot: cached,
          pendingOps: [addOp("pending", "pending", "offline note")],
        }),
      ),
    );
    await run(Fiber.join(fiber));

    expect(bodies(store).toSorted()).toEqual(["offline note", "server copy"]);
  });

  it("never overwrites offline ops on disk with a server copy that arrived before they were read", async () => {
    const offline = addOp("pending", "pending", "offline note");
    const persistence = memoryDisk(makeStored(author.id, { pendingOps: [offline] }));
    const disk = persistence.saved;
    const hydration = await run(Deferred.make<StoredNotes | null>());
    const store = openStore({ ...persistence, load: () => Deferred.await(hydration) });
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
    const store = openStore();
    await run(store.enqueue(addOp("op1", "n1", "ok")));
    await run(store.enqueue(addOp("op2", "n2", "bad")));

    await run(
      store.settle({ appliedOpIds: ["op1"], rejectedOps: [{ opId: "op2", reason: "forbidden" }] }),
    );

    const view = store.getView();
    expect(store.pending()).toHaveLength(0);
    expect(view.failedNoteIds.has("n2")).toBe(true);
    expect(bodies(store)).toContain("bad");
  });

  it("drops a note's failure mark once a later change to it applies", async () => {
    const store = openStore();
    await run(store.ingestChanges(serverCopy([addOp("op1", "n1", "first")])));

    await run(
      store.enqueue({ opId: "refused", noteId: "n1", kind: "update-tags", add: ["x"], remove: [] }),
    );
    await run(
      store.settle({ appliedOpIds: [], rejectedOps: [{ opId: "refused", reason: "forbidden" }] }),
    );
    expect([...store.getView().failedNoteIds]).toEqual(["n1"]);
    expect(bodies(store)).toEqual(["first"]);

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
    const persistence = memoryDisk();
    const store = openStore(persistence);
    await run(store.hydrate());
    const held = makeNote({ id: "n1", author, sourceId: "src", tags: ["theme"], body: "first" });
    await run(store.ingestChanges(everything({ notes: [held], nextSeq: 2 })));
    await run(store.enqueue(editOp("draft", "n1", 1)));
    await run(store.enqueue(editOp("final words", "n1", 2)));

    // Reconnecting brings the deletion before the server answers the edits.
    await run(store.ingestChanges(everything({ notes: left, nextSeq: 2 }, 2)));
    const rejectedOps = ["draft", "final words"].map((opId) => ({ opId, reason: "gone" as const }));
    await run(store.settle({ appliedOpIds: [], rejectedOps }));

    const reopened = openStore(persistence);
    await run(reopened.hydrate());
    for (const { notes, failedNoteIds } of [store.getView(), reopened.getView()]) {
      const kept = notes.filter((note) => failedNoteIds.has(note.id));
      expect(kept).toMatchObject([{ body: "final words", sourceId: "src", tags: ["theme"] }]);
    }
  });

  it("keeps a refused edit beside the note it could not change, until the reader deletes it", async () => {
    const store = openStore();
    const held = makeNote({ id: "n1", author, body: "first" });
    await run(store.ingestChanges(everything({ notes: [held], nextSeq: 2 })));
    await run(store.enqueue(editOp("mine", "n1", 1)));
    await run(
      store.settle({ appliedOpIds: [], rejectedOps: [{ opId: "mine", reason: "forbidden" }] }),
    );
    expect(bodies(store)).toEqual(["first", "mine"]);

    const copy = store.getView().notes[1]!;
    const at = "2026-01-01T00:03:00.000Z";
    await run(store.enqueue({ opId: "bin", noteId: copy.id, kind: "remove", at }));
    expect(bodies(store)).toEqual(["first"]);
    expect(store.getView().failedNoteIds.size).toBe(0);
  });

  it("words a deletion in the reader's own time, whatever the stored text says", async () => {
    const store = openStore();
    const deletedAt = "2026-03-04T01:00:00.000Z";
    const tombstone = makeNote({ body: "*This note was deleted on Jan 1, 3:33 AM*", deletedAt });
    await run(store.ingestChanges(everything({ notes: [tombstone], nextSeq: 2 })));

    const local = new Date(deletedAt).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    expect(bodies(store)).toEqual([`*This note was deleted on ${local}*`]);
  });
});
