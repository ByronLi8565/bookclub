import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ReadMark } from "../../../shared/types/readBooks.ts";
import { bookclubClient } from "../net/bookclubClient.ts";
import { deviceRecords, type ReaderRef } from "./deviceRecords.ts";

const readMarks = deviceRecords({
  storageKey: "bookclub.readBooks:v1",
  saved: Schema.Record(Schema.String, ReadMark),
});

export const localReadMarks = readMarks.all;

export function setReadMark({ userId, groupId, sourceId }: ReaderRef, read: boolean): void {
  readMarks.put(userId, { groupId, sourceId, read, updatedAt: new Date().toISOString() });
}

/** Takes the account's later marks and sends the ones it has not seen. */
export const syncReadMarks = Effect.fn("ReadMarks.sync")(function* (userId: string) {
  yield* Effect.gen(function* () {
    const { accounts } = yield* bookclubClient;
    const { marks } = yield* accounts.readMarks({});
    readMarks.merge(userId, marks);
    yield* Effect.forEach(readMarks.unsent(localReadMarks(userId), marks), (mark) => {
      const forget = () => Effect.sync(() => readMarks.forget(userId, mark));
      return accounts.setReadMark({ payload: { mark } }).pipe(
        // The book or the club is gone, so the mark would be refused on every sync.
        Effect.catchTags({ NotFound: forget, Forbidden: forget }),
        Effect.ignore,
      );
    });
  }).pipe(Effect.ignore);
  return localReadMarks(userId);
});
