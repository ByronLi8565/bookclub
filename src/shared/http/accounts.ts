import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/unstable/httpapi";
import { ClubProfile } from "../types/profiles.ts";
import { BookmarksResponse, SetBookmarkRequest } from "../types/bookmarks.ts";
import {
  ReadingPositionResponse,
  ReadingPositionsResponse,
  SetReadingPositionRequest,
} from "../types/readingPositions.ts";
import { ReadMarkResponse, ReadMarksResponse, SetReadMarkRequest } from "../types/readBooks.ts";
import { SetUserPrefsRequest, UserPrefsResponse } from "../types/userPrefs.ts";
import { Created, StreamBytes } from "./compatibility.ts";
import { FileUpload, MAX_IMAGE_UPLOAD_BYTES, StoredImage } from "./uploads.ts";
import { ImageId, MemberName } from "./fields.ts";
import { Authentication } from "./middleware.ts";
import {
  BadRequest,
  Forbidden,
  InternalError,
  NotFound,
  TooLarge,
  Unauthenticated,
} from "./errors.ts";

const BookErrors = [BadRequest, Unauthenticated, Forbidden, NotFound, InternalError] as const;

export const AccountsHttp = HttpApiGroup.make("accounts")
  .add(
    HttpApiEndpoint.get("prefs", "/me/prefs", {
      success: UserPrefsResponse,
      error: [Unauthenticated, InternalError],
    }),
    HttpApiEndpoint.put("setPrefs", "/me/prefs", {
      payload: SetUserPrefsRequest,
      success: UserPrefsResponse,
      error: [BadRequest, Unauthenticated, InternalError],
    }),
    HttpApiEndpoint.get("readingPosition", "/me/reading-position", {
      query: { groupId: Schema.String, sourceId: Schema.String },
      success: ReadingPositionResponse,
      error: BookErrors,
    }),
    HttpApiEndpoint.put("setReadingPosition", "/me/reading-position", {
      payload: SetReadingPositionRequest,
      success: ReadingPositionResponse,
      error: BookErrors,
    }),
    HttpApiEndpoint.get("readingPositions", "/me/reading-positions", {
      success: ReadingPositionsResponse,
      error: [Unauthenticated, InternalError],
    }),
    HttpApiEndpoint.get("bookmarks", "/me/bookmarks", {
      query: { groupId: Schema.String, sourceId: Schema.String },
      success: BookmarksResponse,
      error: [Unauthenticated, Forbidden, NotFound, InternalError],
    }),
    HttpApiEndpoint.put("setBookmark", "/me/bookmarks", {
      payload: SetBookmarkRequest,
      success: BookmarksResponse,
      error: BookErrors,
    }),
    HttpApiEndpoint.get("readMarks", "/me/read-books", {
      success: ReadMarksResponse,
      error: [Unauthenticated, InternalError],
    }),
    HttpApiEndpoint.put("setReadMark", "/me/read-books", {
      payload: SetReadMarkRequest,
      success: ReadMarkResponse,
      error: BookErrors,
    }),
    HttpApiEndpoint.put("uploadAvatar", "/me/avatar", {
      payload: FileUpload(MAX_IMAGE_UPLOAD_BYTES),
      success: Created(StoredImage),
      error: [BadRequest, Unauthenticated, TooLarge, InternalError],
    }),
    HttpApiEndpoint.put("setClubProfile", "/me/clubs/:groupRef/profile", {
      params: { groupRef: Schema.String },
      payload: Schema.Struct({ displayName: MemberName }),
      success: Schema.Struct({ profile: ClubProfile }),
      error: [BadRequest, Unauthenticated, Forbidden, InternalError],
    }),
    HttpApiEndpoint.get("avatar", "/users/:userId/avatar/:imageId", {
      params: { userId: Schema.String, imageId: ImageId },
      success: StreamBytes,
      error: [Unauthenticated, NotFound, InternalError],
    }),
  )
  .middleware(Authentication);
