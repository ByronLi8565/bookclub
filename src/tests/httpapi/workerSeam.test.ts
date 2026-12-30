import { afterAll, describe, expect, it, vi } from "vitest";
import { mintSessionToken } from "../../server/auth/cookies.ts";
import { bookclubHttpFallback } from "../../server/http/live.ts";
import { REGISTRY_ID } from "../../server/state/registryId.ts";
import type { NoteState } from "../../shared/notes/noteState.ts";
import type { GroupSummary } from "../../shared/types/groups.ts";
import { DEFAULT_USER_PREFS } from "../../shared/types/userPrefs.ts";
import { makeNote } from "../fixtures/notes.ts";
import { jsonBody, reader as user, send, sendSigned, workerEnv } from "../fixtures/worker.ts";

// The `agents` SDK resolves Durable Object stubs through a module-level
// `getAgentByName` that every server handler imports directly, so there is no
// injection point to stand in for. Replacing that hard-wired import with an
// injectable locator is a server-wide refactor tracked separately; until then
// this seam test substitutes the module.
const agents = vi.hoisted(() => new Map<string, object>());
// oxlint-disable-next-line anti-slop/no-module-mocking
vi.mock("agents", () => ({
  getAgentByName: (_namespace: DurableObjectNamespace, name: string) => agents.get(name),
}));

const API_PREFIXES = ["/auth", "/me", "/users", "/groups", "/admin"] as const;

afterAll(bookclubHttpFallback.dispose);

describe("Bookclub Worker HttpApi seam", () => {
  it("does not authenticate structured HTTP with a query token", async () => {
    const bindings = workerEnv();
    const token = await mintSessionToken(bindings, user);

    agents.set("reader@example.com", { getPrefs: () => DEFAULT_USER_PREFS });
    const byQuery = await send(bindings, `/me/prefs?token=${token}`);
    expect(byQuery.status, "a URL is logged and shared, so it is never a credential").toBe(401);
    const byBearer = await send(bindings, "/me/prefs", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(byBearer.status, "the native app's bearer header still signs in").toBe(200);
  });

  it("owns bare and nested API prefixes with a JSON 404", async () => {
    for (const prefix of API_PREFIXES) {
      for (const path of [prefix, `${prefix}/missing`]) {
        const response = await send(workerEnv(), path);
        // `/groups` is itself a route, so an anonymous caller is refused before any 404.
        const groupsRoute = path.startsWith("/groups");
        expect(response.status, path).toBe(groupsRoute ? 401 : 404);
        await expect(response.json(), path).resolves.toEqual(
          groupsRoute
            ? { _tag: "Unauthenticated", error: "unauthenticated" }
            : { error: "not_found" },
        );
      }
    }
  });

  it("answers a body it cannot decode with a generic invalid request", async () => {
    for (const body of ["{", JSON.stringify({ prefs: "none" })]) {
      const response = await sendSigned(workerEnv(), "/me/prefs", jsonBody("PUT", body));
      expect(response.status, body).toBe(400);
      await expect(response.json(), body).resolves.toEqual({ error: "invalid_request" });
    }
  });

  it("lets the native app's origin through its preflight", async () => {
    const response = await send(workerEnv(), "/me/prefs", {
      method: "OPTIONS",
      headers: { origin: "capacitor://localhost", "access-control-request-method": "GET" },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("capacitor://localhost");
  });

  it("authenticates before decoding protected account input", async () => {
    for (const [path, init] of [
      ["/me/prefs", { method: "PUT", body: "{" }],
      ["/me/reading-position", {}],
      ["/me/reading-position", { method: "PUT", body: "{" }],
    ] as const) {
      const response = await send(workerEnv(), path, init);
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({ error: "unauthenticated" });
    }
  });

  it("restores a backup whose notes outlived a book and an image", async () => {
    const imageId = "01JH0000000000000000000000";
    const club: GroupSummary = {
      groupId: "group-backup",
      slug: "club",
      publicId: "backup",
      displayName: "Club",
      ownerId: user.id,
      sources: [],
      bookTitles: {},
      sourceMeta: {},
      memberCount: 1,
    };
    const notes = [
      makeNote({ sourceId: "deleted-book", body: `Kept words\n\n[[image:${imageId}]]` }),
    ];
    const imported = vi.fn<(state: NoteState) => void>();
    const access = { ok: true, role: "owner", summary: club };
    agents.set(REGISTRY_ID, { resolvePublicId: () => club.groupId });
    agents.set(club.groupId, {
      dataAccess: () => access,
      exportState: () => ({ notes, nextSeq: 2 }),
      importState: imported,
    });
    const stored = new Set<string>();
    const bindings = Object.assign(workerEnv(), {
      IMAGES: {
        get: () => Promise.resolve(null),
        list: () => ({
          objects: [...stored].map((key) => ({ key, size: 1, uploaded: new Date(0) })),
          truncated: false,
        }),
        delete: (keys: string[]) => {
          for (const key of keys) stored.delete(key);
        },
      },
    });
    const request = (init?: { method: string; body: FormData }) =>
      sendSigned(bindings, "/groups/club-backup/backup", init);

    const exported = await request();
    expect(exported.status).toBe(200);
    // The image may be back by the time an older backup is restored over it.
    stored.add(`${club.groupId}/${imageId}`).add(`${club.groupId}/unused`);
    const form = new FormData();
    form.set("file", new File([await exported.arrayBuffer()], "club.bookclub"));
    const restored = await request({ method: "PUT", body: form });

    expect(restored.status).toBe(200);
    expect(imported).toHaveBeenCalledWith({ notes, nextSeq: 2, appliedOpIds: [] });
    expect([...stored]).toEqual([`${club.groupId}/${imageId}`]);
  });
});
