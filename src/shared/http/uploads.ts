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
 * Multipart, because HttpApi matches a request's content type exactly and a byte
 * payload could not let the caller choose one. The limit here counts the wrapping,
 * so it only bounds memory; the server measures the file itself against its limit.
 */
export const FileUpload = (maxFileSize: number) =>
  Schema.Struct({ [UPLOAD_FILE_FIELD]: Schema.Unknown }).pipe(
    HttpApiSchema.asMultipartStream({ maxTotalSize: maxFileSize + MULTIPART_OVERHEAD_BYTES }),
  );
