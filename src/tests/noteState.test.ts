import { describe, expect, it } from "vitest";
import {
  applyOperations,
  emptyNoteState,
  removeSourceNotes,
  type ApplyContext,
} from "../shared/notes/noteState.ts";
import { epubAnchor, NoteRejectionReason, type NoteOp } from "../shared/types/notes.ts";
import { addOp } from "./fixtures/notes.ts";

const alice: ApplyContext = { author: { id: "u-alice", name: "Alice" }, isOwner: false };
const bob: ApplyContext = { author: { id: "u-bob", name: "Bob" }, isOwner: false };
const at = "2026-03-03T00:00:00.000Z";
const removeOp: NoteOp = { opId: "remove", kind: "remove", noteId: "n1", at };

describe("a note's stored shape", () => {
  it("has no tags key when the note is untagged", () => {
    const { state } = applyOperations(emptyNoteState(), [addOp("op1", "n1", "hi")], alice);
    expect(state.notes[0]).not.toHaveProperty("tags");
  });

  it("records when an edit was made and bumps the version", () => {
    const { state } = applyOperations(
      emptyNoteState(),
      [
        addOp("op1", "n1", "before"),
        { opId: "op2", kind: "edit", noteId: "n1", body: "after", at },
      ],
      alice,
    );
    expect(state.notes[0]).toMatchObject({ body: "after", editedAt: at, version: 2 });
  });
});

describe("removing notes", () => {
  it("refuses another member's note", () => {
    const base = applyOperations(emptyNoteState(), [addOp("op1", "n1", "mine")], alice).state;
    const result = applyOperations(base, [removeOp], bob);
    expect(result.rejectedOps).toEqual([{ opId: "remove", reason: NoteRejectionReason.Forbidden }]);
    expect(result.state.notes).toEqual(base.notes);
  });

  it("redacts a note that another note references, keeping its place", () => {
    const target: NoteOp = {
      ...addOp("op1", "n1", "target"),
      highlights: [
        {
          id: "h1",
          sourceId: "src",
          anchor: epubAnchor("cfi"),
          quote: { type: "TextQuoteSelector", exact: "x", prefix: "", suffix: "" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    const { state } = applyOperations(
      emptyNoteState(),
      [target, addOp("op2", "n2", "see [[1]]"), removeOp],
      alice,
    );
    expect(state.notes[0]).toMatchObject({ id: "n1", deletedAt: at, highlights: [], version: 2 });
    expect(state.notes[0]?.body, "the server's zone never reaches the reader").toBe(
      "*This note was deleted*",
    );
    expect(state.notes[0]?.body, "the original text is gone").not.toContain("target");
  });

  it("drops a deleted book's notes without reusing their numbers", () => {
    const { state } = applyOperations(
      emptyNoteState(),
      [addOp("op1", "n1", "gone"), { ...addOp("op2", "n2", "keep"), sourceId: "kept-book" }],
      alice,
    );
    const next = removeSourceNotes(state, "src");
    expect(next.notes.map((note) => note.body)).toEqual(["keep"]);
    expect(next.nextSeq).toBe(3);
  });
});
