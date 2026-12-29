import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decode } from "../../../shared/schema.ts";
import {
  sameBookmark,
  StoredBookmark,
  type BookmarkColor,
} from "../../../shared/types/bookmarks.ts";
import type { SourceReadingPosition } from "../../../shared/types/readingPositions.ts";
import { bookclubClient } from "../net/bookclubClient.ts";
import { readLocal, writeLocal } from "../storage.ts";
import { readerKey, type ReaderRef } from "./readingPositions.ts";

const syncingKeys = new Set<string>();
/** Books whose account bookmarks could not be read when they were opened. */
const unreadKeys = new Set<string>();
const STORAGE_KEY = "bookclub.bookmarks:v1";
const BookmarkCache = Schema.Record(Schema.String, Schema.mutable(Schema.Array(StoredBookmark)));

const loadAll = (): Record<string, StoredBookmark[]> =>
  decode(BookmarkCache, readLocal(STORAGE_KEY)) ?? {};

export const getLocalBookmarks = (ref: ReaderRef): StoredBookmark[] =>
  loadAll()[readerKey(ref)] ?? [];

const newer = (a: StoredBookmark, b: StoredBookmark): StoredBookmark =>
  Date.parse(a.updatedAt) >= Date.parse(b.updatedAt) ? a : b;

export function mergeBookmarks(
  ref: ReaderRef,
  incoming: readonly StoredBookmark[],
): StoredBookmark[] {
  const byColor = new Map<BookmarkColor, StoredBookmark>();
  for (const bookmark of [...getLocalBookmarks(ref), ...incoming]) {
    const current = byColor.get(bookmark.color);
    byColor.set(bookmark.color, current === undefined ? bookmark : newer(bookmark, current));
  }
  const merged = [...byColor.values()];
  writeLocal(STORAGE_KEY, { ...loadAll(), [readerKey(ref)]: merged });
  return merged;
}

function mergeRemoteBookmarks(
  ref: ReaderRef,
  incoming: readonly StoredBookmark[],
  acknowledged?: StoredBookmark,
): StoredBookmark[] {
  const local = getLocalBookmarks(ref);
  const accepted = incoming.filter((saved) => {
    const cached = local.find(({ color }) => color === saved.color);
    if (!cached) return true;
    if (sameBookmark(cached, saved)) return false;
    const savedAt = Date.parse(saved.updatedAt);
    const cachedAt = Date.parse(cached.updatedAt);
    // A reply can settle a tie only for the exact local edit that was sent.
    return (
      savedAt > cachedAt ||
      (savedAt === cachedAt && acknowledged !== undefined && sameBookmark(cached, acknowledged))
    );
  });
  return accepted.length === 0 ? local : mergeBookmarks(ref, accepted);
}

type BookmarkEdit = ReaderRef & {
  color: BookmarkColor;
  position: SourceReadingPosition;
  deleted: boolean;
};

export function setLocalBookmark({ deleted, userId, ...saved }: BookmarkEdit): StoredBookmark {
  const updatedAt = new Date().toISOString();
  const bookmark = { ...saved, updatedAt, deletedAt: deleted ? updatedAt : null };
  mergeBookmarks({ userId, groupId: saved.groupId, sourceId: saved.sourceId }, [bookmark]);
  return bookmark;
}

export interface BookmarkTransport<E> {
  fetch: (groupId: string, sourceId: string) => Effect.Effect<StoredBookmark[], E>;
  push: (bookmark: StoredBookmark) => Effect.Effect<StoredBookmark[], E>;
}

export const restoreBookmarksWith = <E>(
  transport: BookmarkTransport<E>,
  ref: ReaderRef,
): Effect.Effect<StoredBookmark[]> =>
  transport.fetch(ref.groupId, ref.sourceId).pipe(
    Effect.map((remote) => mergeRemoteBookmarks(ref, remote)),
    Effect.orElseSucceed(() => {
      unreadKeys.add(readerKey(ref));
      return getLocalBookmarks(ref);
    }),
  );

export const syncBookmarksWith = Effect.fn("Bookmarks.syncWith")(function* <E>(
  transport: BookmarkTransport<E>,
  ref: ReaderRef,
): Effect.fn.Return<StoredBookmark[], never> {
  const key = readerKey(ref);
  const local = getLocalBookmarks(ref);
  // With nothing to push, a book is fetched again only to make up for a failed
  // opening read: a new bookmark could otherwise replace one the account holds.
  const idle = local.length === 0 && !unreadKeys.has(key);
  if (idle || syncingKeys.has(key)) return local;
  syncingKeys.add(key);
  return yield* Effect.gen(function* () {
    const remote = yield* transport.fetch(ref.groupId, ref.sourceId).pipe(
      Effect.tap(() => Effect.sync(() => unreadKeys.delete(key))),
      Effect.orElseSucceed(() => []),
    );
    const pending = mergeRemoteBookmarks(ref, remote).filter((bookmark) => {
      const saved = remote.find(({ color }) => color === bookmark.color);
      return !saved || (newer(bookmark, saved) === bookmark && !sameBookmark(bookmark, saved));
    });
    for (const bookmark of pending) {
      yield* transport.push(bookmark).pipe(
        Effect.map((saved) => mergeRemoteBookmarks(ref, saved, bookmark)),
        Effect.ignore,
      );
    }
    return getLocalBookmarks(ref);
  }).pipe(Effect.ensuring(Effect.sync(() => syncingKeys.delete(key))));
});

export interface ReaderBookmarks {
  restore: (input: ReaderRef) => Effect.Effect<StoredBookmark[]>;
  set: (input: BookmarkEdit) => Effect.Effect<StoredBookmark[]>;
  sync: (input: ReaderRef) => Effect.Effect<StoredBookmark[]>;
}

const accountTransport: BookmarkTransport<unknown> = {
  fetch: (groupId, sourceId) =>
    bookclubClient.pipe(
      Effect.flatMap((client) => client.accounts.bookmarks({ query: { groupId, sourceId } })),
      Effect.map(({ bookmarks }) => bookmarks),
    ),
  push: (bookmark) =>
    bookclubClient.pipe(
      Effect.flatMap((client) => client.accounts.setBookmark({ payload: { bookmark } })),
      Effect.map(({ bookmarks }) => bookmarks),
    ),
};

export const browserReaderBookmarks: ReaderBookmarks = {
  restore: (ref) => restoreBookmarksWith(accountTransport, ref),
  // Mutations complete from the local cache; the reader's existing sync beat
  // carries them to the account without making a toolbar click wait on radio.
  set: (input) =>
    Effect.sync(() => {
      setLocalBookmark(input);
      return getLocalBookmarks(input);
    }),
  sync: (ref) => syncBookmarksWith(accountTransport, ref),
};
