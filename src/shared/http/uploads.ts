import { Schema } from "effect";
import { HttpApiSchema } from "effect/unstable/httpapi";

export const UPLOAD_FILE_FIELD = "file";

export const MAX_IMAGE_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_ARCHIVE_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_BOOK_UPLOAD_BYTES = 200 * 1024 * 1024;

export const IMAGE_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

export const StoredImage = Schema.Struct({
  id: Schema.String,
  contentType: Schema.String,
  size: Schema.Number,
});

/** Room for the boundaries and part headers a multipart body wraps around its file. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/**
 * Uploads carry opaque bytes whose media type the caller chooses, which a byte
 * payload cannot express: the server dispatches payload decoding on an exact
 * content-type match and answers 415 on a miss, with no wildcard. As a multipart
 * part the media type travels in the part's own headers, the request's own
 * content-type is the single constant `multipart/form-data`, and the browser
 * streams the file from disk instead of the client buffering it into memory.
 *
 * The parser's limits count that wrapping, so this one only bounds what the
 * server holds in memory; the server measures the file itself against its limit.
 */
export const FileUpload = (maxFileSize: number) =>
  Schema.Struct({ [UPLOAD_FILE_FIELD]: Schema.Unknown }).pipe(
    HttpApiSchema.asMultipartStream({ maxTotalSize: maxFileSize + MULTIPART_OVERHEAD_BYTES }),
  );
