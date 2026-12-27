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

export interface AuthSurface {
  /** Set (or change) a password for an already-signed-in identity. */
  setPassword(who: Identity, password: string, current?: string): Promise<Response>;
  /** Sign in with email + password from a clean client; returns a fresh identity. */
  loginWithPassword(email: string, password: string): Promise<Identity>;
  /** Raw password-login response, for asserting on rejection paths. */
  attemptPassword(email: string, password: string): Promise<Response>;

  /** Register a passkey for a signed-in identity; returns the authenticator to reuse. */
  registerPasskey(who: Identity, label: string): Promise<SoftwareAuthenticator>;
  /** Authenticate with a previously-registered authenticator; returns a fresh identity. */
  loginWithPasskey(email: string, authenticator: SoftwareAuthenticator): Promise<Identity>;
  /** List the signed-in identity's registered passkeys. */
  listPasskeys(who: Identity): Promise<PasskeyInfo[]>;
}

export function makeAuthSurface(baseUrl: string): AuthSurface {
  const origin = new URL(baseUrl).origin;
  const { request } = makeApiSurface(baseUrl);
  const post = (who: Identity | null, path: string, body?: unknown, headers?: HeadersInit) =>
    request(who, path, { method: "POST", headers, body: JSON.stringify(body) });

  const attemptPassword: AuthSurface["attemptPassword"] = (email, password) =>
    post(null, "/auth/password", { email, password });

  return {
    setPassword(who, password, currentPassword) {
      const body = JSON.stringify({ password, currentPassword });
      return request(who, "/me/password", { method: "PUT", body });
    },

    attemptPassword,

    async loginWithPassword(email, password) {
      return identityFrom(await attemptPassword(email, password), "loginWithPassword");
    },

    async registerPasskey(who, label) {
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

    async loginWithPasskey(email, authenticator) {
      const optionsRes = await post(null, "/auth/passkey/login/options", { email });
      const options = await readJson<{ challenge: string; rpId: string }>(
        optionsRes,
        "login options",
      );
      // The login options request set the signed challenge cookie; carry it into
      // the verify request exactly as a browser would.
      const cookie = cookieFrom(optionsRes, "bc_pk_challenge");
      const response = authenticator.assert(options, origin);
      const verified = await post(
        null,
        "/auth/passkey/login/verify",
        { response },
        { Cookie: cookie },
      );
      return identityFrom(verified, "loginWithPasskey");
    },

    async listPasskeys(who) {
      const res = await request(who, "/me/passkeys");
      return (await readJson<{ passkeys: PasskeyInfo[] }>(res, "listPasskeys")).passkeys;
    },
  };
}
