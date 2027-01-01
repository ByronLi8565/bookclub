import { Effect, Schema, SchemaGetter, SchemaIssue } from "effect";
import { normalizeEmail } from "../email.ts";
import { MAX_DISPLAY_NAME_LENGTH } from "../types/profiles.ts";
import { type ApiFailure, BadRequest, NotFound } from "./errors.ts";

/** Names the failure a malformed field answers with, in place of a bare 400. */
export const FAILURE_ANNOTATION = "bookclub/failure";

export const MAX_GROUP_TITLE_LENGTH = 100;
const MIN_PASSWORD_LENGTH = 8;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/u;

const parsing = (parse: (raw: string) => string | ApiFailure) =>
  SchemaGetter.transformOrFail((raw: string) => {
    const parsed = parse(raw);
    return typeof parsed === "string"
      ? Effect.succeed(parsed)
      : Effect.fail(new SchemaIssue.InvalidValue({ [FAILURE_ANNOTATION]: parsed }, raw));
  });

/** A string parsed on the server alone: the generated client sends what the reader typed, so
 *  the server's specific code answers it. */
const parsedString = (parse: (raw: string) => string | ApiFailure) =>
  Schema.String.pipe(Schema.decode({ decode: parsing(parse), encode: SchemaGetter.passthrough() }));

/** Canonical (trimmed, lowercased) email. */
export const emailField = (failure: ApiFailure = new BadRequest({ error: "invalid_email" })) =>
  parsedString((raw) => normalizeEmail(raw) ?? failure);

export const Email = emailField();

/** A value the caller must supply, compared verbatim (a password is never trimmed). */
export const Required = parsedString((raw) =>
  raw === "" ? new BadRequest({ error: "invalid_request" }) : raw,
);

export const LoginCode = parsedString(
  (raw) => raw.trim() || new BadRequest({ error: "invalid_request" }),
);

export const NewPassword = parsedString((raw) =>
  raw.length < MIN_PASSWORD_LENGTH ? new BadRequest({ error: "weak_password" }) : raw,
);

/** A new club's name is refused rather than cut when too long, so the reader can fix it. */
export const ClubName = parsedString((raw) => {
  const name = raw.trim();
  if (name === "") return new BadRequest({ error: "invalid_name", reason: "empty" });
  if (name.length > MAX_GROUP_TITLE_LENGTH) {
    return new BadRequest({ error: "invalid_name", reason: "too_long" });
  }
  return name;
});

/** Renames keep their long-standing leniency: an overlong title is cut, not refused. */
export const Title = parsedString(
  (raw) => raw.trim().slice(0, MAX_GROUP_TITLE_LENGTH) || new BadRequest({ error: "empty" }),
);

export const MemberName = parsedString(
  (raw) =>
    raw.trim().slice(0, MAX_DISPLAY_NAME_LENGTH) || new BadRequest({ error: "invalid_name" }),
);

/** Image ids are ULIDs; anything else cannot name a stored image. */
export const ImageId = parsedString((raw) =>
  ULID.test(raw) ? raw : new NotFound({ error: "not_found" }),
);

/** Header text travels percent-encoded so any Unicode title survives the ASCII header. */
export const EncodedHeaderText = Schema.String.pipe(
  Schema.decode({
    decode: parsing((raw) => {
      try {
        return decodeURIComponent(raw).trim();
      } catch {
        return new BadRequest({ error: "invalid_request" });
      }
    }),
    encode: SchemaGetter.transform(encodeURIComponent),
  }),
);

/** A count that makes no sense is left out rather than costing the reader their upload. */
export const WordCountHeader = Schema.String.pipe(
  Schema.decodeTo(Schema.NullOr(Schema.Natural), {
    decode: SchemaGetter.transform((raw) => {
      const count = raw.trim() === "" ? Number.NaN : Number(raw);
      return Number.isSafeInteger(count) && count >= 0 ? count : null;
    }),
    encode: SchemaGetter.transform((count) => (count === null ? "" : String(count))),
  }),
);
