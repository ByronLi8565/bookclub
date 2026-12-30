import { expect } from "vitest";
import { TINY_PDF, uploadForm } from "../src/fixtures.ts";
import { scenario } from "../src/scenario.ts";
import { readJson } from "../src/surfaces/api.ts";

scenario(
  "Invites · rotating a link revokes the old one and the replacement joins a member",
  {},
  async (ctx) => {
    const api = ctx.need("api");

    const owner = await api.newIdentity();
    const reader = await api.newIdentity();
    const group = await api.createGroup(owner, "Rotating Invite Club");
    const ref = api.refFor(group);

    const staleToken = await api.inviteLink(owner, ref);
    const rotated = await api.request(owner, `/groups/${ref}/invite-link?rotate=1`, {
      method: "POST",
    });
    expect(rotated.status, "a member can replace the club's open invite").toBe(200);
    // SAFETY: the successful rotate response contains the current invite token.
    const { link, token: currentToken } = (await rotated.json()) as { link: string; token: string };
    expect(currentToken, "rotation mints a different token").not.toBe(staleToken);
    const inviteUrl = new URL(link);
    expect(inviteUrl.origin, "the shareable link uses the worker's public origin").toBe(
      new URL(ctx.target.baseUrl).origin,
    );
    expect(inviteUrl.pathname, "the shareable link opens this club").toBe(`/clubs/${ref}`);
    expect(inviteUrl.searchParams.get("invite"), "the shareable link carries the new token").toBe(
      currentToken,
    );

    const staleJoin = await api.request(reader, `/groups/${ref}/join`, {
      method: "POST",
      body: JSON.stringify({ token: staleToken }),
    });
    expect(staleJoin.status, "the replaced link can no longer admit somebody").toBe(403);
    expect(await staleJoin.json(), "the refusal is specifically an invalid invite").toMatchObject({
      error: "bad_invite",
    });

    const joined = await api.join(reader, ref, currentToken);
    expect(joined.memberCount, "the replacement link admits the reader").toBe(2);

    const joinedAgain = await api.join(reader, ref, currentToken);
    expect(joinedAgain.memberCount, "reopening a valid invite does not duplicate membership").toBe(
      2,
    );
  },
);

scenario(
  "Permissions · a member is refused what only admins and owners may do",
  {},
  async (ctx) => {
    const api = ctx.need("api");
    const { owner, member, ref } = await api.clubWithMember("Guarded Club");
    const uploaded = await api.request(owner, `/groups/${ref}/book`, {
      method: "PUT",
      body: uploadForm(TINY_PDF, "application/pdf", "book.pdf"),
    });
    const { hash: sourceId } = await readJson<{ hash: string }>(uploaded, "the owner's book");

    const json = (method: string, body: Record<string, unknown>) => ({
      method,
      body: JSON.stringify(body),
    });
    const guarded: [string, RequestInit][] = [
      ["/title", json("PUT", { title: "Taken over" })],
      ["/book/title", json("PUT", { sourceId, title: "Taken over" })],
      ["/book/parsed-title", json("PUT", { sourceId, title: "Taken over" })],
      [`/book/${sourceId}/metadata`, json("PUT", { author: "Somebody else", wordCount: null })],
      [`/book/${sourceId}`, { method: "DELETE" }],
      [`/members/${member.user.id}/role`, json("PUT", { role: "admin" })],
      ["/backup", {}],
      ["", { method: "DELETE" }],
    ];
    for (const [path, init] of guarded) {
      const refused = await api.request(member, `/groups/${ref}${path}`, init);
      expect(refused.status, `a member's ${init.method ?? "GET"} ${path} is refused`).toBe(403);
      expect(await refused.json()).toMatchObject({ error: "forbidden" });
    }
  },
);
