import { ulid } from "ulidx";
import { expect } from "vitest";
import { scenario } from "../src/scenario.ts";
import { UPLOAD_FILE_FIELD } from "../../src/shared/http/uploads.ts";
import type { NoteOp } from "../../src/shared/types/notes.ts";

const TINY_PDF = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

const noteOp = (sourceId: string, body: string): NoteOp => ({
  opId: ulid(),
  kind: "add",
  noteId: ulid(),
  sourceId,
  body,
  highlights: [],
  createdAt: new Date().toISOString(),
});

scenario(
  "Notes · a socket left open in a deleted club can no longer write to it",
  {},
  async (ctx) => {
    const api = ctx.need("api");
    const notes = ctx.need("notes");
    const owner = await api.newIdentity({ label: "owner" });
    const member = await api.newIdentity({ label: "member" });
    const group = await api.createGroup(owner, "Doomed Club");
    const ref = api.refFor(group);
    await api.join(member, ref, await api.inviteLink(owner, ref));

    const session = await notes.connect(group.groupId, member);
    ctx.onCleanup(() => session.close());

    const deleted = await api.request(owner, `/groups/${ref}`, { method: "DELETE" });
    expect(deleted.status, "the owner deletes the club").toBe(204);

    const late = noteOp("book", "written after the club was deleted");
    expect(
      await session.applyOperations([late]),
      "the club is gone, so the write is refused rather than kept in its data plane",
    ).toEqual({ appliedOpIds: [], rejectedOps: [{ opId: late.opId, reason: "forbidden" }] });
    expect(session.notes().map((note) => note.id)).not.toContain(late.noteId);
  },
);

scenario(
  "Notes · a member demoted to visitor loses write access on their open socket",
  {},
  async (ctx) => {
    const api = ctx.need("api");
    const notes = ctx.need("notes");
    const owner = await api.newIdentity({ label: "owner" });
    const member = await api.newIdentity({ label: "member" });
    const group = await api.createGroup(owner, "Read Only Club");
    const ref = api.refFor(group);
    await api.join(member, ref, await api.inviteLink(owner, ref));

    const session = await notes.connect(group.groupId, member);
    ctx.onCleanup(() => session.close());
    const before = await session.addNote("book", "while still a member");
    expect(before.result.rejectedOps, "a member may write").toEqual([]);

    const demoted = await api.request(owner, `/groups/${ref}/members/${member.user.id}/role`, {
      method: "PUT",
      body: JSON.stringify({ role: "visitor" }),
    });
    expect(demoted.status, "the owner demotes the member").toBe(200);

    const after = noteOp("book", "after the demotion");
    expect(
      await session.applyOperations([after]),
      "the club's current role decides, not the one the socket connected with",
    ).toEqual({ appliedOpIds: [], rejectedOps: [{ opId: after.opId, reason: "forbidden" }] });
  },
);

scenario("Notes · deleting a book removes the notes written about it", {}, async (ctx) => {
  const api = ctx.need("api");
  const notes = ctx.need("notes");
  const owner = await api.newIdentity({ label: "owner" });
  const group = await api.createGroup(owner, "Pruned Club");
  const ref = api.refFor(group);

  const form = new FormData();
  form.append(UPLOAD_FILE_FIELD, new Blob([TINY_PDF], { type: "application/pdf" }), "tiny.pdf");
  const uploaded = await api.request(owner, `/groups/${ref}/book`, { method: "PUT", body: form });
  expect(uploaded.status, "the owner uploads a book").toBe(200);
  // SAFETY: the successful upload response contains the content-addressed source id.
  const { hash: sourceId } = (await uploaded.json()) as { hash: string };

  const session = await notes.connect(group.groupId, owner);
  ctx.onCleanup(() => session.close());
  const { noteId: doomed } = await session.addNote(sourceId, "about the deleted book");
  const { noteId: kept } = await session.addNote("another-book", "about another book");

  const removed = await api.request(owner, `/groups/${ref}/book/${sourceId}`, { method: "DELETE" });
  expect(removed.status, "the owner deletes the book").toBe(200);

  const remaining = await session.waitForNotes((all) => !all.some((note) => note.id === doomed), {
    label: "the deleted book's notes are released",
  });
  expect(
    remaining.map((note) => note.id),
    "notes about other books stay",
  ).toContain(kept);
});
