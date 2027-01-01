import { expect } from "vitest";
import { scenario } from "../src/scenario.ts";
import { TINY_PDF, uploadForm } from "../src/fixtures.ts";

scenario(
  "Notes · a socket left open in a deleted club can no longer write to it",
  {},
  async (ctx) => {
    const api = ctx.need("api");
    const notes = ctx.need("notes");
    const { owner, member, group, ref } = await api.clubWithMember("Doomed Club");

    const session = await notes.connect(group.groupId, member);
    ctx.onCleanup(() => session.close());

    const deleted = await api.request(owner, `/groups/${ref}`, { method: "DELETE" });
    expect(deleted.status, "the owner deletes the club").toBe(204);

    const late = await session.addNote("book", "written after the club was deleted");
    expect(
      late.result,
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
    const { owner, member, group, ref } = await api.clubWithMember("Read Only Club");

    const session = await notes.connect(group.groupId, member);
    ctx.onCleanup(() => session.close());
    const before = await session.addNote("book", "while still a member");
    expect(before.result.rejectedOps, "a member may write").toEqual([]);

    const demoted = await api.request(owner, `/groups/${ref}/members/${member.user.id}/role`, {
      method: "PUT",
      body: JSON.stringify({ role: "visitor" }),
    });
    expect(demoted.status, "the owner demotes the member").toBe(200);

    const after = await session.addNote("book", "after the demotion");
    expect(
      after.result,
      "the club's current role decides, not the one the socket connected with",
    ).toEqual({ appliedOpIds: [], rejectedOps: [{ opId: after.opId, reason: "forbidden" }] });
  },
);

scenario("Notes · deleting a book removes the notes written about it", {}, async (ctx) => {
  const api = ctx.need("api");
  const notes = ctx.need("notes");
  const owner = await api.newIdentity();
  const group = await api.createGroup(owner, "Pruned Club");
  const ref = api.refFor(group);

  const uploaded = await api.request(owner, `/groups/${ref}/book`, {
    method: "PUT",
    body: uploadForm(TINY_PDF, "application/pdf", "tiny.pdf"),
  });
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

scenario("Notes · hiding a note changes who is sent it", {}, async (ctx) => {
  const api = ctx.need("api");
  const notes = ctx.need("notes");
  const { owner, member: author, group, ref } = await api.clubWithMember("Hiding Club");
  const reader = await api.newIdentity();
  await api.join(reader, ref, await api.inviteLink(owner, ref));

  const connect = async (who: typeof owner) => {
    const session = await notes.connect(group.groupId, who);
    ctx.onCleanup(() => session.close());
    return session;
  };
  const [ownerNotes, authorNotes, readerNotes] = await Promise.all(
    [owner, author, reader].map(connect),
  );
  if (!ownerNotes || !authorNotes || !readerNotes) throw new Error("a reader did not connect");
  const { noteId } = await authorNotes.addNote("book", "spoilers");
  const { noteId: replyId } = await authorNotes.addNote("book", "harmless");
  await Promise.all(
    [ownerNotes, readerNotes].map((session) => session.waitForNote(replyId, { label: "notes" })),
  );

  const hide = (
    session: typeof ownerNotes,
    audience: "me" | "club",
    hidden = true,
    opId = crypto.randomUUID(),
  ) => session.applyOperations([{ opId, kind: "hide", noteId, audience, hidden }]);
  const isGone = (all: { id: string }[]) => !all.some((note) => note.id === noteId);

  expect((await hide(readerNotes, "me")).rejectedOps, "anyone may hide for themselves").toEqual([]);
  await readerNotes.waitForNote(noteId, {
    label: "the reader's own mark",
    until: (note) => note.hiddenBy?.join() === reader.user.id,
  });
  for (const session of [await connect(owner), await connect(author)]) {
    const [seen] = session.notes().filter((note) => note.id === noteId);
    expect(seen, "nobody else is told who hid it").toMatchObject({ body: "spoilers" });
    expect(seen).not.toHaveProperty("hiddenBy");
  }
  await hide(readerNotes, "me", false);

  for (const session of [readerNotes, authorNotes]) {
    const refused = await hide(session, "club");
    expect(refused.rejectedOps, "members hide only for themselves").toMatchObject([
      { reason: "forbidden" },
    ]);
  }

  expect((await hide(ownerNotes, "club")).rejectedOps).toEqual([]);
  await readerNotes.waitForNotes(isGone, { label: "the note leaves an open reader" });
  expect(readerNotes.notes().map((note) => note.id)).toEqual([replyId]);
  expect(isGone((await connect(reader)).notes()), "a new connection is not sent it").toBe(true);
  const own = (await connect(author)).notes().find((note) => note.id === noteId);
  expect(own, "its author still has it").toMatchObject({ body: "spoilers" });
  expect(own, "and is not told").not.toHaveProperty("hiddenForClub");

  const promoted = await api.request(owner, `/groups/${ref}/members/${reader.user.id}/role`, {
    method: "PUT",
    body: JSON.stringify({ role: "admin" }),
  });
  expect(promoted.status, "the owner makes the reader an admin").toBe(200);
  // Any commit tells an open reader that theirs is now another view of the notes.
  await authorNotes.addNote("book", "later");
  const hiddenNote = await readerNotes.waitForNote(noteId, { label: "admins see what is hidden" });
  expect(hiddenNote.hiddenForClub).toBe(true);
  expect((await hide(readerNotes, "club", false)).rejectedOps, "admins may unhide").toEqual([]);
  await readerNotes.waitForNote(noteId, {
    label: "the note comes back",
    until: (note) => !note.hiddenForClub,
  });
  expect(
    readerNotes.notes().map((note) => note.id),
    "in its old place",
  ).toEqual([noteId, replyId, expect.any(String)]);
});
