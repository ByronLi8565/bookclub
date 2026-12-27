import * as Schema from "effect/Schema";
import { SourceReadingPosition } from "./readingPositions.ts";

export const BookmarkColor = Schema.Literals(["red", "blue", "orange", "purple", "green"]);
export type BookmarkColor = typeof BookmarkColor.Type;

export const BOOKMARK_COLORS = BookmarkColor.literals;

export const StoredBookmark = Schema.Struct({
  groupId: Schema.String,
  sourceId: Schema.String,
  color: BookmarkColor,
  position: SourceReadingPosition,
  updatedAt: Schema.String,
  deletedAt: Schema.NullOr(Schema.String),
});
export interface StoredBookmark extends Schema.Schema.Type<typeof StoredBookmark> {}

export const sameBookmark = Schema.toEquivalence(StoredBookmark);

export const BookmarksResponse = Schema.Struct({
  bookmarks: Schema.mutable(Schema.Array(StoredBookmark)),
});

export const SetBookmarkRequest = Schema.Struct({ bookmark: StoredBookmark });
