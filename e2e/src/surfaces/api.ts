import { ulid } from "ulidx";
import type { GroupSummary } from "../../../src/shared/types/groups.ts";
import { groupUrlName } from "../../../src/shared/groupUrls.ts";

export interface Identity {
  readonly user: { id: string; email: string; name: string };
  /** The `bc_session=...` cookie pair, sent on every request this identity makes. */
  readonly cookie: string;
}

export interface ApiSurface {
  /** Mint a fresh, logged-in user with an email of their own. */
  newIdentity(): Promise<Identity>;
  /** Create a group owned by `who`; returns its summary (incl. internal groupId). */
  createGroup(who: Identity, displayName: string): Promise<GroupSummary>;
  /** Create a group with a second identity already in it, joined through its invite. */
  clubWithMember(
    displayName: string,
  ): Promise<{ owner: Identity; member: Identity; group: GroupSummary; ref: string }>;
  /** Get (or create) the group's open invite token. `ref` is the URL ref. */
  inviteLink(who: Identity, ref: string): Promise<string>;
  /** Redeem an invite token as `who`; returns the group summary. */
  join(who: Identity, ref: string, token: string): Promise<GroupSummary>;
  /** The `slug-publicId` URL ref used by the /groups/:ref routes. */
  refFor(group: GroupSummary): string;
  /** Escape hatch for asserting on routes without a helper (raw Response). */
  request(who: Identity | null, path: string, init?: RequestInit): Promise<Response>;
}

export async function expectOk(res: Response, context: string): Promise<void> {
  if (!res.ok) throw new Error(`${context} failed: ${res.status} ${await res.text()}`);
}

export async function readJson<T>(res: Response, context: string): Promise<T> {
  await expectOk(res, context);
  // SAFETY: each caller supplies the response contract for the endpoint it invokes.
  return (await res.json()) as T;
}

/** The `name=value` pair a response set, ready to send back as a `Cookie` header. */
export function cookieFrom(res: Response, name: string): string {
  const set = res.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
  if (!set) throw new Error(`no ${name} cookie set`);
  return set.split(";")[0]!;
}

export async function identityFrom(res: Response, context: string): Promise<Identity> {
  const { user } = await readJson<{ user: Identity["user"] }>(res, context);
  return { user, cookie: cookieFrom(res, "bc_session") };
}

export function makeApiSurface(baseUrl: string): ApiSurface {
  const request: ApiSurface["request"] = (who, path, init = {}) => {
    const headers = new Headers(init.headers);
    if (who) headers.set("Cookie", who.cookie);
    // FormData bodies must keep the boundary content-type fetch generates.
    const stampJson = init.body && !(init.body instanceof FormData) && !headers.has("Content-Type");
    if (stampJson) headers.set("Content-Type", "application/json");
    return fetch(`${baseUrl}${path}`, { ...init, headers });
  };

  const api: ApiSurface = {
    request,

    async newIdentity() {
      const email = `e2e-${ulid().toLowerCase()}@example.com`;
      const res = await request(null, "/auth/start", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      return identityFrom(res, "newIdentity (is DEV_AUTH=true?)");
    },

    async createGroup(who, displayName) {
      const res = await request(who, "/groups", {
        method: "POST",
        body: JSON.stringify({ displayName }),
      });
      const { group } = await readJson<{ group: GroupSummary }>(res, "createGroup");
      return group;
    },

    async clubWithMember(displayName) {
      const owner = await api.newIdentity();
      const member = await api.newIdentity();
      const group = await api.createGroup(owner, displayName);
      const ref = api.refFor(group);
      await api.join(member, ref, await api.inviteLink(owner, ref));
      return { owner, member, group, ref };
    },

    async inviteLink(who, ref) {
      const res = await request(who, `/groups/${ref}/invite-link`, { method: "POST" });
      const { token } = await readJson<{ token: string }>(res, "inviteLink");
      return token;
    },

    async join(who, ref, token) {
      const res = await request(who, `/groups/${ref}/join`, {
        method: "POST",
        body: JSON.stringify({ token }),
      });
      const { group } = await readJson<{ group: GroupSummary }>(res, "join");
      return group;
    },

    refFor(group) {
      return groupUrlName(group);
    },
  };
  return api;
}
