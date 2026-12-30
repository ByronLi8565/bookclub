import { mintSessionToken } from "../../server/auth/cookies.ts";
import type { Env } from "../../server/env.ts";
import { bookclubHttpFallback } from "../../server/http/live.ts";

export const reader = {
  id: "user-1",
  email: "reader@example.com",
  displayName: "Reader",
  groupIds: [],
  createdAt: "2026-08-15T00:00:00.000Z",
};

/** Stands in for every Durable Object, by the name it is addressed with. */
export const agents = new Map<string, object>();
const namespace = { getByName: (name: string) => agents.get(name) };

export const workerEnv = (): Env =>
  Object.assign(Object.create(null), {
    SESSION_HMAC_SECRET: "test-secret",
    AuthAgent: namespace,
    GroupAgent: namespace,
    GroupRegistry: namespace,
    NoteAgent: namespace,
  });

/** Calls the Worker with no credentials beyond those in `init`. */
export const send = (env: Env, path: string, init?: RequestInit): Promise<Response> =>
  bookclubHttpFallback.handler(new Request(`https://bookclub.test${path}`, init), env);

/** Calls the Worker as the installed app does, with the reader's session as a bearer token. */
export const sendSigned = async (
  env: Env,
  path: string,
  { headers, ...init }: RequestInit & { headers?: Record<string, string>; duplex?: "half" } = {},
): Promise<Response> =>
  await send(env, path, {
    ...init,
    headers: { authorization: `Bearer ${await mintSessionToken(env, reader)}`, ...headers },
  });

export const jsonBody = (method: string, body: string) => ({
  method,
  headers: { "content-type": "application/json" },
  body,
});
