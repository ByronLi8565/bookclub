import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";

// Plays the part of a browser and platform authenticator in a passkey ceremony: an
// ES256 key, "none" attestation, and DER signatures, in the JSON a client would POST.

// Minimal CBOR: only the shapes and sub-256 lengths an attestation object needs.
const head = (major: number, value: number): Buffer =>
  value < 24 ? Buffer.of((major << 5) | value) : Buffer.of((major << 5) | 24, value);
const cborInt = (n: number): Buffer => (n < 0 ? head(1, -1 - n) : head(0, n));
const cborBytes = (b: Buffer): Buffer => Buffer.concat([head(2, b.length), b]);
const cborText = (s: string): Buffer => Buffer.concat([head(3, s.length), Buffer.from(s)]);
const cborMap = (pairs: [Buffer, Buffer][]): Buffer =>
  Buffer.concat([head(5, pairs.length), ...pairs.flat()]);

const sha256 = (data: string | Buffer): Buffer => createHash("sha256").update(data).digest();

export class SoftwareAuthenticator {
  private readonly keyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  private readonly id: string;

  constructor(private readonly credentialId = randomBytes(32)) {
    this.id = credentialId.toString("base64url");
  }

  /** Claims this passkey's id without holding its private key. */
  impostor(): SoftwareAuthenticator {
    return new SoftwareAuthenticator(this.credentialId);
  }

  private coseKey(): Buffer {
    const { x, y } = this.keyPair.publicKey.export({ format: "jwk" });
    return cborMap([
      [cborInt(1), cborInt(2)], // kty: EC2
      [cborInt(3), cborInt(-7)], // alg: ES256
      [cborInt(-1), cborInt(1)], // crv: P-256
      [cborInt(-2), cborBytes(Buffer.from(x!, "base64url"))], // x
      [cborInt(-3), cborBytes(Buffer.from(y!, "base64url"))], // y
    ]);
  }

  private clientDataJSON(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  private authenticatorData(rpId: string, flags: number): Buffer {
    // Synced passkeys always report a zero signature counter, so it cannot catch a replay.
    const counter = Buffer.alloc(4);
    return Buffer.concat([sha256(rpId), Buffer.of(flags), counter]);
  }

  attest(
    options: { challenge: string; rp: { id: string } },
    origin: string,
  ): RegistrationResponseJSON {
    const authData = Buffer.concat([
      this.authenticatorData(options.rp.id, 0x45), // UP | UV | AT
      Buffer.alloc(16), // aaguid
      Buffer.of(0, this.credentialId.length),
      this.credentialId,
      this.coseKey(),
    ]);
    const attestationObject = cborMap([
      [cborText("fmt"), cborText("none")],
      [cborText("attStmt"), cborMap([])],
      [cborText("authData"), cborBytes(authData)],
    ]);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: this.clientDataJSON("webauthn.create", options.challenge, origin).toString(
          "base64url",
        ),
        attestationObject: attestationObject.toString("base64url"),
        transports: ["internal"],
      },
      clientExtensionResults: {},
    };
  }

  assert(options: { challenge: string; rpId: string }, origin: string): AuthenticationResponseJSON {
    const authData = this.authenticatorData(options.rpId, 0x05); // UP | UV
    const clientDataJSON = this.clientDataJSON("webauthn.get", options.challenge, origin);
    const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        authenticatorData: authData.toString("base64url"),
        signature: sign("sha256", signed, this.keyPair.privateKey).toString("base64url"),
      },
      clientExtensionResults: {},
    };
  }
}
