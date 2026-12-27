import * as Effect from "effect/Effect";
import { beforeEach, describe, expect, it } from "vitest";
import { makeNoteCache } from "../client/logic/notes/notesCache.ts";
import { NoteStore } from "../client/logic/notes/noteStore.ts";
import { emptyNoteState } from "../shared/notes/noteState.ts";
import type { NoteOp } from "../shared/types/notes.ts";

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
