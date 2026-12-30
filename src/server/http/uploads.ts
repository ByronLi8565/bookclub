import { monotonicFactory } from "ulidx";
import { Effect, Stream } from "effect";
import { HttpServerResponse, Multipart } from "effect/unstable/http";
import { BadRequest, TooLarge } from "../../shared/http/errors.ts";
import {
  IMAGE_CONTENT_TYPES,
  MAX_IMAGE_UPLOAD_BYTES,
  UPLOAD_FILE_FIELD,
} from "../../shared/http/uploads.ts";
import { putImage } from "../services/images.ts";
import { withEnv } from "./io.ts";

const ulid = monotonicFactory();

export type Upload = Stream.Stream<Multipart.Part, Multipart.MultipartError>;

/** Copies only when the part is a view onto a larger buffer, so a 100 MB archive is not duplicated. */
const wholeBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const spansBuffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  // SAFETY: the multipart parser allocates plain ArrayBuffers, never a SharedArrayBuffer,
  // and this branch only runs when the view covers that whole buffer.
  return spansBuffer ? (bytes.buffer as ArrayBuffer) : bytes.slice().buffer;
};

const isUploadPart = (part: Multipart.Part): part is Multipart.File =>
  Multipart.isFile(part) && part.key === UPLOAD_FILE_FIELD;

const invalidRequest = () => new BadRequest({ error: "invalid_request" });
const tooLarge = () => new TooLarge({ error: "too_large" });

/**
 * Reads the single uploaded file out of a multipart request, refusing one over
 * `maxFileSize`. The stream is read past the file to its end: the parser reports
 * a passed limit or a cut-off body only there, after ending the file early as if
 * it were whole.
 */
export const uploadedFile = Effect.fn("uploadedFile")(function* (
  payload: Upload,
  maxFileSize: number,
) {
  const [file] = yield* payload.pipe(
    Stream.filter(isUploadPart),
    Stream.mapEffect((part) =>
      Effect.map(part.contentEffect, (bytes) => ({
        bytes: wholeBuffer(bytes),
        contentType: part.contentType,
      })),
    ),
    Stream.runCollect,
    Effect.mapError((error) =>
      error.reason._tag === "BodyTooLarge" ? tooLarge() : invalidRequest(),
    ),
  );
  if (file === undefined) return yield* invalidRequest();
  if (file.bytes.byteLength > maxFileSize) return yield* tooLarge();
  return file;
});

/** Stores the uploaded image under `scope`, a Group's id or an account's avatar scope. */
export const storedImageUpload = Effect.fn("storedImageUpload")(function* (
  scope: string,
  payload: Upload,
  uploadedBy: string | null = null,
) {
  const { bytes, contentType: declared } = yield* uploadedFile(payload, MAX_IMAGE_UPLOAD_BYTES);
  if (bytes.byteLength === 0) return yield* new BadRequest({ error: "empty" });
  const contentType = declared.split(";")[0]!.trim().toLowerCase();
  if (!IMAGE_CONTENT_TYPES.includes(contentType)) {
    return yield* new BadRequest({ error: "unsupported_type" });
  }
  const id = ulid();
  yield* withEnv((env) => putImage(env, scope, id, bytes, contentType, uploadedBy));
  return { id, contentType, size: bytes.byteLength };
});

export const imageResponse = (object: R2ObjectBody) =>
  HttpServerResponse.raw(object.body, {
    headers: {
      "content-type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "cache-control": "private, max-age=3600",
    },
  });
