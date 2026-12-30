import type { AuthenticatorTransportFuture, WebAuthnCredential } from "@simplewebauthn/server";
import * as Encoding from "effect/Encoding";
import * as Result from "effect/Result";

export const RP_NAME = "Bookclub";

/** Taken from the request, so localhost, the custom domain, and workers.dev each work as a
 *  passkey scope of their own. */
export function rpConfig(requestUrl: string) {
  const url = new URL(requestUrl);
  return { rpID: url.hostname, origin: url.origin };
}

/** A credential as JSON state can hold it: the public key is base64url. */
export interface StoredCredential {
  id: string;
  publicKey: string;
  counter: number;
  transports?: AuthenticatorTransportFuture[];
  label: string;
  createdAt: string;
}

export function toStoredCredential(
  credential: WebAuthnCredential,
  label: string,
): StoredCredential {
  return {
    id: credential.id,
    publicKey: Encoding.encodeBase64Url(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports,
    label,
    createdAt: new Date().toISOString(),
  };
}

export function toWebAuthnCredential(stored: StoredCredential): WebAuthnCredential {
  return {
    id: stored.id,
    publicKey: Uint8Array.from(Result.getOrThrow(Encoding.decodeBase64Url(stored.publicKey))),
    counter: stored.counter,
    transports: stored.transports,
  };
}
