import * as Effect from "effect/Effect";
import type { SourceKind } from "../../../shared/types/sources.ts";
import type { ReadingPositionOpenPolicy } from "../../../shared/types/userPrefs.ts";
import { decode } from "../../../shared/schema.ts";
import {
  ReadingPositionCache,
  type SourceReadingPosition,
  type ReadingPositionRecord,
  type StoredReadingPosition,
} from "../../../shared/types/readingPositions.ts";
import { bookclubClient } from "../net/bookclubClient.ts";
import { readVersionedLocal, writeLocal } from "../storage.ts";

const STORAGE_KEY = "bookclub.readingPositions:v1";
const LEGACY_STORAGE_KEY = "bookclub.readingPositions";
const syncingKeys = new Set<string>();

/** The account, club and book that a reader's saved places belong to. */
export interface ReaderRef {
  userId: string;
  groupId: string;
  sourceId: string;
}

export const readerKey = ({ userId, groupId, sourceId }: ReaderRef): string =>
  `${userId}:${groupId}:${sourceId}`;

const samePosition = (a: StoredReadingPosition | null, b: StoredReadingPosition | null): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

const loadAll = (): Record<string, ReadingPositionRecord> =>
  decode(ReadingPositionCache, readVersionedLocal(STORAGE_KEY, LEGACY_STORAGE_KEY)) ?? {};

const getRecord = (ref: ReaderRef): ReadingPositionRecord | null =>
  loadAll()[readerKey(ref)] ?? null;

/** Files a place under its book, dirty until it is the one the server holds. */
function saveRecord(
  ref: ReaderRef,
  position: StoredReadingPosition,
  lastSyncedPosition: StoredReadingPosition | null,
): ReadingPositionRecord {
  const positions = loadAll();
  const key = readerKey(ref);
  const record: ReadingPositionRecord = {
    position,
    lastSyncedPosition,
    sync: {
      status: samePosition(position, lastSyncedPosition) ? "clean" : "dirty",
      lastSyncAttemptAt: positions[key]?.sync.lastSyncAttemptAt ?? null,
      lastSyncError: null,
    },
  };
  writeLocal(STORAGE_KEY, { ...positions, [key]: record });
  return record;
}

export function getReadingPosition(ref: ReaderRef, kind: SourceKind): ReadingPositionRecord | null {
  const record = getRecord(ref);
  return record?.position.kind === kind ? record : null;
}

export function setLocalReadingPosition(
  ref: ReaderRef,
  position: SourceReadingPosition,
): ReadingPositionRecord {
  const { groupId, sourceId } = ref;
  const stored = { ...position, groupId, sourceId, updatedAt: new Date().toISOString() };
  return saveRecord(ref, stored, getRecord(ref)?.lastSyncedPosition ?? null);
}

function mergeServerReadingPosition(userId: string, position: StoredReadingPosition): void {
  const ref = { userId, groupId: position.groupId, sourceId: position.sourceId };
  const local = getRecord(ref)?.position;
  const localIsNewer =
    local !== undefined && Date.parse(local.updatedAt) > Date.parse(position.updatedAt);
  saveRecord(ref, localIsNewer ? local : position, position);
}

/** How a position reaches the server, kept apart from the local record cache. */
export interface ReadingPositionTransport<E> {
  fetch: (groupId: string, sourceId: string) => Effect.Effect<StoredReadingPosition | null, E>;
  push: (
    groupId: string,
    sourceId: string,
    position: StoredReadingPosition,
  ) => Effect.Effect<StoredReadingPosition | null, E>;
}

export const syncReadingPositionWith = Effect.fn("ReadingPositions.syncWith")(function* <E>(
  transport: ReadingPositionTransport<E>,
  ref: ReaderRef,
): Effect.fn.Return<boolean, E | Error> {
  const key = readerKey(ref);
  if (syncingKeys.has(key)) return false;
  const record = getRecord(ref);
  if (!record || samePosition(record.position, record.lastSyncedPosition)) return false;
  syncingKeys.add(key);
  const result = yield* transport
    .push(ref.groupId, ref.sourceId, record.position)
    .pipe(Effect.ensuring(Effect.sync(() => syncingKeys.delete(key))));
  if (!result) return yield* Effect.fail(new Error("missing_position"));
  mergeServerReadingPosition(ref.userId, result);
  return true;
});

/**
 * Where the reader's place is kept. The local record cache is authoritative for
 * opening — it answers offline and without a round trip — while the server copy
 * is merged in when it arrives and pushed back when it falls behind.
 */
export interface ReaderPositions {
  /** The place to open at, preferring the newer of local and server. */
  restore: (
    input: ReaderRef & { kind: SourceKind; policy: ReadingPositionOpenPolicy },
  ) => Effect.Effect<SourceReadingPosition | null>;
  /** Record where the reader is now. Local only: syncing is its own step. */
  record: (input: ReaderRef & { position: SourceReadingPosition }) => Effect.Effect<void>;
  /** Push a local place the server has not seen yet. */
  sync: (input: ReaderRef) => Effect.Effect<void>;
}

const accountTransport: ReadingPositionTransport<unknown> = {
  fetch: (groupId, sourceId) =>
    bookclubClient.pipe(
      Effect.flatMap((client) => client.accounts.readingPosition({ query: { groupId, sourceId } })),
      Effect.map(({ position }) => position ?? null),
    ),
  push: (groupId, sourceId, position) =>
    bookclubClient.pipe(
      Effect.flatMap((client) =>
        client.accounts.setReadingPosition({ payload: { groupId, sourceId, position } }),
      ),
      Effect.map(({ position: stored }) => stored ?? null),
    ),
};

export const browserReaderPositions: ReaderPositions = {
  restore: ({ kind, policy, ...ref }) =>
    Effect.gen(function* () {
      const local = getReadingPosition(ref, kind)?.position ?? null;
      const refresh = accountTransport.fetch(ref.groupId, ref.sourceId).pipe(
        Effect.map((position) => position && mergeServerReadingPosition(ref.userId, position)),
        // A failed lookup must not strand an offline-capable reader on a
        // loading shell; the last local place remains the safe fallback.
        Effect.ignore,
      );
      if (policy === "prefer-local") {
        Effect.runFork(refresh);
        return local;
      }
      yield* refresh;
      return getReadingPosition(ref, kind)?.position ?? local;
    }),
  record: ({ position, ...ref }) =>
    Effect.sync(() => {
      setLocalReadingPosition(ref, position);
    }),
  sync: (ref) => syncReadingPositionWith(accountTransport, ref).pipe(Effect.ignore),
};
