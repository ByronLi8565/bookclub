import { expect } from "vitest";
import { TINY_PDF, uploadForm } from "../src/fixtures.ts";
import { scenario } from "../src/scenario.ts";
import { expectOk, readJson, type Identity } from "../src/surfaces/api.ts";

scenario(
  "Read books · the later change wins, and a club sees only marks its members share",
  {},
  async (ctx) => {
    const api = ctx.need("api");
    const { owner, member, group, ref } = await api.clubWithMember("Finished Books");
    const upload = uploadForm(TINY_PDF, "application/pdf", "book.pdf");
    const uploaded = await api.request(owner, `/groups/${ref}/book`, {
      method: "PUT",
      body: upload,
    });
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
    const readersFor = async (who: Identity) => {
      const answer = await api.request(who, `/groups/${ref}/readers`);
      const { readers } = await readJson<{ readers: { id: string; sourceIds: string[] }[] }>(
        answer,
        "readers",
      );
      return readers.filter(({ sourceIds }) => sourceIds.includes(sourceId)).map(({ id }) => id);
    };
    const share = async (who: Identity, shareReadBooks?: boolean) => {
      const answer = await api.request(who, "/me/prefs");
      const { prefs } = await readJson<{ prefs: { reader: object } }>(answer, "prefs");
      // Without a value this is an app from before the preference existed.
      const body = JSON.stringify({
        prefs: { ...prefs, reader: { ...prefs.reader, shareReadBooks } },
      });
      await expectOk(await api.request(who, "/me/prefs", { method: "PUT", body }), "prefs");
    };
    expect(await readersFor(member), "an unread book has no readers").toEqual([]);
    await expectOk(await mark(owner, true, 10), "mark as read again");
    expect(await readersFor(member), "the club sees who finished a book").toEqual([owner.user.id]);
    await share(owner, false);
    expect(await readersFor(member), "a reader may keep it to themselves").toEqual([]);
    await share(owner);
    expect(await readersFor(member), "an older app does not undo that").toEqual([]);
    await share(owner, true);
    expect(await readersFor(member)).toEqual([owner.user.id]);
    expect((await api.request(stranger, `/groups/${ref}/readers`)).status).toBe(403);

    expect((await mark(stranger, true, 5)).status, "only members mark a club's books").toBe(403);
    expect((await mark(owner, true, 5, "missing")).status).toBe(404);
  },
);
