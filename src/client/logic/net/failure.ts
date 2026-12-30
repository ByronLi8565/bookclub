import * as HttpClientError from "effect/unstable/http/HttpClientError";
import { FAILURE_STATUS } from "../../../shared/http/errors.ts";

/** A server that said no is believed; one that never spoke ("unreachable") leaves
 *  this device's copy standing. "signedout" is the "no" that signing in answers. */
export type ApiFailure = "notfound" | "signedout" | "unreachable" | "refused";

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

export const apiErrorCode = (error: unknown): string =>
  typeof error === "object" && error !== null && "error" in error && typeof error.error === "string"
    ? error.error
    : "unknown";
