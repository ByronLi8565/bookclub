import { expect } from "vitest";
import { scenario } from "../src/scenario.ts";
import { pdfNoteOp } from "../src/fixtures.ts";

// About 800 bytes a note, like a real one carrying a highlight.
const noteOp = (sourceId: string, index: number) =>
  pdfNoteOp(
    sourceId,
    1 + (index % 300),
    `Note ${index}: ${"a thought that runs on for a while, as notes in a reading club do. ".repeat(6)}`,
  );

const HISTORY = 3000;
const BATCH = 250;

scenario(
  "Notes · a club with a long history keeps taking notes, and sends each reader only what changed",
  { timeout: 180_000 },
  async (ctx) => {
    const api = ctx.need("api");
    const notes = ctx.need("notes");
    const { owner, member, group } = await api.clubWithMember("Long History Club");

    const writer = await notes.connect(group.groupId, owner);
    ctx.onCleanup(() => writer.close());
    for (let start = 0; start < HISTORY; start += BATCH) {
      const ops = Array.from({ length: BATCH }, (_, offset) => noteOp("book", start + offset));
      const result = await writer.applyOperations(ops);
      expect(result.rejectedOps, "every note in a growing history is kept").toEqual([]);
    }
    expect(
      JSON.stringify(writer.notes()).length,
      "the history is larger than one stored value may be",
    ).toBeGreaterThan(2_000_000);

    const reader = await notes.connect(group.groupId, member);
    ctx.onCleanup(() => reader.close());
    expect(reader.notes(), "a member arriving later receives the whole history").toHaveLength(
      HISTORY,
    );

    const latest = noteOp("book", HISTORY);
    expect((await writer.applyOperations([latest])).appliedOpIds).toEqual([latest.opId]);
    await reader.waitForNote(latest.noteId, { label: "the newest note" });
    expect(
      reader
        .broadcasts()
        .at(-1)
        ?.notes.map((note) => note.id),
      "the other reader is sent the one new note, not the history again",
    ).toEqual([latest.noteId]);
  },
);
