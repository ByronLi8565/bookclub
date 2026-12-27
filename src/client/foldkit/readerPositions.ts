import { Effect } from "effect";
import type { SourceReadingPosition } from "../../shared/types/readingPositions.ts";
import type { SourceKind } from "../../shared/types/sources.ts";
import type { ReadingPositionOpenPolicy } from "../../shared/types/userPrefs.ts";
import { bookclubClient } from "../logic/net/bookclubClient.ts";
import {
  fetchReadingPositionWith,
  getReadingPosition,
  setLocalReadingPosition,
  syncReadingPositionWith,
  type ReadingPositionTransport,
} from "../logic/settings/readingPositions.ts";

/** The account, club and book that a reader's saved places belong to. */
export interface ReaderRef {
  userId: string;
  groupId: string;
  sourceId: string;
}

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

const clientTransport: ReadingPositionTransport<unknown> = {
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
  restore: ({ userId, groupId, sourceId, kind, policy }) =>
    Effect.gen(function* () {
      const local = getReadingPosition(userId, groupId, sourceId, kind)?.position ?? null;
      const refresh = fetchReadingPositionWith(clientTransport, userId, groupId, sourceId).pipe(
        // A failed lookup must not strand an offline-capable reader on a
        // loading shell; the last local place remains the safe fallback.
        Effect.orElseSucceed(() => null),
      );
      if (policy === "prefer-local") {
        Effect.runFork(refresh);
        return local;
      }
      yield* refresh;
      return getReadingPosition(userId, groupId, sourceId, kind)?.position ?? local;
    }),
  record: ({ userId, groupId, sourceId, position }) =>
    Effect.sync(() => {
      setLocalReadingPosition(userId, groupId, sourceId, position);
    }),
  sync: ({ userId, groupId, sourceId }) =>
    syncReadingPositionWith(clientTransport, userId, groupId, sourceId).pipe(
      Effect.asVoid,
      Effect.orElseSucceed(() => {}),
    ),
};
