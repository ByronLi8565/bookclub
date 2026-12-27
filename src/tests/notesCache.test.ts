import * as Effect from "effect/Effect";
import { beforeEach, describe, expect, it } from "vitest";
import { makeNoteCache } from "../client/logic/notes/notesCache.ts";
import { NoteStore } from "../client/logic/notes/noteStore.ts";
import { emptyNoteState } from "../shared/notes/noteState.ts";
import type { NoteOp } from "../shared/types/notes.ts";
import { everything } from "./fixtures/notes.ts";

const disk = new Map<string, unknown>();

const cache = makeNoteCache({
  get: (key) => Effect.sync(() => disk.get(key)),
  put: (key, value) =>
    Effect.sync(() => {
      disk.set(key, structuredClone(value));
    }),
});

const groupId = "g1";
const alice = { id: "alice", name: "Alice" };
const bob = { id: "bob", name: "Bob" };

const add = (body: string): NoteOp => ({
  opId: body,
  noteId: body,
  kind: "add",
  sourceId: "source-1",
  body,
  highlights: [],
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("offline note cache", () => {
  beforeEach(() => disk.clear());

  it("keeps each account's pending notes when both read the same club on one device", async () => {
    const storeA = new NoteStore(groupId, alice, false, cache);
    await Effect.runPromise(storeA.hydrate());
    await Effect.runPromise(storeA.enqueue(add("Alice's draft")));

    const storeB = new NoteStore(groupId, bob, false, cache);
    await Effect.runPromise(storeB.hydrate());
    expect(storeB.pending()).toEqual([]);
    await Effect.runPromise(storeB.enqueue(add("Bob's draft")));

    const reopenedA = new NoteStore(groupId, alice, false, cache);
    await Effect.runPromise(reopenedA.hydrate());
    expect(reopenedA.pending().map((op) => op.opId)).toEqual(["Alice's draft"]);
    const reopenedB = new NoteStore(groupId, bob, false, cache);
    await Effect.runPromise(reopenedB.hydrate());
    expect(reopenedB.pending().map((op) => op.opId)).toEqual(["Bob's draft"]);
  });

  const reply = (body: string, parent: string): NoteOp => ({
    opId: body,
    noteId: body,
    kind: "reply",
    sourceId: "source-1",
    parent,
    body,
    createdAt: "2026-01-02T00:00:00.000Z",
  });

  const reopened = async (): Promise<NoteStore> => {
    const store = new NoteStore(groupId, alice, false, cache);
    await Effect.runPromise(store.hydrate());
    return store;
  };

  const refuse = (store: NoteStore, ...opIds: string[]) =>
    Effect.runPromise(
      store.settle({
        appliedOpIds: [],
        rejectedOps: opIds.map((opId) => ({ opId, reason: "gone" as const })),
      }),
    );

  const shown = (store: NoteStore): string[] => store.getView().notes.map((note) => note.body);

  it("keeps a refused reply on screen, marked, across a reload", async () => {
    const store = await reopened();
    await Effect.runPromise(store.enqueue(reply("My answer", "deleted-parent")));
    await refuse(store, "My answer");

    for (const held of [store, await reopened()]) {
      expect(shown(held)).toEqual(["My answer"]);
      expect([...held.getView().failedNoteIds]).toEqual(["My answer"]);
      expect(held.pending(), "it is not sent again").toEqual([]);
    }
  });

  it("applies edits to a refused note on this device, and deletes it for good", async () => {
    const store = await reopened();
    await Effect.runPromise(store.enqueue(add("Refused")));
    await Effect.runPromise(store.enqueue(add("Also refused")));
    await refuse(store, "Refused", "Also refused");

    const edited: NoteOp = {
      opId: "edit",
      noteId: "Refused",
      kind: "edit",
      body: "Reworded",
      at: "2026-01-03T00:00:00.000Z",
    };
    await Effect.runPromise(store.enqueue(edited));
    expect(store.pending()).toEqual([]);
    expect(shown(await reopened())).toEqual(["Reworded", "Also refused"]);

    await Effect.runPromise(
      store.enqueue({ opId: "remove", noteId: "Refused", kind: "remove", at: edited.at }),
    );
    expect(store.pending()).toEqual([]);
    for (const held of [store, await reopened()]) {
      expect(shown(held)).toEqual(["Also refused"]);
      expect([...held.getView().failedNoteIds]).toEqual(["Also refused"]);
    }
  });

  it("does not bring back a refused note the reader had already deleted", async () => {
    const removal: NoteOp = {
      opId: "remove",
      noteId: "Refused",
      kind: "remove",
      at: "2026-01-03T00:00:00.000Z",
    };
    const answered = await reopened();
    await Effect.runPromise(answered.enqueue(add("Refused")));
    await Effect.runPromise(answered.enqueue(removal));
    await Effect.runPromise(
      answered.settle({
        appliedOpIds: ["remove"],
        rejectedOps: [{ opId: "Refused", reason: "gone" }],
      }),
    );
    expect(shown(answered)).toEqual([]);

    const broadcastFirst = await reopened();
    await Effect.runPromise(broadcastFirst.enqueue(add("Refused")));
    await Effect.runPromise(broadcastFirst.enqueue(removal));
    await Effect.runPromise(
      broadcastFirst.ingestChanges({ ...everything(emptyNoteState()), appliedOpIds: ["remove"] }),
    );
    await refuse(broadcastFirst, "Refused");
    expect(shown(broadcastFirst)).toEqual([]);
    expect(broadcastFirst.pending()).toEqual([]);
  });

  it("recovers a legacy draft only for its owner and prefers that account's next save", async () => {
    const original = {
      userId: alice.id,
      snapshot: emptyNoteState(),
      pendingOps: [add("Legacy draft")],
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const legacyKey = groupId;
    disk.set(legacyKey, original);

    expect(await Effect.runPromise(cache.load(groupId, bob.id))).toBeNull();
    const store = new NoteStore(groupId, alice, false, cache);
    await Effect.runPromise(store.hydrate());
    expect(store.pending()).toEqual(original.pendingOps);
    await Effect.runPromise(store.enqueue(add("New draft")));

    expect(await Effect.runPromise(cache.load(groupId, alice.id))).toMatchObject({
      pendingOps: [...original.pendingOps, add("New draft")],
    });
    expect(disk.get(legacyKey)).toEqual(original);
  });
});
