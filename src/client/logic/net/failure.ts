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

/**
 * A typed error from the API contract carries its own tag; a transport failure
 * carries none because no response was ever decoded. Both shapes are read here
 * rather than at each call site, so a client upgrade that changes one of them
 * has a single place to break.
 */
const statusOf = (error: unknown): number | undefined => {
  const tag = typeof error === "object" && error !== null && "_tag" in error ? error._tag : null;
  const contractStatus = Object.entries(FAILURE_STATUS).find(([known]) => known === tag)?.[1];
  if (contractStatus !== undefined) return contractStatus;
  return HttpClientError.isHttpClientError(error) ? error.response?.status : undefined;
};

export const apiFailure = (error: unknown): ApiFailure => {
  const status = statusOf(error);
  if (status === undefined) return "unreachable";
  if (status === 404) return "notfound";
  return status === 401 ? "signedout" : "refused";
};

/** The code a refusal names, which the forms turn into a sentence. */
export const apiErrorCode = (error: unknown): string =>
  typeof error === "object" && error !== null && "error" in error && typeof error.error === "string"
    ? error.error
    : "unknown";
