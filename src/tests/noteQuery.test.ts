import { expect, it } from "vitest";
import { inBookOrder } from "../client/logic/notes/conversation.ts";
import { filterConversation, tagTerm } from "../client/logic/notes/noteQuery.ts";
import { epubAnchor, pdfAnchor, type HighlightAnchor } from "../shared/types/notes.ts";
import { makeHighlight, makeNote as note } from "./fixtures/notes.ts";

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

const line = (y: number) => [{ x: 0.1, y, width: 0.5, height: 0.02 }];

it.each<[string, HighlightAnchor[]]>([
  ["a PDF", [pdfAnchor(2, line(0.8)), pdfAnchor(10, line(0.1)), pdfAnchor(10, line(0.4))]],
  [
    "an EPUB",
    [
      epubAnchor("epubcfi(/6/8[ch^]9]!/4/2/1:9)"),
      epubAnchor("epubcfi(/6/8!/4/2,/1:20,/3:2)"),
      epubAnchor("epubcfi(/6/8!/4/10/1:0)"),
      epubAnchor("epubcfi(/6/12!/4/2/1:0)"),
    ],
  ],
])("orders the conversations of %s by place, and the placeless last", (_kind, anchors) => {
  const placed = anchors.map((anchor, index) =>
    note({ id: `${index}`, highlights: [makeHighlight({ anchor })] }),
  );
  const unreadable = note({
    id: "unreadable",
    highlights: [makeHighlight({ anchor: epubAnchor("chapter 3") })],
  });
  const ordered = inBookOrder([note({ id: "placeless" }), unreadable, ...placed.toReversed()]);
  expect(ordered.map(({ id }) => id)).toEqual([
    ...placed.map(({ id }) => id),
    "placeless",
    "unreadable",
  ]);
});
