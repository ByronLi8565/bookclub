import * as Schema from "effect/Schema";
import { decode } from "../../../shared/schema.ts";
import { bookKey, isNewer, type BookRecord } from "../../../shared/types/bookRecords.ts";
import { readLocal, writeLocal } from "../storage.ts";

/** The account, club and book that a reader's saved records belong to. */
export interface ReaderRef {
  userId: string;
  groupId: string;
  sourceId: string;
}

/**
 * One kind of record this device keeps for every account that used it. `saved` reads
 * and writes the stored form as records by `userId:keyOf(record)`.
 */
export const deviceRecords = <A extends BookRecord, Saved>({
  storageKey,
  saved,
  keyOf = bookKey,
}: {
  storageKey: string;
  saved: Schema.Codec<Readonly<Record<string, A>>, Saved>;
  keyOf?: (record: A) => string;
}) => {
  const load = () => decode(saved, readLocal(storageKey)) ?? {};
  const save = (records: Readonly<Record<string, A>>) =>
    writeLocal(storageKey, Schema.encodeSync(saved)(records));
  const without = (userId: string, record: A) => {
    const { [`${userId}:${keyOf(record)}`]: _dropped, ...others } = load();
    return others;
  };
  const all = (userId: string): readonly A[] =>
    Object.entries(load()).flatMap(([key, record]) =>
      key.startsWith(`${userId}:`) ? [record] : [],
    );

  return {
    all,
    inBook: (ref: ReaderRef): readonly A[] =>
      all(ref.userId).filter((record) => bookKey(record) === bookKey(ref)),
    put: (userId: string, record: A): void => {
      save({ ...without(userId, record), [`${userId}:${keyOf(record)}`]: record });
    },
    forget: (userId: string, record: A): void => {
      save(without(userId, record));
    },
    /** Takes in the account's records that are later than the ones here. */
    merge: (userId: string, incoming: readonly A[]): void => {
      const held = load();
      const newer = incoming
        .map((record) => [`${userId}:${keyOf(record)}`, record] as const)
        .filter(([key, record]) => isNewer(record, held[key]));
      if (newer.length > 0) save({ ...held, ...Object.fromEntries(newer) });
    },
    /** The records here that the account has yet to see. */
    unsent: (held: readonly A[], account: readonly A[]): readonly A[] => {
      const seen = new Map(account.map((record) => [keyOf(record), record]));
      return held.filter((record) => isNewer(record, seen.get(keyOf(record))));
    },
  };
};
