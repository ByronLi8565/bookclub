import { ulid } from "ulidx";
import type { GroupSummary } from "../../../src/shared/types/groups.ts";
import { groupUrlName } from "../../../src/shared/groupUrls.ts";

export interface Identity {
  readonly user: { id: string; email: string; name: string };
  /** The `bc_session=...` cookie pair, sent on every request this identity makes. */
  readonly cookie: string;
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

export function makeApiSurface(baseUrl: string) {
  const api = {
    /** A raw call, for asserting on a route without a helper. */
    request(who: Identity | null, path: string, init: RequestInit = {}): Promise<Response> {
      const headers = new Headers(init.headers);
      if (who) headers.set("Cookie", who.cookie);
      // FormData bodies must keep the boundary content-type fetch generates.
      if (init.body && !(init.body instanceof FormData)) {
        headers.set("Content-Type", "application/json");
      }
      return fetch(`${baseUrl}${path}`, { ...init, headers });
    },

    /** Mints a fresh, logged-in user with an email of their own. */
    async newIdentity(): Promise<Identity> {
      const res = await api.request(null, "/auth/start", {
        method: "POST",
        body: JSON.stringify({ email: `e2e-${ulid().toLowerCase()}@example.com` }),
      });
      return identityFrom(res, "newIdentity (is DEV_AUTH=true?)");
    },

    async createGroup(who: Identity, displayName: string): Promise<GroupSummary> {
      const res = await api.request(who, "/groups", {
        method: "POST",
        body: JSON.stringify({ displayName }),
      });
      return (await readJson<{ group: GroupSummary }>(res, "createGroup")).group;
    },

    /** Creates a group with a second identity already in it, joined through its invite. */
    async clubWithMember(displayName: string) {
      const owner = await api.newIdentity();
      const member = await api.newIdentity();
      const group = await api.createGroup(owner, displayName);
      const ref = api.refFor(group);
      await api.join(member, ref, await api.inviteLink(owner, ref));
      return { owner, member, group, ref };
    },

    /** Gets (or creates) the group's open invite token. */
    async inviteLink(who: Identity, ref: string): Promise<string> {
      const res = await api.request(who, `/groups/${ref}/invite-link`, { method: "POST" });
      return (await readJson<{ token: string }>(res, "inviteLink")).token;
    },

    async join(who: Identity, ref: string, token: string): Promise<GroupSummary> {
      const res = await api.request(who, `/groups/${ref}/join`, {
        method: "POST",
        body: JSON.stringify({ token }),
      });
      return (await readJson<{ group: GroupSummary }>(res, "join")).group;
    },

    /** The `slug-publicId` URL ref used by the /groups/:ref routes. */
    refFor: groupUrlName,
  };
  return api;
}
