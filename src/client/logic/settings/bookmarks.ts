import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { decode } from "../../../shared/schema.ts";
import { StoredBookmark, type BookmarkColor } from "../../../shared/types/bookmarks.ts";
import type { SourceReadingPosition } from "../../../shared/types/readingPositions.ts";
import { bookclubClient } from "../net/bookclubClient.ts";
import { readLocal, writeLocal } from "../storage.ts";
import { isNewer, readerKey, type ReaderRef } from "./readingPositions.ts";

const STORAGE_KEY = "bookclub.bookmarks:v1";
const BookmarkCache = Schema.Record(Schema.String, Schema.Array(StoredBookmark));

const loadAll = () => decode(BookmarkCache, readLocal(STORAGE_KEY)) ?? {};

export const localBookmarks = (ref: ReaderRef): readonly StoredBookmark[] =>
  loadAll()[readerKey(ref)] ?? [];

function mergeBookmarks(ref: ReaderRef, incoming: readonly StoredBookmark[]): void {
  const byColor = new Map(localBookmarks(ref).map((bookmark) => [bookmark.color, bookmark]));
  for (const bookmark of incoming)
    if (isNewer(bookmark, byColor.get(bookmark.color))) byColor.set(bookmark.color, bookmark);
  writeLocal(STORAGE_KEY, { ...loadAll(), [readerKey(ref)]: [...byColor.values()] });
}

/** A removal is kept as a dated record, so an older copy elsewhere cannot bring it back. */
export function setBookmark(
  ref: ReaderRef,
  color: BookmarkColor,
  position: SourceReadingPosition,
  deleted: boolean,
): void {
  const { groupId, sourceId } = ref;
  const updatedAt = new Date().toISOString();
  const deletedAt = deleted ? updatedAt : null;
  const bookmark = { groupId, sourceId, color, position, updatedAt, deletedAt };
  const others = localBookmarks(ref).filter((other) => other.color !== color);
  writeLocal(STORAGE_KEY, { ...loadAll(), [readerKey(ref)]: [...others, bookmark] });
}

/** Takes the account's later changes and sends the ones it has not seen. */
export const syncBookmarks = Effect.fn("Bookmarks.sync")(function* (ref: ReaderRef) {
  const { groupId, sourceId } = ref;
  yield* Effect.gen(function* () {
    const client = yield* bookclubClient;
    // Without the account's bookmarks, a new one could take a color, and so the
    // place, of one it already holds.
    const remote = yield* client.accounts
      .bookmarks({ query: { groupId, sourceId } })
      .pipe(Effect.retry({ times: 2, schedule: Schedule.exponential("300 millis") }));
    mergeBookmarks(ref, remote.bookmarks);
    for (const bookmark of localBookmarks(ref)) {
      const saved = remote.bookmarks.find(({ color }) => color === bookmark.color);
      if (isNewer(bookmark, saved))
        yield* client.accounts.setBookmark({ payload: { bookmark } }).pipe(Effect.ignore);
    }
  }).pipe(Effect.ignore);
  return localBookmarks(ref);
});
