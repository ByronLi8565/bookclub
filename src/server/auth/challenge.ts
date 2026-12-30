import * as Schema from "effect/Schema";
import { cookieValue, secureCookie } from "./cookies.ts";
import { signToken, verifyToken } from "./signedToken.ts";

// No session exists between the two requests of a passkey login, so a signed cookie carries
// the challenge, tied to the email it was made for. A signature cannot be revoked, so the
// account records each challenge it accepts and refuses a second use.
export const CHALLENGE_COOKIE = "bc_pk_challenge";
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

const ChallengePayloadSchema = Schema.Struct({
  email: Schema.String,
  challenge: Schema.String,
  exp: Schema.Number,
});

export async function challengeCookie(
  email: string,
  challenge: string,
  secret: string,
): Promise<string> {
  const token = await signToken({ email, challenge, exp: Date.now() + CHALLENGE_TTL_MS }, secret);
  return secureCookie(CHALLENGE_COOKIE, token, CHALLENGE_TTL_MS);
}

export async function readChallenge(
  cookieHeader: string | null | undefined,
  secret: string,
): Promise<{ email: string; challenge: string; exp: number } | null> {
  const token = cookieValue(cookieHeader, CHALLENGE_COOKIE);
  return token ? await verifyToken(ChallengePayloadSchema, token, secret) : null;
}
