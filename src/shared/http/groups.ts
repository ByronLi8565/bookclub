import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/unstable/httpapi";
import {
  BookMetadataPatchSchema,
  GroupRoleSchema,
  GroupSummary,
  Membership,
  RosterEntry,
} from "../types/groups.ts";
import { Created, StreamBytes } from "./compatibility.ts";
import { ClubName, Email, EncodedHeaderText, ImageId, Title } from "./fields.ts";
import { Authentication } from "./middleware.ts";
import {
  FileUpload,
  MAX_ARCHIVE_UPLOAD_BYTES,
  MAX_BOOK_UPLOAD_BYTES,
  MAX_IMAGE_UPLOAD_BYTES,
} from "./uploads.ts";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalErrorSchema,
  NotFoundError,
  ServiceUnavailableError,
  TooLargeError,
  UnauthenticatedError,
} from "./errors.ts";

const Group = Schema.Struct({ group: GroupSummary });
const GroupRef = { groupRef: Schema.String };
const GroupErrors = [
  BadRequestError,
  UnauthenticatedError,
  NotFoundError,
  ForbiddenError,
  ConflictError,
  InternalErrorSchema,
  ServiceUnavailableError,
] as const;
const Image = Schema.Struct({ id: Schema.String, contentType: Schema.String, size: Schema.Number });

export const GroupImage = Schema.Struct({
  id: Schema.String,
  size: Schema.Number,
  contentType: Schema.String,
  uploadedAt: Schema.String,
  uploadedBy: Schema.NullOr(Schema.String),
  uploaderName: Schema.String,
});

export const GroupsHttp = HttpApiGroup.make("groups")
  .add(
    HttpApiEndpoint.get("list", "/groups", {
      success: Schema.Struct({ groups: Schema.Array(GroupSummary) }),
      error: GroupErrors,
    }),
    HttpApiEndpoint.post("create", "/groups", {
      payload: Schema.Struct({ displayName: ClubName }),
      success: Group.pipe(HttpApiSchema.status(201)),
      error: GroupErrors,
    }),
    HttpApiEndpoint.get("get", "/groups/:groupRef", {
      params: GroupRef,
      success: Schema.Struct({
        group: GroupSummary,
        membership: Membership,
        members: Schema.Array(RosterEntry),
      }),
      error: GroupErrors,
    }),
    HttpApiEndpoint.post("inviteLink", "/groups/:groupRef/invite-link", {
      params: GroupRef,
      query: {
        rotate: Schema.optionalKey(Schema.String),
        sourceId: Schema.optionalKey(Schema.String),
      },
      success: Schema.Struct({ token: Schema.String, link: Schema.String }),
      error: GroupErrors,
    }),
    HttpApiEndpoint.put("rename", "/groups/:groupRef/title", {
      params: GroupRef,
      payload: Schema.Struct({ title: Title }),
      success: Group,
      error: GroupErrors,
    }),
    HttpApiEndpoint.put("renameBook", "/groups/:groupRef/book/title", {
      params: GroupRef,
      payload: Schema.Struct({ sourceId: Schema.String, title: Title }),
      success: Group,
      error: GroupErrors,
    }),
    HttpApiEndpoint.put("resolveBookTitle", "/groups/:groupRef/book/parsed-title", {
      params: GroupRef,
      payload: Schema.Struct({ sourceId: Schema.String, title: Title }),
      success: Group,
      error: GroupErrors,
    }),
    HttpApiEndpoint.post("invite", "/groups/:groupRef/invite", {
      params: GroupRef,
      payload: Schema.Struct({ email: Email, sourceId: Schema.optionalKey(Schema.String) }),
      error: GroupErrors,
    }),
    HttpApiEndpoint.put("setMemberRole", "/groups/:groupRef/members/:memberId/role", {
      params: { ...GroupRef, memberId: Schema.String },
      payload: Schema.Struct({ role: GroupRoleSchema }),
      success: Schema.Struct({ members: Schema.Array(RosterEntry) }),
      error: GroupErrors,
    }),
    HttpApiEndpoint.post("join", "/groups/:groupRef/join", {
      params: GroupRef,
      payload: Schema.Struct({ token: Schema.String }),
      success: Group,
      error: GroupErrors,
    }),
    HttpApiEndpoint.put("uploadBook", "/groups/:groupRef/book", {
      params: GroupRef,
      headers: {
        "x-source-title": Schema.optionalKey(EncodedHeaderText),
        "x-source-author": Schema.optionalKey(EncodedHeaderText),
        "x-source-word-count": Schema.optionalKey(Schema.String),
      },
      payload: FileUpload(MAX_BOOK_UPLOAD_BYTES),
      success: Schema.Struct({ hash: Schema.String }),
      error: GroupErrors,
    }),
    HttpApiEndpoint.get("book", "/groups/:groupRef/book", {
      params: GroupRef,
      query: { sourceId: Schema.optionalKey(Schema.String) },
      success: StreamBytes,
      error: GroupErrors,
    }),
    HttpApiEndpoint.delete("deleteBook", "/groups/:groupRef/book/:sourceId", {
      params: { ...GroupRef, sourceId: Schema.String },
      success: Group,
      error: GroupErrors,
    }),
    HttpApiEndpoint.put("updateBookMetadata", "/groups/:groupRef/book/:sourceId/metadata", {
      params: { ...GroupRef, sourceId: Schema.String },
      payload: BookMetadataPatchSchema,
      success: Group,
      error: GroupErrors,
    }),
    HttpApiEndpoint.delete("delete", "/groups/:groupRef", { params: GroupRef, error: GroupErrors }),
    HttpApiEndpoint.post("uploadImage", "/groups/:groupRef/images", {
      params: GroupRef,
      payload: FileUpload(MAX_IMAGE_UPLOAD_BYTES),
      success: Created(Image),
      error: [TooLargeError, ...GroupErrors],
    }),
    HttpApiEndpoint.get("images", "/groups/:groupRef/images", {
      params: GroupRef,
      success: Schema.Struct({ images: Schema.Array(GroupImage), totalSize: Schema.Number }),
      error: GroupErrors,
    }),
    HttpApiEndpoint.delete("deleteImage", "/groups/:groupRef/images/:imageId", {
      params: { ...GroupRef, imageId: ImageId },
      error: GroupErrors,
    }),
    HttpApiEndpoint.get("image", "/groups/:groupRef/images/:imageId", {
      params: { ...GroupRef, imageId: ImageId },
      success: StreamBytes,
      error: GroupErrors,
    }),
    HttpApiEndpoint.get("exportBackup", "/groups/:groupRef/backup", {
      params: GroupRef,
      success: StreamBytes,
      error: [TooLargeError, ...GroupErrors],
    }),
    HttpApiEndpoint.put("restoreBackup", "/groups/:groupRef/backup", {
      params: GroupRef,
      payload: FileUpload(MAX_ARCHIVE_UPLOAD_BYTES),
      success: Schema.Struct({
        notes: Schema.Number,
        images: Schema.Number,
        createdAt: Schema.String,
      }),
      error: [TooLargeError, ...GroupErrors],
    }),
  )
  .middleware(Authentication);
