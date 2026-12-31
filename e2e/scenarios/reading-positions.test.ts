import { expect } from "vitest";
import { ONE_PIXEL_PNG, TINY_PDF, uploadForm } from "../src/fixtures.ts";
import { scenario } from "../src/scenario.ts";
import { expectOk, readJson, type Identity } from "../src/surfaces/api.ts";

scenario("Reading position · a reader's places in every book arrive together", {}, async (ctx) => {
  const api = ctx.need("api");
  const { owner, member, group, ref } = await api.clubWithMember("Two Books");
  // Only its bytes identify a book, so the second is the first with some appended.
  const files = [TINY_PDF, new Uint8Array([...TINY_PDF, ...ONE_PIXEL_PNG])];
  const books: string[] = [];
  for (const file of files) {
    const body = uploadForm(file, "application/pdf", "book.pdf");
    const uploaded = await api.request(owner, `/groups/${ref}/book`, { method: "PUT", body });
    books.push((await readJson<{ hash: string }>(uploaded, "upload")).hash);
  }

  for (const [index, sourceId] of books.entries()) {
    const book = { groupId: group.groupId, sourceId };
    const place = { kind: "pdf", page: index + 3, scrollRatio: 0, zoom: 100, percentage: 0.5 };
    const position = { ...book, ...place, updatedAt: new Date().toISOString() };
    const body = JSON.stringify({ ...book, position });
    await expectOk(
      await api.request(owner, "/me/reading-position", { method: "PUT", body }),
      "save",
    );
  }

  const placesOf = async (who: Identity) => {
    const answer = await api.request(who, "/me/reading-positions");
    const { positions } = await readJson<{ positions: { sourceId: string; page: number }[] }>(
      answer,
      "places",
    );
    return Object.fromEntries(positions.map(({ sourceId, page }) => [sourceId, page]));
  };
  expect(await placesOf(owner)).toEqual({ [books[0]!]: 3, [books[1]!]: 4 });
  expect(await placesOf(member), "a clubmate's places are their own").toEqual({});

  const refused = await api.request(null, "/me/reading-positions");
  expect(refused.status, "nobody signed in has no places to ask for").toBe(401);
});
