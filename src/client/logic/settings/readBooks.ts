import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decode } from "../../../shared/schema.ts";
import { ReadMark } from "../../../shared/types/readBooks.ts";
import { bookclubClient } from "../net/bookclubClient.ts";
import { readLocal, writeLocal } from "../storage.ts";
import { isNewer, readerKey, type ReaderRef } from "./readingPositions.ts";

const STORAGE_KEY = "bookclub.readBooks:v1";
const ReadMarkCache = Schema.Record(Schema.String, ReadMark);

const loadAll = () => decode(ReadMarkCache, readLocal(STORAGE_KEY)) ?? {};

export const localReadMarks = (userId: string): readonly ReadMark[] =>
  Object.entries(loadAll()).flatMap(([key, mark]) => (key.startsWith(`${userId}:`) ? [mark] : []));

export function setReadMark(ref: ReaderRef, read: boolean): void {
  const { groupId, sourceId } = ref;
  const mark: ReadMark = { groupId, sourceId, read, updatedAt: new Date().toISOString() };
  writeLocal(STORAGE_KEY, { ...loadAll(), [readerKey(ref)]: mark });
}

function mergeReadMarks(userId: string, incoming: readonly ReadMark[]): void {
  const held = loadAll();
  const newer = incoming
    .map((mark) => [readerKey({ ...mark, userId }), mark] as const)
    .filter(([key, mark]) => isNewer(mark, held[key]));
  if (newer.length > 0) writeLocal(STORAGE_KEY, { ...held, ...Object.fromEntries(newer) });
}

function forgetReadMark(userId: string, mark: ReadMark): void {
  const { [readerKey({ ...mark, userId })]: _refused, ...others } = loadAll();
  writeLocal(STORAGE_KEY, others);
}

/** Takes the account's later marks and sends the ones it has not seen. */
export const syncReadMarks = Effect.fn("ReadMarks.sync")(function* (userId: string) {
  yield* Effect.gen(function* () {
    const client = yield* bookclubClient;
    const { marks } = yield* client.accounts.readMarks({});
    mergeReadMarks(userId, marks);
    const saved = new Map(marks.map((mark) => [readerKey({ ...mark, userId }), mark]));
    for (const mark of localReadMarks(userId)) {
      if (!isNewer(mark, saved.get(readerKey({ ...mark, userId })))) continue;
      const forget = () => Effect.sync(() => forgetReadMark(userId, mark));
      yield* client.accounts.setReadMark({ payload: { mark } }).pipe(
        // The book or the club is gone, so the mark would be refused on every sync.
        Effect.catchTags({ NotFound: forget, Forbidden: forget }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);
  return localReadMarks(userId);
});
