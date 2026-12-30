import * as Encoding from "effect/Encoding";
import * as Result from "effect/Result";
import { constantTimeEqualBytes } from "../../shared/crypto.ts";

// Deployed Workers throw above 100,000 PBKDF2 iterations; local workerd does not, so a
// higher count would pass every test and fail in production.
const PBKDF2_ITERATIONS = 100_000;
const HASH_BYTES = 32;
const SALT_BYTES = 16;

export interface PasswordHash {
  hash: string;
  salt: string;
  iterations: number;
}

const encoder = new TextEncoder();

async function derive(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<PasswordHash> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const bits = await derive(password, salt, PBKDF2_ITERATIONS);
  return {
    hash: Encoding.encodeBase64Url(bits),
    salt: Encoding.encodeBase64Url(salt),
    iterations: PBKDF2_ITERATIONS,
  };
}

export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  const salt = Uint8Array.from(Result.getOrThrow(Encoding.decodeBase64Url(stored.salt)));
  const expected = Result.getOrThrow(Encoding.decodeBase64Url(stored.hash));
  return constantTimeEqualBytes(await derive(password, salt, stored.iterations), expected);
}
