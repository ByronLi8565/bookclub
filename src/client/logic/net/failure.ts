import * as HttpClientError from "effect/unstable/http/HttpClientError";
import { FAILURE_STATUS } from "../../../shared/http/errors.ts";

/**
 * Why a request did not answer.
 *
 * The distinction that matters to a reader is whether the server said no or
 * never spoke at all. A "no" is authoritative and replaces whatever this device
 * remembers; silence falls back to it. Collapsing the two is what makes an app
 * sign you out when you walk into a tunnel. "signedout" is the one "no" that
 * signing in answers.
 */
export type ApiFailure = "notfound" | "signedout" | "unreachable" | "refused";

const tagOf = (error: unknown): string | null =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
    ? error._tag
    : null;

const statusOf = (error: unknown): number | null =>
  HttpClientError.isHttpClientError(error) ? (error.response?.status ?? null) : null;

/**
 * A typed error from the API contract carries its own tag; a transport failure
 * carries none because no response was ever decoded. Both shapes are read here
 * rather than at each call site, so a client upgrade that changes one of them
 * has a single place to break.
 */
export const apiFailure = (error: unknown): ApiFailure => {
  const tag = tagOf(error);
  if (tag !== null && tag in FAILURE_STATUS) {
    if (tag === "NotFound") return "notfound";
    return tag === "Unauthenticated" ? "signedout" : "refused";
  }
  const status = statusOf(error);
  if (status === 404) return "notfound";
  if (status === 401) return "signedout";
  if (status === null) return "unreachable";
  return "refused";
};
