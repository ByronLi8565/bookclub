import * as Effect from "effect/Effect";
import { beforeEach, describe, expect, it } from "vitest";
import { makeNoteCache } from "../client/logic/notes/notesCache.ts";
import { NoteStore } from "../client/logic/notes/noteStore.ts";
import { emptyNoteState } from "../shared/notes/noteState.ts";
import type { NoteOp } from "../shared/types/notes.ts";
import { addOp, everything, makeStored } from "./fixtures/notes.ts";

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

const add = (body: string): NoteOp => addOp(body, body, body);

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** Opens the club on this device afresh, as a reload does. */
const reopened = async (reader = alice): Promise<NoteStore> => {
  const store = new NoteStore(groupId, reader, false, cache);
  await run(store.hydrate());
  return store;
};

describe("offline note cache", () => {
  beforeEach(() => disk.clear());

  it("keeps each account's pending notes when both read the same club on one device", async () => {
    const storeA = await reopened();
    await run(storeA.enqueue(add("Alice's draft")));

    const storeB = await reopened(bob);
    expect(storeB.pending()).toEqual([]);
    await run(storeB.enqueue(add("Bob's draft")));

    const reopenedA = await reopened();
    expect(reopenedA.pending().map((op) => op.opId)).toEqual(["Alice's draft"]);
    const reopenedB = await reopened(bob);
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

  const refuse = (store: NoteStore, ...opIds: string[]) =>
    run(
      store.settle({
        appliedOpIds: [],
        rejectedOps: opIds.map((opId) => ({ opId, reason: "gone" as const })),
      }),
    );

  const shown = (store: NoteStore): string[] => store.getView().notes.map((note) => note.body);

  it("keeps a refused reply on screen, marked, across a reload", async () => {
    const store = await reopened();
    await run(store.enqueue(reply("My answer", "deleted-parent")));
    await refuse(store, "My answer");

    for (const held of [store, await reopened()]) {
      expect(shown(held)).toEqual(["My answer"]);
      expect([...held.getView().failedNoteIds]).toEqual(["My answer"]);
      expect(held.pending(), "it is not sent again").toEqual([]);
    }
  });

  it("applies edits to a refused note on this device, and deletes it for good", async () => {
    const store = await reopened();
    await run(store.enqueue(add("Refused")));
    await run(store.enqueue(add("Also refused")));
    await refuse(store, "Refused", "Also refused");

    const edited: NoteOp = {
      opId: "edit",
      noteId: "Refused",
      kind: "edit",
      body: "Reworded",
      at: "2026-01-03T00:00:00.000Z",
    };
    await run(store.enqueue(edited));
    expect(store.pending()).toEqual([]);
    expect(shown(await reopened())).toEqual(["Reworded", "Also refused"]);

    await run(store.enqueue({ opId: "remove", noteId: "Refused", kind: "remove", at: edited.at }));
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
    await run(answered.enqueue(add("Refused")));
    await run(answered.enqueue(removal));
    await run(
      answered.settle({
        appliedOpIds: ["remove"],
        rejectedOps: [{ opId: "Refused", reason: "gone" }],
      }),
    );
    expect(shown(answered)).toEqual([]);

    const broadcastFirst = await reopened();
    await run(broadcastFirst.enqueue(add("Refused")));
    await run(broadcastFirst.enqueue(removal));
    await run(
      broadcastFirst.ingestChanges({ ...everything(emptyNoteState()), appliedOpIds: ["remove"] }),
    );
    await refuse(broadcastFirst, "Refused");
    expect(shown(broadcastFirst)).toEqual([]);
    expect(broadcastFirst.pending()).toEqual([]);
  });

  it("recovers a legacy draft only for its owner and prefers that account's next save", async () => {
    const original = makeStored(alice.id, { pendingOps: [add("Legacy draft")] });
    const legacyKey = groupId;
    disk.set(legacyKey, original);

    expect(await run(cache.load(groupId, bob.id))).toBeNull();
    const store = await reopened();
    expect(store.pending()).toEqual(original.pendingOps);
    await run(store.enqueue(add("New draft")));

    expect(await run(cache.load(groupId, alice.id))).toMatchObject({
      pendingOps: [...original.pendingOps, add("New draft")],
    });
    expect(disk.get(legacyKey)).toEqual(original);
  });
});
