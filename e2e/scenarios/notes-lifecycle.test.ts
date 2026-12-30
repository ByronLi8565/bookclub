import { ulid } from "ulidx";
import { expect } from "vitest";
import { scenario } from "../src/scenario.ts";

scenario(
  "Notes · two members converge through reply, edit, replay, and delete",
  {},
  async (ctx) => {
    const api = ctx.need("api");
    const notes = ctx.need("notes");

    const { owner, member: reader, group } = await api.clubWithMember("Note Lifecycle Club");

    const ownerSession = await notes.connect(group.groupId, owner);
    ctx.onCleanup(() => ownerSession.close());
    const readerSession = await notes.connect(group.groupId, reader);
    ctx.onCleanup(() => readerSession.close());

    await readerSession.waitForPresence((present) => present.length === 2, {
      label: "both members present",
    });

    const highlight = {
      id: ulid(),
      sourceId: "shared-book",
      anchor: { kind: "epub-cfi" as const, value: "epubcfi(/6/2)" },
      quote: { type: "TextQuoteSelector" as const, exact: "First draft", prefix: "", suffix: "" },
      createdAt: new Date().toISOString(),
    };
    const { noteId: parentId } = await ownerSession.addNote("shared-book", "First draft", [
      highlight,
    ]);
    const delivered = await readerSession.waitForNote(parentId, {
      label: "the owner's note reaches the reader",
    });
    expect(delivered, "the server stamps the author and the club's first number").toMatchObject({
      author: { id: owner.user.id },
      seq: 1,
    });

    const tagOp = {
      opId: ulid(),
      kind: "update-tags" as const,
      noteId: parentId,
      add: ["theme"],
      remove: [],
    };
    await ownerSession.applyOperations([tagOp]);
    const tagged = await readerSession.waitForNote(parentId, {
      label: "the note tag reaches the reader",
      until: (note) => note.tags?.includes("theme") === true,
    });
    expect(tagged, "tags and highlight anchors converge").toMatchObject({
      tags: ["theme"],
      highlights: [highlight],
    });

    const replyId = ulid();
    const replyOp = {
      opId: ulid(),
      kind: "reply" as const,
      noteId: replyId,
      sourceId: "shared-book",
      parent: parentId,
      body: "Reader response",
      createdAt: new Date().toISOString(),
    };
    const replyResult = await readerSession.applyOperations([replyOp]);
    expect(replyResult, "the reader's reply is accepted").toEqual({
      appliedOpIds: [replyOp.opId],
      rejectedOps: [],
    });

    const deliveredReply = await ownerSession.waitForNote(replyId, {
      label: "the reply reaches the owner",
    });
    expect(
      deliveredReply,
      "the reply keeps its thread relationship and is stamped to the reader",
    ).toMatchObject({ parent: parentId, body: "Reader response", author: { id: reader.user.id } });

    const replayResult = await readerSession.applyOperations([replyOp]);
    expect(replayResult, "replaying an acknowledged operation is an idempotent success").toEqual({
      appliedOpIds: [replyOp.opId],
      rejectedOps: [],
    });

    const forbiddenEdit = {
      opId: ulid(),
      kind: "edit" as const,
      noteId: parentId,
      body: "Reader overwrote the owner",
      at: new Date(Date.now() + 1_000).toISOString(),
    };
    expect(
      await readerSession.applyOperations([forbiddenEdit]),
      "a member cannot edit another member's note",
    ).toEqual({
      appliedOpIds: [],
      rejectedOps: [{ opId: forbiddenEdit.opId, reason: "forbidden" }],
    });

    const ownerEdit = {
      opId: ulid(),
      kind: "edit" as const,
      noteId: parentId,
      body: "Owner revision",
      at: new Date(Date.now() + 2_000).toISOString(),
    };
    await ownerSession.applyOperations([ownerEdit]);
    const edited = await readerSession.waitForNote(parentId, {
      label: "the owner's edit reaches the reader",
      until: (note) => note.body === "Owner revision",
    });
    expect(edited.version, "the shared note advances to its next revision").toBe(3);

    const removeOp = {
      opId: ulid(),
      kind: "remove" as const,
      noteId: parentId,
      at: new Date(Date.now() + 3_000).toISOString(),
    };
    await ownerSession.applyOperations([removeOp]);
    const afterDelete = await readerSession.waitForNotes(
      (all) => all.some((note) => note.id === parentId && note.deletedAt !== null),
      { label: "the deletion reaches the reader" },
    );
    expect(
      afterDelete.find((note) => note.id === parentId),
      "a parent with replies remains as a tombstone so the conversation stays intact",
    ).toMatchObject({ id: parentId, deletedAt: removeOp.at, version: 4 });
    expect(
      afterDelete.find((note) => note.id === replyId)?.body,
      "deleting the parent preserves the reader's reply",
    ).toBe("Reader response");

    ownerSession.close();
    const remaining = await readerSession.waitForPresence((present) => present.length === 1, {
      label: "the owner leaves presence after disconnecting",
    });
    expect(remaining).toMatchObject([{ id: reader.user.id, role: "member" }]);
  },
);
