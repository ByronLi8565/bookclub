import { expect } from "vitest";
import { scenario } from "../src/scenario.ts";
import { ONE_PIXEL_PNG, uploadForm } from "../src/fixtures.ts";

scenario("Notes · an uploaded image is private to club members", {}, async (ctx) => {
  const api = ctx.need("api");
  const owner = await api.newIdentity();
  const reader = await api.newIdentity();
  const outsider = await api.newIdentity();
  const group = await api.createGroup(owner, "Image Notes Club");
  const ref = api.refFor(group);
  const token = await api.inviteLink(owner, ref);
  await api.join(reader, ref, token);

  const upload = await api.request(owner, `/groups/${ref}/images`, {
    method: "POST",
    body: uploadForm(ONE_PIXEL_PNG, "image/png", "pixel.png"),
  });
  expect(upload.status, "a club member can upload a note image").toBe(201);
  // SAFETY: the successful note-image upload response returns its persisted metadata.
  const image = (await upload.json()) as { id: string; contentType: string; size: number };
  expect(image.contentType, "the uploaded object keeps its image content type").toBe("image/png");
  expect(image.size, "the stored object records the uploaded byte size").toBe(
    ONE_PIXEL_PNG.byteLength,
  );

  const memberFetch = await api.request(reader, `/groups/${ref}/images/${image.id}`);
  expect(memberFetch.status, "another club member can fetch the uploaded note image").toBe(200);
  expect(memberFetch.headers.get("Content-Type"), "image responses are served as images").toBe(
    "image/png",
  );
  expect(
    new Uint8Array(await memberFetch.arrayBuffer()),
    "the fetched image bytes are the uploaded image bytes",
  ).toEqual(ONE_PIXEL_PNG);

  const outsiderFetch = await api.request(outsider, `/groups/${ref}/images/${image.id}`);
  expect(outsiderFetch.status, "non-members cannot fetch private note images").toBe(403);
});
