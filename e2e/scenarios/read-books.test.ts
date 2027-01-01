import { expect } from "vitest";
import { TINY_PDF, uploadForm } from "../src/fixtures.ts";
import { scenario } from "../src/scenario.ts";
import { expectOk, readJson, type Identity } from "../src/surfaces/api.ts";

scenario("Read books · a mark is its reader's own, and the later change wins", {}, async (ctx) => {
  const api = ctx.need("api");
  const { owner, member, group, ref } = await api.clubWithMember("Finished Books");
  const upload = uploadForm(TINY_PDF, "application/pdf", "book.pdf");
  const uploaded = await api.request(owner, `/groups/${ref}/book`, { method: "PUT", body: upload });
  const { hash: sourceId } = await readJson<{ hash: string }>(uploaded, "upload");

  const mark = (who: Identity, read: boolean, second: number, book = sourceId) => {
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const body = JSON.stringify({
      mark: { groupId: group.groupId, sourceId: book, read, updatedAt },
    });
    return api.request(who, "/me/read-books", { method: "PUT", body });
  };
  const readBy = async (who: Identity) => {
    const answer = await api.request(who, "/me/read-books");
    const { marks } = await readJson<{ marks: { sourceId: string; read: boolean }[] }>(
      answer,
      "marks",
    );
    return marks.filter(({ read }) => read).map((one) => one.sourceId);
  };

  await expectOk(await mark(owner, true, 5), "mark as read");
  await expectOk(await mark(owner, false, 1), "an older change from another device");
  expect(await readBy(owner)).toEqual([sourceId]);
  expect(await readBy(member), "a clubmate's marks are their own").toEqual([]);
  await expectOk(await mark(owner, false, 9), "mark as unread");
  expect(await readBy(owner)).toEqual([]);

  const stranger = await api.newIdentity();
  expect((await mark(stranger, true, 5)).status, "only members mark a club's books").toBe(403);
  expect((await mark(owner, true, 5, "missing")).status).toBe(404);
});
