import { Schema } from "effect";
import { ApiErrorSchema } from "../types/errors.ts";

const fields = { error: ApiErrorSchema, reason: Schema.optionalKey(Schema.String) };

export const FAILURE_STATUS = {
  BadRequest: 400,
  Unauthenticated: 401,
  Forbidden: 403,
  NotFound: 404,
  Conflict: 409,
  TooLarge: 413,
  RateLimited: 429,
  InternalError: 500,
  ServiceUnavailable: 503,
} as const;

/** An expected failure, answered with the status listed for its tag. */
const Failure =
  <Self>() =>
  <Tag extends keyof typeof FAILURE_STATUS>(tag: Tag) =>
    Schema.TaggedError<Self>()(tag, fields, { httpApiStatus: FAILURE_STATUS[tag] });

export class BadRequest extends Failure<BadRequest>()("BadRequest") {}
export class Unauthenticated extends Failure<Unauthenticated>()("Unauthenticated") {}
export class Forbidden extends Failure<Forbidden>()("Forbidden") {}
export class NotFound extends Failure<NotFound>()("NotFound") {}
export class Conflict extends Failure<Conflict>()("Conflict") {}
export class TooLarge extends Failure<TooLarge>()("TooLarge") {}
export class RateLimited extends Failure<RateLimited>()("RateLimited") {}
export class InternalError extends Failure<InternalError>()("InternalError") {}
export class ServiceUnavailable extends Failure<ServiceUnavailable>()("ServiceUnavailable") {}

export type ApiFailure =
  | BadRequest
  | Unauthenticated
  | Forbidden
  | NotFound
  | Conflict
  | TooLarge
  | RateLimited
  | InternalError
  | ServiceUnavailable;
