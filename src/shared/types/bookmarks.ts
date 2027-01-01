import * as Schema from "effect/Schema";
import { bookKey, BookRecord } from "./bookRecords.ts";
import { SourceReadingPosition } from "./readingPositions.ts";

export const BookmarkColor = Schema.Literals(["red", "blue", "orange", "purple", "green"]);
export type BookmarkColor = typeof BookmarkColor.Type;

export const BOOKMARK_COLORS = BookmarkColor.literals;

export const StoredBookmark = Schema.Struct({
  ...BookRecord.fields,
  color: BookmarkColor,
  position: SourceReadingPosition,
  deletedAt: Schema.NullOr(Schema.String),
});
export interface StoredBookmark extends Schema.Schema.Type<typeof StoredBookmark> {}

/** A book holds one bookmark of each color. */
export const bookmarkKey = (bookmark: StoredBookmark): string =>
  `${bookKey(bookmark)}:${bookmark.color}`;

export const sameBookmark = Schema.toEquivalence(StoredBookmark);

export const BookmarksResponse = Schema.Struct({
  bookmarks: Schema.mutable(Schema.Array(StoredBookmark)),
});

export const SetBookmarkRequest = Schema.Struct({ bookmark: StoredBookmark });
