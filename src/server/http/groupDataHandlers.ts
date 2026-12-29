import { Effect } from "effect";
import { HttpServerResponse } from "effect/unstable/http";
import { imageResponse, storedImageUpload, type Upload, uploadedFile } from "./uploads.ts";
import { BadRequest, Conflict, Forbidden, NotFound, TooLarge } from "../../shared/http/errors.ts";
import {
  BOOKCLUB_ARCHIVE_CONTENT_TYPE,
  BOOKCLUB_ARCHIVE_EXTENSION,
  BookclubArchiveError,
  MAX_BOOKCLUB_ARCHIVE_ENTRIES,
  type BookclubArchiveImage,
  createBookclubArchive,
  decodeBookclubArchive,
} from "../../shared/backups/bookclubArchive.ts";
import { MAX_ARCHIVE_UPLOAD_BYTES, MAX_BOOK_UPLOAD_BYTES } from "../../shared/http/uploads.ts";
import { noteImageIds } from "../../shared/notes/images.ts";
import { GroupAction, permits } from "../../shared/groupPermissions.ts";
import { currentSource, sourceById } from "../../shared/sources.ts";
import { CurrentIdentity } from "../../shared/http/middleware.ts";
import { storeSource } from "../services/sources.ts";
import { deleteImages, getImage, imageKey, listImages, putImage } from "../services/images.ts";
import { CloudflareEnv } from "./cloudflare.ts";
import { groupCall, io, noteAgent, withEnv } from "./io.ts";
import { onGroup, resolveGroupAgent } from "./groupLookup.ts";

// The upload, image, and backup endpoints of the `groups` contract. They are
// wired alongside the club endpoints in groupHandlers.ts.

interface InGroup {
  readonly params: { readonly groupRef: string };
}
interface OfImage {
  readonly params: { readonly groupRef: string; readonly imageId: string };
}
interface WithUpload extends InGroup {
  readonly payload: Upload;
}

const requireAction = ({ params }: InGroup, action: GroupAction) =>
  onGroup(params.groupRef, (group, me) => group.dataAccess(me.id, action));

const wordCountHeader = (raw: string | undefined): number | null => {
  const count = raw === undefined ? Number.NaN : Number(raw);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
};

export const uploadBook = Effect.fn("GroupData.uploadBook")(function* (
  request: WithUpload & {
    readonly headers: {
      readonly "x-source-title"?: string;
      readonly "x-source-author"?: string;
      readonly "x-source-word-count"?: string;
    };
  },
) {
  const { headers, params, payload } = request;
  const me = yield* CurrentIdentity;
  const group = yield* resolveGroupAgent(params.groupRef);
  yield* groupCall(() => group.dataAccess(me.id, GroupAction.UploadBook));
  const upload = yield* uploadedFile(payload, MAX_BOOK_UPLOAD_BYTES);
  const stored = yield* withEnv((env) => storeSource(env, upload.bytes, upload.contentType));
  if (!stored.ok) return yield* new BadRequest({ error: stored.reason });
  const source = stored.source;
  yield* groupCall(() =>
    group.addSource(me.id, source.id, {
      kind: source.kind,
      contentType: source.contentType,
      size: source.size,
      title: headers["x-source-title"] || null,
      author: headers["x-source-author"] || null,
      wordCount: wordCountHeader(headers["x-source-word-count"]),
      addedBy: me.id,
    }),
  );
  return { hash: source.id };
});

export const book = Effect.fn("GroupData.book")(function* (
  request: InGroup & { readonly query: { readonly sourceId?: string } },
) {
  const { sourceId } = request.query;
  const { summary } = yield* requireAction(request, GroupAction.ReadBook);
  const source = sourceId ? sourceById(summary, sourceId) : currentSource(summary);
  if (!source) return yield* new NotFound({ error: "no_book" });
  const object = yield* withEnv((env) => env.BOOKS.get(source.id));
  if (!object) return yield* new NotFound({ error: "no_book" });
  return HttpServerResponse.raw(object.body, {
    headers: { "content-type": source.contentType, "x-source-id": source.id },
  });
});

export const uploadImage = Effect.fn("GroupData.uploadImage")(function* (request: WithUpload) {
  const me = yield* CurrentIdentity;
  const { summary } = yield* requireAction(request, GroupAction.UploadNoteImage);
  return yield* storedImageUpload(summary.groupId, request.payload, me.id);
});

export const images = Effect.fn("GroupData.images")(function* ({ params }: InGroup) {
  const { groupId, names } = yield* onGroup(params.groupRef, (group, me) =>
    group.imageListAccess(me.id),
  );
  const stored = yield* withEnv((env) => listImages(env, groupId));
  return {
    images: stored.map((image) => ({
      ...image,
      uploaderName:
        (image.uploadedBy && Object.hasOwn(names, image.uploadedBy) && names[image.uploadedBy]) ||
        "Unknown member",
    })),
    totalSize: stored.reduce((total, image) => total + image.size, 0),
  };
});

export const deleteImage = Effect.fn("GroupData.deleteImage")(function* (request: OfImage) {
  const { imageId } = request.params;
  const me = yield* CurrentIdentity;
  const { role, summary } = yield* requireAction(request, GroupAction.UploadNoteImage);
  const { groupId } = summary;
  const object = yield* withEnv((env) => env.IMAGES.head(imageKey(groupId, imageId)));
  if (!object) return;
  const notes = yield* noteAgent(groupId);
  if (permits(role, GroupAction.DeleteAnyImage)) {
    yield* io(() => notes.deleteImage(imageId));
    return;
  }
  if (object.customMetadata?.uploadedBy !== me.id) {
    return yield* new Forbidden({ error: "forbidden" });
  }
  if (yield* io(() => notes.referencesImage(imageId))) {
    return yield* new Conflict({ error: "invalid_request" });
  }
  yield* withEnv((env) => deleteImages(env, groupId, [imageId]));
});

export const image = Effect.fn("GroupData.image")(function* (request: OfImage) {
  const { summary } = yield* requireAction(request, GroupAction.ViewClub);
  const object = yield* withEnv((env) => getImage(env, summary.groupId, request.params.imageId));
  if (!object) return yield* new NotFound({ error: "not_found" });
  return imageResponse(object);
});

export const exportBackup = Effect.fn("GroupData.exportBackup")(function* (request: InGroup) {
  const env = yield* CloudflareEnv;
  const { summary } = yield* requireAction(request, GroupAction.ManageBackups);
  const notes = yield* noteAgent(summary.groupId);
  const state = yield* io(() => notes.exportState());
  const tooLarge = new TooLarge({ error: "too_large" });
  if (state.notes.length + 1 > MAX_BOOKCLUB_ARCHIVE_ENTRIES) return yield* tooLarge;
  const imageIds = new Set(state.notes.flatMap((note) => [...noteImageIds(note.body)]));
  // A note can outlive an image that was deleted underneath it; the backup
  // keeps every note and simply has no bytes for that image.
  const archived: BookclubArchiveImage[] = [];
  let imageBytes = 0;
  for (const id of imageIds) {
    const object = yield* io(() => getImage(env, summary.groupId, id));
    if (!object) continue;
    imageBytes += object.size;
    if (
      imageBytes > MAX_ARCHIVE_UPLOAD_BYTES ||
      state.notes.length + archived.length + 2 > MAX_BOOKCLUB_ARCHIVE_ENTRIES
    ) {
      return yield* tooLarge;
    }
    archived.push({
      id,
      contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
      uploadedBy: object.customMetadata?.uploadedBy ?? null,
      bytes: new Uint8Array(yield* io(() => object.arrayBuffer())),
    });
  }
  const createdAt = new Date().toISOString();
  const archive = yield* io(() =>
    createBookclubArchive({
      createdAt,
      club: { id: summary.groupId, name: summary.displayName, publicId: summary.publicId },
      nextSeq: state.nextSeq,
      books: summary.sources.map((sourceId) => ({
        sourceId,
        title: summary.bookTitles[sourceId] ?? summary.sourceMeta[sourceId]?.title ?? null,
        meta: summary.sourceMeta[sourceId],
      })),
      notes: state.notes,
      images: archived,
    }),
  );
  if (!archive.ok) return yield* tooLarge;
  const timestamp = createdAt.replaceAll(":", "-").replace(".", "-");
  return HttpServerResponse.uint8Array(archive.value, {
    contentType: BOOKCLUB_ARCHIVE_CONTENT_TYPE,
    headers: {
      "content-disposition": `attachment; filename="${summary.slug}-${timestamp}${BOOKCLUB_ARCHIVE_EXTENSION}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
});

export const restoreBackup = Effect.fn("GroupData.restoreBackup")(function* (request: WithUpload) {
  const env = yield* CloudflareEnv;
  const { summary } = yield* requireAction(request, GroupAction.ManageBackups);
  const upload = yield* uploadedFile(request.payload, MAX_ARCHIVE_UPLOAD_BYTES);
  const decoded = yield* io(() => decodeBookclubArchive(new Uint8Array(upload.bytes)));
  if (!decoded.ok) {
    return yield* decoded.error === BookclubArchiveError.TooLarge
      ? new TooLarge({ error: "too_large" })
      : new BadRequest({ error: "invalid_backup" });
  }
  const backup = decoded.value;
  if (backup.manifest.club.id !== summary.groupId) {
    return yield* new Conflict({ error: "backup_club_mismatch" });
  }
  const existing = yield* io(() => listImages(env, summary.groupId));
  yield* Effect.forEach(backup.images, (restored) =>
    io(() =>
      putImage(
        env,
        summary.groupId,
        restored.id,
        restored.bytes,
        restored.contentType,
        restored.uploadedBy,
      ),
    ),
  );
  const notes = yield* noteAgent(summary.groupId);
  yield* io(() =>
    notes.importState({ notes: backup.notes, nextSeq: backup.manifest.nextSeq, appliedOpIds: [] }),
  );
  // The backup may lack an image its notes refer to; one the club still has stays.
  const referenced = new Set(backup.notes.flatMap((note) => [...noteImageIds(note.body)]));
  yield* io(() =>
    deleteImages(
      env,
      summary.groupId,
      existing.flatMap((stale) => (referenced.has(stale.id) ? [] : [stale.id])),
    ),
  );
  return {
    notes: backup.notes.length,
    images: backup.images.length,
    createdAt: backup.manifest.createdAt,
  };
});
