import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/unstable/http";
import type { ReadingPositionOpenPolicy } from "../../../shared/types/userPrefs.ts";
import { decode } from "../../../shared/schema.ts";
import {
  StoredReadingPosition,
  type SourceReadingPosition,
} from "../../../shared/types/readingPositions.ts";
import { bookclubClient } from "../net/bookclubClient.ts";
import { readLocal, writeLocal } from "../storage.ts";

const STORAGE_KEY = "bookclub.readingPositions:v1";
const PositionCache = Schema.Record(
  Schema.String,
  Schema.Struct({ position: StoredReadingPosition }),
);

/** The account, club and book that a reader's saved places belong to. */
export interface ReaderRef {
  userId: string;
  groupId: string;
  sourceId: string;
}

export const readerKey = ({ userId, groupId, sourceId }: ReaderRef): string =>
  `${userId}:${groupId}:${sourceId}`;

/** Between devices the later change wins, and a tie keeps what is already here. */
export const isNewer = (
  a: { updatedAt: string },
  b: { updatedAt: string } | null | undefined,
): boolean => !b || Date.parse(a.updatedAt) > Date.parse(b.updatedAt);

const loadAll = () => decode(PositionCache, readLocal(STORAGE_KEY)) ?? {};

export const localPosition = (ref: ReaderRef): StoredReadingPosition | undefined =>
  loadAll()[readerKey(ref)]?.position;

/** Every place this device holds for one account. */
export const localPositions = (userId: string): readonly StoredReadingPosition[] =>
  Object.entries(loadAll()).flatMap(([key, { position }]) =>
    key.startsWith(`${userId}:`) ? [position] : [],
  );

const mergePositions = (userId: string, positions: readonly StoredReadingPosition[]): void => {
  const held = loadAll();
  const newer = positions
    .map((position) => [readerKey({ ...position, userId }), { position }] as const)
    .filter(([key, { position }]) => isNewer(position, held[key]?.position));
  if (newer.length > 0) writeLocal(STORAGE_KEY, { ...held, ...Object.fromEntries(newer) });
};

export function recordPosition(ref: ReaderRef, position: SourceReadingPosition): void {
  const { groupId, sourceId } = ref;
  const stored = { ...position, groupId, sourceId, updatedAt: new Date().toISOString() };
  writeLocal(STORAGE_KEY, { ...loadAll(), [readerKey(ref)]: { position: stored } });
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
    if (saved.position !== null) mergePositions(ref.userId, [saved.position]);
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
    if (position !== null) mergePositions(ref.userId, [position]);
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
    Effect.map(({ positions }) => mergePositions(userId, positions)),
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
