import { describe, expect, it } from "vitest";
import type { Note } from "../shared/types/notes.ts";
import { keepUnchangedNotes } from "../client/logic/notes/stableNotes.ts";

const note = (id: string, body = `body of ${id}`): Note => ({
  id,
  seq: Number(id.replaceAll(/\D/gu, "")) || 1,
  sourceId: "source-1",
  author: { id: "reader", name: "Reader" },
  parent: null,
  body,
  highlights: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  editedAt: null,
  deletedAt: null,
  version: 1,
  tags: ["question"],
});

const copy = (notes: readonly Note[]): Note[] => structuredClone([...notes]);

describe("a notes update arriving as a fresh copy", () => {
  it("keeps the previous object for every note that did not change", () => {
    const before = [note("n1"), note("n2")];
    const after = keepUnchangedNotes(before, [...copy(before), note("n3")]);

    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]?.id).toBe("n3");
  });

  it("takes the new object for a note whose content changed, even without a new version", () => {
    const before = [note("n1"), note("n2")];
    const retagged = copy(before);
    retagged[1] = { ...retagged[1]!, tags: ["answer"] };
    const after = keepUnchangedNotes(before, retagged);

    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
    expect(after[1]?.tags).toEqual(["answer"]);
  });

  it("keeps the previous array when nothing changed at all", () => {
    const before = [note("n1"), note("n2")];

    expect(keepUnchangedNotes(before, copy(before))).toBe(before);
  });

  it("does not keep the previous array when notes were removed or reordered", () => {
    const before = [note("n1"), note("n2")];

    expect(keepUnchangedNotes(before, copy(before).slice(1))).toEqual([before[1]]);
    expect(keepUnchangedNotes(before, copy(before).toReversed())).toEqual([before[1], before[0]]);
    expect(keepUnchangedNotes(before, copy(before).toReversed())).not.toBe(before);
  });
});
