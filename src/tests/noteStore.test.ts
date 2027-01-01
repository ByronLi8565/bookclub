import { disk } from "./fixtures/notesDisk.ts";
import { GroupRole } from "../shared/types/groups.ts";
import * as Effect from "effect/Effect";
import { beforeEach, describe, expect, it } from "vitest";
import { applyOperations, emptyNoteState } from "../shared/notes/noteState.ts";
import { NoteStore, type NoteView } from "../client/logic/notes/noteStore.ts";
import type { NoteAuthor, NoteOp } from "../shared/types/notes.ts";
import { addOp, everything, makeNote, makeStored } from "./fixtures/notes.ts";

const alice = { id: "alice", name: "Alice" };
const bob = { id: "bob", name: "Bob" };
const groupId = "g1";

const editOp = (opId: string, noteId: string, minute: number): NoteOp => ({
  opId,
  noteId,
  kind: "edit",
  body: opId,
  at: `2026-01-01T00:0${minute}:00.000Z`,
});
const removeOp = (noteId: string): NoteOp => ({
  opId: "remove",
  noteId,
  kind: "remove",
  at: "2026-01-03T00:00:00.000Z",
});

/** Opens the club on this device, as a reload does. */
const open = async (author: NoteAuthor = alice) => {
  let view: NoteView = { notes: [], pendingNoteIds: [], failedNoteIds: [] };
  const store = await Effect.runPromise(
    NoteStore.open(groupId, { author, role: GroupRole.Member }, (next) => {
      view = next;
    }),
  );
  return {
    store,
    view: () => view,
    bodies: () => view.notes.map((note) => note.body),
    write: (op: NoteOp) => Effect.runPromise(store.enqueue(op)),
    refuse: (...opIds: string[]) =>
      store.settle({
        appliedOpIds: [],
        rejectedOps: opIds.map((opId) => ({ opId, reason: "gone" })),
      }),
    close: () => Effect.runPromise(store.release()),
  };
};

/** The server's copy once `ops` by one of its members have landed. */
const serverCopy = (ops: NoteOp[], author = alice) =>
  everything(applyOperations(emptyNoteState(), ops, { author, role: GroupRole.Member }).state);

beforeEach(() => disk.clear());

describe("notes the server has yet to take", () => {
  it("show at once, survive a foreign server copy, and leave the queue once applied", async () => {
    const reader = await open();
    await reader.write(addOp("op1", "mine", "my note"));
    expect(reader.view()).toMatchObject({ notes: [{ body: "my note" }], pendingNoteIds: ["mine"] });

    reader.store.ingest(serverCopy([addOp("opX", "theirs", "their note")], bob));
    expect(reader.bodies()).toEqual(["their note", "my note"]);
    expect(reader.view().pendingNoteIds).toEqual(["mine"]);

    reader.store.ingest({ ...serverCopy([addOp("op1", "mine", "my note")]), rev: 2 });
    expect(reader.view()).toMatchObject({ notes: [{ body: "my note" }], pendingNoteIds: [] });
  });

  it("stay with the account that wrote them when two read one club on one device", async () => {
    await (await open()).write(addOp("a", "a", "Alice's draft"));
    const bobs = await open(bob);
    expect(bobs.store.pending).toEqual([]);
    expect(bobs.bodies()).toEqual([]);
    await bobs.write(addOp("b", "b", "Bob's draft"));

    expect((await open()).bodies()).toEqual(["Alice's draft"]);
    expect((await open(bob)).bodies()).toEqual(["Bob's draft"]);
  });

  it("are recovered from the old per-club copy, only for their author", async () => {
    const legacy = makeStored(alice.id, { pendingOps: [addOp("old", "old", "Legacy draft")] });
    disk.set(groupId, legacy);

    expect((await open(bob)).store.pending).toEqual([]);
    const reader = await open();
    expect(reader.store.pending).toEqual(legacy.pendingOps);
    await reader.write(addOp("new", "new", "New draft"));

    expect((await open()).bodies()).toEqual(["Legacy draft", "New draft"]);
    expect(disk.get(groupId)).toEqual(legacy);
  });
});

describe("notes the server refused", () => {
  it("stay on this device, marked, through edits and reloads until the reader deletes them", async () => {
    const reader = await open();
    await reader.write({
      opId: "reply",
      noteId: "reply",
      kind: "reply",
      sourceId: "source-1",
      parent: "deleted-parent",
      body: "My answer",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await reader.write(addOp("other", "other", "Also refused"));
    reader.refuse("reply", "other");
    await reader.write(editOp("Reworded", "reply", 3));

    for (const held of [reader, await open()]) {
      expect(held.bodies()).toEqual(["Reworded", "Also refused"]);
      expect(held.view().failedNoteIds).toEqual(["reply", "other"]);
      expect(held.store.pending, "nothing is sent again").toEqual([]);
    }

    await reader.write(removeOp("reply"));
    for (const held of [reader, await open()]) expect(held.bodies()).toEqual(["Also refused"]);
  });

  it("do not come back when the reader had already deleted them", async () => {
    const answered = await open();
    await answered.write(addOp("add", "n1", "Refused"));
    await answered.write(removeOp("n1"));
    answered.store.settle({
      appliedOpIds: ["remove"],
      rejectedOps: [{ opId: "add", reason: "gone" }],
    });
    expect(answered.bodies()).toEqual([]);

    const broadcastFirst = await open(bob);
    await broadcastFirst.write(addOp("add", "n1", "Refused"));
    await broadcastFirst.write(removeOp("n1"));
    broadcastFirst.store.ingest({ ...serverCopy([]), appliedOpIds: ["remove"] });
    broadcastFirst.refuse("add");
    expect(broadcastFirst.bodies()).toEqual([]);
    expect(broadcastFirst.store.pending).toEqual([]);
  });

  const original = makeNote({
    id: "n1",
    author: alice,
    sourceId: "src",
    tags: ["theme"],
    body: "first",
  });

  it.each([
    ["is removed", []],
    ["becomes a tombstone", [{ ...original, deletedAt: "2026-01-02T00:00:00.000Z" }]],
    ["is no longer theirs to edit", [original]],
  ])("keep the text of offline edits when the note %s", async (_how, left) => {
    const reader = await open();
    reader.store.ingest(everything({ notes: [original], nextSeq: 2 }));
    await reader.write(editOp("draft", "n1", 1));
    await reader.write(editOp("final words", "n1", 2));

    // Reconnecting brings the change before the server answers the edits.
    reader.store.ingest(everything({ notes: left, nextSeq: 2 }, 2));
    reader.refuse("draft", "final words");
    await reader.close();

    for (const { view } of [reader, await open()]) {
      const { notes, failedNoteIds } = view();
      const kept = notes.filter((note) => failedNoteIds.includes(note.id));
      expect(kept).toMatchObject([{ body: "final words", sourceId: "src", tags: ["theme"] }]);
    }
  });
});

describe("one club open in two tabs", () => {
  it("keeps what each wrote with no connection, whichever saves last", async () => {
    const [left, right] = [await open(), await open()];
    await left.write(addOp("left", "left", "From the left"));
    await right.write(addOp("right", "right", "From the right"));
    await right.write(addOp("refused", "refused", "Refused on the right"));
    right.refuse("refused");
    await right.close();
    await left.write(editOp("Reworded on the left", "left", 1));

    const reloaded = await open();
    expect(reloaded.bodies().toSorted()).toEqual([
      "From the right",
      "Refused on the right",
      "Reworded on the left",
    ]);
    expect(reloaded.view().failedNoteIds).toEqual(["refused"]);
  });

  it("does not bring back what the tab that wrote it has settled", async () => {
    const [left, right] = [await open(), await open()];
    await left.write(addOp("left", "left", "From the left"));
    await right.write(addOp("right", "right", "From the right"));
    left.store.settle({ appliedOpIds: ["left"], rejectedOps: [] });
    await left.close();
    await right.write(removeOp("right"));

    expect((await open()).store.pending.map((op) => op.opId)).toEqual(["right", "remove"]);
  });
});
