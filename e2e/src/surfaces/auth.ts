import type { PasskeyInfo } from "../../../src/shared/types/passkeys.ts";
import {
  cookieFrom,
  expectOk,
  identityFrom,
  makeApiSurface,
  readJson,
  type Identity,
} from "./api.ts";
import { SoftwareAuthenticator } from "./webauthn-authenticator.ts";

export function makeAuthSurface(baseUrl: string) {
  const origin = new URL(baseUrl).origin;
  const { request } = makeApiSurface(baseUrl);
  const post = (who: Identity | null, path: string, body?: unknown, headers?: HeadersInit) =>
    request(who, path, { method: "POST", headers, body: JSON.stringify(body) });

  /** Raw password-login response, for asserting on rejection paths. */
  const attemptPassword = (email: string, password: string): Promise<Response> =>
    post(null, "/auth/password", { email, password });

  return {
    setPassword(who: Identity, password: string, currentPassword?: string): Promise<Response> {
      const body = JSON.stringify({ password, currentPassword });
      return request(who, "/me/password", { method: "PUT", body });
    },

    attemptPassword,

    async loginWithPassword(email: string, password: string): Promise<Identity> {
      return identityFrom(await attemptPassword(email, password), "loginWithPassword");
    },

    /** Registers a passkey for a signed-in identity; returns the authenticator to reuse. */
    async registerPasskey(who: Identity, label: string): Promise<SoftwareAuthenticator> {
      const authenticator = new SoftwareAuthenticator();
      const options = await readJson<{ challenge: string; rp: { id: string } }>(
        await post(who, "/auth/passkey/register/options"),
        "register options",
      );
      const response = authenticator.attest(options, origin);
      const verified = await post(who, "/auth/passkey/register/verify", { response, label });
      await expectOk(verified, "register verify");
      return authenticator;
    },

    /** Signs a fresh login challenge; each call of the result submits that same answer. */
    async signPasskeyLogin(
      email: string,
      authenticator: SoftwareAuthenticator,
    ): Promise<() => Promise<Response>> {
      const started = await post(null, "/auth/passkey/login/options", { email });
      const options = await readJson<{ challenge: string; rpId: string }>(started, "login options");
      const cookie = cookieFrom(started, "bc_pk_challenge");
      const response = authenticator.assert(options, origin);
      return () => post(null, "/auth/passkey/login/verify", { response }, { Cookie: cookie });
    },

    async listPasskeys(who: Identity): Promise<PasskeyInfo[]> {
      const res = await request(who, "/me/passkeys");
      return (await readJson<{ passkeys: PasskeyInfo[] }>(res, "listPasskeys")).passkeys;
    },
  };
}
