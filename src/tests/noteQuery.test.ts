import { describe, expect, it } from "vitest";
import {
  bookTerm,
  filterConversation,
  matchesNoteQuery,
  tagTerm,
  type NoteQuery,
} from "../client/logic/notes/noteQuery.ts";
import type { Note } from "../shared/types/notes.ts";
import { makeNote } from "./fixtures/notes.ts";

const note = (over: Partial<Note>) => makeNote({ author: { id: "alice", name: "Alice" }, ...over });

function query(terms: NoteQuery["terms"], mode: NoteQuery["mode"] = "all"): NoteQuery {
  return { terms, mode };
}

describe("note queries", () => {
  it("combines freeform tags and derived properties", () => {
    const candidate = note({ id: "n", sourceId: "book-2", tags: ["question"] });
    expect(
      matchesNoteQuery(
        candidate,
        query([
          tagTerm("question"),
          bookTerm("book-2"),
          { kind: "property", property: "author", value: "alice", negated: false },
          { kind: "property", property: "type", value: "note", negated: false },
        ]),
      ),
    ).toBe(true);
  });

  it("supports any matching and exclusions", () => {
    const candidate = note({ id: "n", tags: ["thought", "resolved"] });
    expect(
      matchesNoteQuery(candidate, query([tagTerm("question"), tagTerm("thought")], "any")),
    ).toBe(true);
    expect(
      matchesNoteQuery(candidate, query([{ kind: "tag", value: "resolved", negated: true }])),
    ).toBe(false);
  });

  it("shows a matching reply with ancestors and descendants but not sibling branches", () => {
    const notes = [
      note({ id: "root" }),
      note({ id: "match", parent: "root", tags: ["question"] }),
      note({ id: "child", parent: "match" }),
      note({ id: "sibling", parent: "root" }),
    ];
    const result = filterConversation(notes, null, query([tagTerm("question")]));

    expect([...result.conversation.byId.keys()]).toEqual(["root", "match", "child"]);
    expect(result.contextIds).toEqual(new Set(["root", "child"]));
  });

  it("uses source identity for current-book scope", () => {
    const result = filterConversation(
      [note({ id: "one" }), note({ id: "two", sourceId: "book-2" })],
      "book-2",
      query([]),
    );
    expect([...result.conversation.byId.keys()]).toEqual(["two"]);
  });
});
