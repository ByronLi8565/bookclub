import { afterAll, describe, expect, it, vi } from "vitest";
import { challengeCookie } from "../../server/auth/challenge.ts";
import { mintSessionToken } from "../../server/auth/cookies.ts";
import { bookclubHttpFallback } from "../../server/http/live.ts";
import { REGISTRY_ID } from "../../server/state/registryId.ts";
import type { NoteState } from "../../shared/notes/noteState.ts";
import type { GroupSummary } from "../../shared/types/groups.ts";
import type { StoredReadingPosition } from "../../shared/types/readingPositions.ts";
import { DEFAULT_USER_PREFS, type UserPrefs } from "../../shared/types/userPrefs.ts";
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

  it("answers a malformed field with the code its endpoint documents", async () => {
    const response = await sendSigned(
      workerEnv(),
      "/me/password",
      jsonBody("PUT", JSON.stringify({ password: "short" })),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ _tag: "BadRequest", error: "weak_password" });
  });

  it("answers a body it cannot decode with a generic invalid request", async () => {
    for (const body of ["{", JSON.stringify({ prefs: "none" })]) {
      const response = await sendSigned(workerEnv(), "/me/prefs", jsonBody("PUT", body));
      expect(response.status, body).toBe(400);
      await expect(response.json(), body).resolves.toEqual({ error: "invalid_request" });
    }
  });

  it("serves typed preferences and reading positions through the Worker adapter", async () => {
    const position = {
      kind: "epub" as const,
      cfi: "epubcfi(/6/2)",
      percentage: 0.25,
      groupId: "group-1",
      sourceId: "source-1",
      updatedAt: "2026-08-15T00:00:00.000Z",
    };
    agents.set(user.email, {
      getPrefs: () => DEFAULT_USER_PREFS,
      setPrefs: (prefs: UserPrefs) => prefs,
      getReadingPosition: () => position,
      setReadingPosition: (next: StoredReadingPosition) => next,
    });
    agents.set("group-1", { memberSourceKind: () => ({ ok: true, kind: "epub" }) });
    const get = (path: string) => sendSigned(workerEnv(), path);
    const put = (path: string, body: string) =>
      sendSigned(workerEnv(), path, jsonBody("PUT", body));

    const changedPrefs: UserPrefs = {
      ...DEFAULT_USER_PREFS,
      reader: { ...DEFAULT_USER_PREFS.reader, smartArrows: "off" },
    };
    const movedPosition = { ...position, percentage: 0.5 };

    const getPrefs = await get("/me/prefs");
    const setPrefs = await put("/me/prefs", JSON.stringify({ prefs: changedPrefs }));
    const getPosition = await get("/me/reading-position?groupId=group-1&sourceId=source-1");
    const setPosition = await put(
      "/me/reading-position",
      JSON.stringify({ groupId: "group-1", sourceId: "source-1", position: movedPosition }),
    );

    expect([getPrefs.status, setPrefs.status, getPosition.status, setPosition.status]).toEqual([
      200, 200, 200, 200,
    ]);
    await expect(getPrefs.json()).resolves.toEqual({ prefs: DEFAULT_USER_PREFS });
    await expect(setPrefs.json()).resolves.toEqual({ prefs: changedPrefs });
    await expect(getPosition.json()).resolves.toEqual({ position });
    await expect(setPosition.json()).resolves.toEqual({ position: movedPosition });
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

  it("names the reason a passkey ceremony is refused", async () => {
    const bindings = workerEnv();
    const stored = {
      id: "known",
      publicKey: "",
      counter: 0,
      label: "Laptop",
      createdAt: "2026-08-15T00:00:00.000Z",
    };
    let registrationChallenge: string | null = null;
    agents.set(user.email, {
      listCredentials: () => [],
      takeRegistrationChallenge: () => registrationChallenge,
      getCredentialById: (id: string) => (id === stored.id ? stored : null),
    });
    const challenge = await challengeCookie(user.email, "challenge", bindings.SESSION_HMAC_SECRET);
    const refusal = async (path: string, payload: string, cookie = "") => {
      const response = await sendSigned(bindings, `/auth/passkey/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: payload,
      });
      expect(response.headers.get("set-cookie"), path).toBeNull();
      return [response.status, await response.json()];
    };
    const credential = (id: string) =>
      JSON.stringify({
        response: {
          id,
          rawId: id,
          type: "public-key",
          clientExtensionResults: {},
          response: {
            clientDataJSON: "",
            attestationObject: "",
            authenticatorData: "",
            signature: "",
          },
        },
      });
    const badRequest = (error: string) => [400, { _tag: "BadRequest", error }];

    expect(await refusal("login/options", JSON.stringify({ email: user.email }))).toEqual([
      404,
      { _tag: "NotFound", error: "no_passkeys" },
    ]);
    expect(await refusal("login/verify", credential("known"))).toEqual(
      badRequest("challenge_expired"),
    );
    expect(await refusal("login/verify", credential("unknown"), challenge)).toEqual(
      badRequest("unknown_credential"),
    );
    expect(await refusal("login/verify", credential("known"), challenge)).toEqual(
      badRequest("verification_failed"),
    );
    expect(await refusal("register/verify", credential("new"))).toEqual(
      badRequest("challenge_expired"),
    );
    registrationChallenge = "challenge";
    expect(await refusal("register/verify", credential("new"))).toEqual(
      badRequest("verification_failed"),
    );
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
