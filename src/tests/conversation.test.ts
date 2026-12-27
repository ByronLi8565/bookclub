import { describe, expect, it } from "vitest";
import { buildConversation } from "../client/logic/notes/conversation.ts";
import { makeNote as note } from "./fixtures/notes.ts";

describe("buildConversation", () => {
  it("collects top-level notes as roots, oldest first", () => {
    const conv = buildConversation([
      note({ id: "b", createdAt: "2026-01-02T00:00:00.000Z" }),
      note({ id: "a", createdAt: "2026-01-01T00:00:00.000Z" }),
    ]);

    expect(conv.roots.map((n) => n.id)).toEqual(["a", "b"]);
  });

  it("nests replies under their parent, oldest first", () => {
    const conv = buildConversation([
      note({ id: "root" }),
      note({ id: "r2", parent: "root", createdAt: "2026-01-03T00:00:00.000Z" }),
      note({ id: "r1", parent: "root", createdAt: "2026-01-02T00:00:00.000Z" }),
    ]);

    expect(conv.roots.map((n) => n.id)).toEqual(["root"]);
    expect(conv.childrenOf("root").map((n) => n.id)).toEqual(["r1", "r2"]);
  });

  it("treats a reply whose parent is missing as a root", () => {
    const conv = buildConversation([note({ id: "orphan", parent: "gone" })]);

    expect(conv.roots.map((n) => n.id)).toEqual(["orphan"]);
    expect(conv.childrenOf("gone")).toEqual([]);
  });
});
