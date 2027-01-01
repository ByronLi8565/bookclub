import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  bookmarkKey,
  StoredBookmark,
  type BookmarkColor,
} from "../../../shared/types/bookmarks.ts";
import type { SourceReadingPosition } from "../../../shared/types/readingPositions.ts";
import { bookclubClient } from "../net/bookclubClient.ts";
import { deviceRecords, type ReaderRef } from "./deviceRecords.ts";

/** Stored as one list for each reader's book, without the color in its key. */
const SavedBookmarks = Schema.Record(Schema.String, Schema.Array(StoredBookmark)).pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Schema.toType(StoredBookmark)),
    SchemaTransformation.transform({
      decode: (byBook) =>
        Object.fromEntries(
          Object.entries(byBook).flatMap(([book, bookmarks]) =>
            bookmarks.map((bookmark) => [`${book}:${bookmark.color}`, bookmark]),
          ),
        ),
      encode: (byColor) => {
        const byBook: Record<string, StoredBookmark[]> = {};
        for (const [key, bookmark] of Object.entries(byColor))
          (byBook[key.slice(0, key.lastIndexOf(":"))] ??= []).push(bookmark);
        return byBook;
      },
    }),
  ),
);

const bookmarks = deviceRecords({
  storageKey: "bookclub.bookmarks:v1",
  saved: SavedBookmarks,
  keyOf: bookmarkKey,
});

export const localBookmarks = bookmarks.inBook;

/** A removal is kept as a dated record, so an older copy elsewhere cannot bring it back. */
export function setBookmark(
  { userId, groupId, sourceId }: ReaderRef,
  color: BookmarkColor,
  position: SourceReadingPosition,
  deleted: boolean,
): void {
  const updatedAt = new Date().toISOString();
  const deletedAt = deleted ? updatedAt : null;
  bookmarks.put(userId, { groupId, sourceId, color, position, updatedAt, deletedAt });
}

/** Takes the account's later changes and sends the ones it has not seen. */
export const syncBookmarks = Effect.fn("Bookmarks.sync")(function* (ref: ReaderRef) {
  const { userId, groupId, sourceId } = ref;
  yield* Effect.gen(function* () {
    const { accounts } = yield* bookclubClient;
    // Without the account's bookmarks, a new one could take a color, and so the
    // place, of one it already holds.
    const account = yield* accounts
      .bookmarks({ query: { groupId, sourceId } })
      .pipe(Effect.retry({ times: 2, schedule: Schedule.exponential("300 millis") }));
    bookmarks.merge(userId, account.bookmarks);
    yield* Effect.forEach(bookmarks.unsent(localBookmarks(ref), account.bookmarks), (bookmark) =>
      Effect.ignore(accounts.setBookmark({ payload: { bookmark } })),
    );
  }).pipe(Effect.ignore);
  return localBookmarks(ref);
});
