import { describe, expect, it } from "vitest";
import type { Note } from "../shared/types/notes.ts";
import type { NoteState } from "../shared/notes/noteState.ts";
import { applyNoteChanges, diffNotes, type NoteChanges } from "../shared/notes/noteSync.ts";

const note = (seq: number, body = `note ${seq}`): Note => ({
  id: `n${seq}`,
  seq,
  sourceId: "source-1",
  author: { id: "reader", name: "Reader" },
  parent: null,
  body,
  highlights: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  editedAt: null,
  deletedAt: null,
  version: 1,
});

const held: NoteState = { notes: [note(1), note(2)], nextSeq: 3, appliedOpIds: ["op1", "op2"] };
const at = (rev: number) => ({ epoch: "history-1", rev });

const changes = (overrides: Partial<NoteChanges>): NoteChanges => ({
  epoch: "history-1",
  baseRev: 4,
  rev: 5,
  notes: [],
  removedIds: [],
  appliedOpIds: [],
  nextSeq: 3,
  ...overrides,
});

describe("a reader's copy of a club's notes", () => {
  it("takes a commit made right after the revision it holds", () => {
    const outcome = applyNoteChanges(
      held,
      at(4),
      changes({
        notes: [note(2, "edited"), note(3)],
        removedIds: ["n1"],
        appliedOpIds: ["op3"],
        nextSeq: 4,
      }),
    );

    expect(outcome.kind).toBe("applied");
    if (outcome.kind !== "applied") return;
    expect(outcome.state.notes.map((n) => n.body)).toEqual(["edited", "note 3"]);
    expect(outcome.state.appliedOpIds).toEqual(["op1", "op2", "op3"]);
    expect(outcome.state.nextSeq).toBe(4);
    expect(outcome.cursor).toEqual(at(5));
  });

  it("takes changes counted from before what it holds, since each note in them is current", () => {
    const outcome = applyNoteChanges(
      held,
      at(4),
      changes({ baseRev: 2, notes: [note(2, "edited")] }),
    );

    expect(outcome.kind).toBe("applied");
    if (outcome.kind !== "applied") return;
    expect(outcome.state.notes.map((n) => n.body)).toEqual(["note 1", "edited"]);
  });

  it("ignores changes it already has", () => {
    expect(applyNoteChanges(held, at(5), changes({})).kind).toBe("stale");
    expect(applyNoteChanges(held, at(5), changes({ baseRev: null, rev: 5 })).kind).toBe("stale");
  });

  it("reports a gap when changes start after the revision it holds", () => {
    expect(applyNoteChanges(held, at(3), changes({ baseRev: 4 })).kind).toBe("gap");
  });

  it("reports a gap for changes to another history, and has none to fold before its first copy", () => {
    expect(applyNoteChanges(held, at(4), changes({ epoch: "history-2" })).kind).toBe("gap");
    expect(applyNoteChanges(held, null, changes({})).kind).toBe("gap");
  });

  it("replaces everything with a whole history, whatever it held", () => {
    const outcome = applyNoteChanges(
      held,
      at(9),
      changes({ epoch: "history-2", baseRev: null, rev: 1, notes: [note(7)], appliedOpIds: [] }),
    );

    expect(outcome.kind).toBe("applied");
    if (outcome.kind !== "applied") return;
    expect(outcome.state.notes.map((n) => n.id)).toEqual(["n7"]);
    expect(outcome.cursor).toEqual({ epoch: "history-2", rev: 1 });
  });
});

describe("what a commit changed", () => {
  it("is the notes that are not the same objects as before, and the ones that are gone", () => {
    const [first, second] = held.notes;
    const edited = { ...second!, body: "edited" };
    const added = note(3);

    expect(diffNotes(held.notes, [edited, added])).toEqual({
      changed: [edited, added],
      removedIds: [first!.id],
    });
    expect(diffNotes(held.notes, held.notes)).toEqual({ changed: [], removedIds: [] });
  });
});
