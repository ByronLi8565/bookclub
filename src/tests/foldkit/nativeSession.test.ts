// @vitest-environment jsdom

import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Where Capacitor's own web build of Preferences keeps the token. */
const STORED_TOKEN = "CapacitorStorage.bc_session_token";

// Capacitor decides which platform it is on as it loads, so this has to come
// before anything that imports it.
vi.stubGlobal("CapacitorCustomPlatform", { name: "ios", plugins: {} });

let respond: (request: { path: string; authorization: string | null }) => Promise<Response>;
vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) =>
  respond({
    path: new URL(input).pathname,
    authorization: new Headers(init?.headers).get("authorization"),
  }),
);

const { LoadSession, LoadedSession, NoSession, SignOut, SignedOut } =
  await import("../../client/foldkit/application.ts");
const { setSessionToken } = await import("../../client/logic/net/api.ts");

const user = { id: "reader-1", email: "reader@example.com", name: "Reader" };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Session tokens are stateless, so the server believes one for as long as it is sent. */
const session = (authorization: string | null) =>
  authorization === "Bearer token-1"
    ? json(200, { user })
    : json(401, { _tag: "Unauthenticated", error: "unauthenticated" });

describe("signing out of the native app", () => {
  beforeEach(async () => {
    localStorage.clear();
    await setSessionToken("token-1");
  });

  it.each([
    ["answers", () => Promise.resolve(new Response(null, { status: 204 }))],
    ["cannot be reached", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("stays signed out when the server %s", async (_, signout) => {
    expect(localStorage.getItem(STORED_TOKEN)).toBe("token-1");
    respond = ({ path, authorization }) =>
      path === "/auth/signout" ? signout() : Promise.resolve(session(authorization));
    expect(await Effect.runPromise(LoadSession().effect)).toEqual(LoadedSession({ user }));

    expect(await Effect.runPromise(SignOut().effect)).toEqual(SignedOut());

    expect(localStorage.getItem(STORED_TOKEN)).toBeNull();
    expect(await Effect.runPromise(LoadSession().effect)).toEqual(NoSession());
  });

  it("does not take the token back from a read that was already under way", async () => {
    vi.resetModules();
    const api = await import("../../client/logic/net/api.ts");
    const reading = api.loadSessionToken();
    await api.setSessionToken(null);
    expect(await reading).toBeNull();
    expect(await api.loadSessionToken()).toBeNull();
  });
});
