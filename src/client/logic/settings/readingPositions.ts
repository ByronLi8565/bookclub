import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { FetchHttpClient } from "effect/unstable/http";
import type { ReadingPositionOpenPolicy } from "../../../shared/types/userPrefs.ts";
import { isNewer } from "../../../shared/types/bookRecords.ts";
import {
  StoredReadingPosition,
  type SourceReadingPosition,
} from "../../../shared/types/readingPositions.ts";
import { bookclubClient } from "../net/bookclubClient.ts";
import { deviceRecords, type ReaderRef } from "./deviceRecords.ts";

/** Stored with each place under a `position` key, as the earliest versions kept it. */
const SavedPosition = Schema.Struct({ position: StoredReadingPosition }).pipe(
  Schema.decodeTo(
    Schema.toType(StoredReadingPosition),
    SchemaTransformation.transform({
      decode: ({ position }) => position,
      encode: (position) => ({ position }),
    }),
  ),
);

const positions = deviceRecords({
  storageKey: "bookclub.readingPositions:v1",
  saved: Schema.Record(Schema.String, SavedPosition),
});

export const localPosition = (ref: ReaderRef): StoredReadingPosition | undefined =>
  positions.inBook(ref)[0];

/** Every place this device holds for one account. */
export const localPositions = positions.all;

export function recordPosition(
  { userId, groupId, sourceId }: ReaderRef,
  position: SourceReadingPosition,
): void {
  positions.put(userId, { ...position, groupId, sourceId, updatedAt: new Date().toISOString() });
}

/** Offers this device's place to the account, which answers with the later of the two. */
export const pushPosition = Effect.fn("ReadingPositions.push")(
  function* (ref: ReaderRef) {
    const position = localPosition(ref);
    if (position === undefined) return;
    const { groupId, sourceId } = ref;
    const client = yield* bookclubClient;
    const saved = yield* client.accounts.setReadingPosition({
      payload: { groupId, sourceId, position },
    });
    if (saved.position !== null) positions.merge(ref.userId, [saved.position]);
  },
  (request) =>
    request.pipe(
      // Sent as the page is left, which would otherwise cancel it.
      Effect.provideService(FetchHttpClient.RequestInit, { keepalive: true }),
      Effect.ignore,
    ),
);

const pullPosition = Effect.fn("ReadingPositions.pull")(
  function* (ref: ReaderRef) {
    const { groupId, sourceId } = ref;
    const client = yield* bookclubClient;
    const { position } = yield* client.accounts.readingPosition({ query: { groupId, sourceId } });
    if (position !== null) positions.merge(ref.userId, [position]);
    const local = localPosition(ref);
    // A place from an earlier visit that never reached the account.
    if (local && isNewer(local, position)) yield* Effect.forkDetach(pushPosition(ref));
    // Offline, or refused: the last local place still opens the book.
  },
  (request) => Effect.ignore(request),
);

/** The account's places in every book at once. Unanswered, the ones here still stand. */
export const syncPositions = Effect.fn("ReadingPositions.sync")(function* (userId: string) {
  yield* bookclubClient.pipe(
    Effect.flatMap((client) => client.accounts.readingPositions({})),
    Effect.map((account) => positions.merge(userId, account.positions)),
    Effect.ignore,
  );
  return localPositions(userId);
});

export const restorePosition = Effect.fn("ReadingPositions.restore")(function* (
  ref: ReaderRef,
  policy: ReadingPositionOpenPolicy,
) {
  if (policy === "prefer-sync") yield* pullPosition(ref);
  else yield* Effect.forkDetach(pullPosition(ref));
  return localPosition(ref) ?? null;
});
