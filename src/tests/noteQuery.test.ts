import { expect, it } from "vitest";
import { filterConversation, tagTerm } from "../client/logic/notes/noteQuery.ts";
import { makeNote as note } from "./fixtures/notes.ts";

it("shows a matching reply with ancestors and descendants but not sibling branches", () => {
  const notes = [
    note({ id: "root" }),
    note({ id: "match", parent: "root", tags: ["question"] }),
    note({ id: "child", parent: "match" }),
    note({ id: "sibling", parent: "root" }),
  ];
  const result = filterConversation(notes, null, { terms: [tagTerm("question")], mode: "all" });

  expect([...result.conversation.byId.keys()]).toEqual(["root", "match", "child"]);
  expect(result.contextIds).toEqual(new Set(["root", "child"]));
});

it("threads replies oldest first, and shows one whose parent is gone on its own", () => {
  const notes = [
    note({ id: "orphan", parent: "gone", createdAt: "2026-01-04T00:00:00.000Z" }),
    note({ id: "second", parent: "root", createdAt: "2026-01-03T00:00:00.000Z" }),
    note({ id: "first", parent: "root", createdAt: "2026-01-02T00:00:00.000Z" }),
    note({ id: "root" }),
  ];
  const { conversation } = filterConversation(notes, null, { terms: [], mode: "all" });

  expect(conversation.roots.map(({ id }) => id)).toEqual(["root", "orphan"]);
  expect(conversation.childrenOf("root").map(({ id }) => id)).toEqual(["first", "second"]);
});
