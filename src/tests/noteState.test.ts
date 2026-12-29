import { describe, expect, it } from "vitest";
import {
  applyOperations,
  emptyNoteState,
  removeSourceNotes,
  type ApplyContext,
  type NoteState,
} from "../shared/notes/noteState.ts";
import { epubAnchor, NoteRejectionReason, type NoteOp } from "../shared/types/notes.ts";
import { addOp, makeHighlight } from "./fixtures/notes.ts";

const alice: ApplyContext = { author: { id: "u-alice", name: "Alice" }, isOwner: false };
const bob: ApplyContext = { author: { id: "u-bob", name: "Bob" }, isOwner: false };
const ownerBob: ApplyContext = { ...bob, isOwner: true };
const at = "2026-03-03T00:00:00.000Z";

/** What Alice's ops leave behind on an empty club. */
const stateWith = (...ops: NoteOp[]): NoteState =>
  applyOperations(emptyNoteState(), ops, alice).state;

const edit = (body: string, over: Partial<Extract<NoteOp, { kind: "edit" }>> = {}): NoteOp => ({
  opId: "edit",
  kind: "edit",
  noteId: "n1",
  body,
  at,
  ...over,
});

const reply: NoteOp = {
  opId: "reply",
  kind: "reply",
  noteId: "r1",
  sourceId: "src",
  parent: "n1",
  body: "answer",
  createdAt: "2026-01-01T12:00:00.000Z",
};

const retag = (add: string[], remove: string[] = []): NoteOp => ({
  opId: "retag",
  kind: "update-tags",
  noteId: "n1",
  add,
  remove,
});

const remove: NoteOp = { opId: "remove", kind: "remove", noteId: "n1", at };

const highlighted: NoteOp = {
  ...addOp("op1", "n1", "target"),
  highlights: [makeHighlight({ id: "h1", anchor: epubAnchor("cfi") })],
};

const rebind = (highlightId: string): NoteOp => ({
  opId: "rebind",
  kind: "rebind",
  noteId: "n1",
  highlightId,
  anchor: epubAnchor("new"),
});

describe("adding notes", () => {
  it("assigns server seq and applies an add", () => {
    const r = applyOperations(emptyNoteState(), [addOp("op1", "n1", "hello")], alice);
    expect(r.state.notes).toHaveLength(1);
    expect(r.state.notes[0]).toMatchObject({
      id: "n1",
      seq: 1,
      body: "hello",
      author: alice.author,
    });
    expect(r.state.notes[0], "an untagged note has no tags key").not.toHaveProperty("tags");
    expect(r.appliedOpIds).toEqual(["op1"]);
    expect(r.rejectedOps).toEqual([]);
  });

  it("applies a full batch atomically and in order", () => {
    const { notes } = stateWith(addOp("op1", "n1", "root"), reply);
    expect(notes).toHaveLength(2);
    expect(notes[1]).toMatchObject({ id: "r1", parent: "n1", seq: 2 });
  });

  it("re-applying the same add does not duplicate or consume a new seq", () => {
    const add = addOp("op1", "n1", "hi");
    const twice = applyOperations(stateWith(add), [add], alice);
    expect(twice.state.notes).toHaveLength(1);
    expect(twice.state.nextSeq).toBe(2);
    // Still reported applied so the client prunes it from its queue.
    expect(twice.appliedOpIds).toEqual(["op1"]);
  });

  it("dedupes by stable note id even if the op id ring forgot it", () => {
    const forgot = { ...stateWith(addOp("op1", "n1", "hi")), appliedOpIds: [] };
    const replay = applyOperations(forgot, [addOp("op1b", "n1", "hi")], alice);
    expect(replay.state.notes).toHaveLength(1);
  });

  it("rejects a reply whose parent was hard-deleted while it was queued offline", () => {
    const add = addOp("op1", "n1", "lonely");
    const r = applyOperations(stateWith(add, remove), [reply], bob);

    expect(r.rejectedOps, "the author is told, rather than left with a reply to nothing").toEqual([
      { opId: "reply", reason: NoteRejectionReason.Gone },
    ]);
    expect(r.state.notes).toEqual([]);
    expect(
      applyOperations(stateWith(add), [reply], bob).state.notes[1],
      "a reply to a living parent still lands",
    ).toMatchObject({ id: "r1", parent: "n1" });
  });
});

describe("changing notes", () => {
  it("records when an edit was made and bumps the version", () => {
    const { notes } = stateWith(addOp("op1", "n1", "before"), edit("after"));
    expect(notes[0]).toMatchObject({ body: "after", editedAt: at, version: 2 });
  });

  it("adds hashtags processed from the edited body atomically", () => {
    const { notes } = stateWith(
      addOp("op1", "n1", "v1"),
      edit("body without hashtag text", { addTags: ["question"] }),
    );
    expect(notes[0]).toMatchObject({
      body: "body without hashtag text",
      tags: ["question"],
      version: 2,
    });
  });

  it("silently supersedes a stale edit without error or change", () => {
    const base = stateWith(addOp("op1", "n1", "v1", "2026-01-05T00:00:00.000Z"));
    const r = applyOperations(base, [edit("stale", { at: "2026-01-01T00:00:00.000Z" })], alice);
    expect(r.state.notes[0]?.body).toBe("v1");
    expect(r.rejectedOps).toEqual([]); // pruned, not surfaced
    expect(r.appliedOpIds).toEqual(["edit"]);
  });

  it("composes tag updates while preserving reserved semantic tags", () => {
    const { notes } = stateWith(
      { ...addOp("op1", "n1", "highlight"), tags: ["highlight", "Question"] },
      retag(["Theme / Identity"], ["question", "highlight"]),
    );
    expect(notes[0]?.tags).toEqual(["highlight", "theme/identity"]);
    expect(notes[0]?.version).toBe(2);
    expect(notes[0]?.editedAt).toBeNull();
  });

  it("no-ops a rebind for a missing highlight", () => {
    const r = applyOperations(stateWith(highlighted), [rebind("missing")], alice);
    expect(r.state.notes[0]?.highlights[0]?.anchor).toEqual(epubAnchor("cfi"));
    expect(r.appliedOpIds).toEqual(["rebind"]);
  });
});

describe("who may change a note", () => {
  it.each([edit("hack"), retag(["joke"]), remove, rebind("h1")])(
    "refuses another member's $kind and surfaces it",
    (op) => {
      const base = stateWith(highlighted);
      const r = applyOperations(base, [op], bob);
      expect(r.rejectedOps).toEqual([{ opId: op.opId, reason: NoteRejectionReason.Forbidden }]);
      expect(r.state.notes).toEqual(base.notes);
    },
  );

  it("lets a group owner remove or rebind another member's note", () => {
    const base = stateWith(highlighted);
    const removed = applyOperations(base, [remove], ownerBob);
    expect(removed.state.notes).toHaveLength(0);
    expect(removed.rejectedOps).toEqual([]);

    const rebound = applyOperations(base, [rebind("h1")], ownerBob);
    expect(rebound.state.notes[0]?.highlights[0]?.anchor).toEqual(epubAnchor("new"));
  });
});

describe("removing notes", () => {
  it("treats removing an already-gone note as a no-op", () => {
    const r = applyOperations(emptyNoteState(), [remove], alice);
    expect(r.rejectedOps).toEqual([]);
    expect(r.appliedOpIds).toEqual(["remove"]);
  });

  it("redacts a note that another note references, keeping its place", () => {
    const state = stateWith(highlighted, addOp("op2", "n2", "see [[1]]"), remove);
    expect(state.notes[0]).toMatchObject({ id: "n1", deletedAt: at, highlights: [], version: 2 });
    expect(state.notes[0]?.body, "the server's zone never reaches the reader").toBe(
      "*This note was deleted*",
    );

    const late = applyOperations(state, [edit("late", { at: "2026-04-04T00:00:00.000Z" })], alice);
    expect(late.rejectedOps, "an edit to it is surfaced, not silent").toEqual([
      { opId: "edit", reason: NoteRejectionReason.Gone },
    ]);
  });

  it("drops a deleted book's notes without reusing their numbers", () => {
    const state = stateWith(addOp("op1", "n1", "gone"), {
      ...addOp("op2", "n2", "keep"),
      sourceId: "kept-book",
    });
    const next = removeSourceNotes(state, "src");
    expect(next.notes.map((note) => note.body)).toEqual(["keep"]);
    expect(next.nextSeq).toBe(3);
  });
});
