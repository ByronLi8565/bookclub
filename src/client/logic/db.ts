import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// IndexedDB upgrades run cumulatively; preserve existing stores when bumping DB_VERSION.
const DB_NAME = "bookclub";
const DB_VERSION = 3;

export const BOOKS_STORE = "books";
export const NOTES_STORE = "notes";
export const READER_SNAPSHOTS_STORE = "reader-snapshots";

export class PersistError extends Schema.TaggedError<PersistError>()("IndexedDb.PersistError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  let blocked = false;
  const forget = () => {
    if (dbPromise === pending) dbPromise = null;
  };
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.addEventListener("blocked", () => {
      // The request still exists after rejection. Share the failure until it settles
      // so repeated cache lookups don't queue more upgrades behind the old tab.
      blocked = true;
      reject(new Error("IndexedDB upgrade is blocked by another tab"));
    });
    req.addEventListener("upgradeneeded", () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(BOOKS_STORE)) db.createObjectStore(BOOKS_STORE);
      if (!db.objectStoreNames.contains(NOTES_STORE)) db.createObjectStore(NOTES_STORE);
      if (!db.objectStoreNames.contains(READER_SNAPSHOTS_STORE))
        db.createObjectStore(READER_SNAPSHOTS_STORE);
    });
    req.addEventListener("success", () => {
      const db = req.result;
      if (blocked) {
        db.close();
        forget();
        return;
      }
      db.addEventListener("versionchange", () => {
        db.close();
        forget();
      });
      db.addEventListener("close", forget);
      resolve(db);
    });
    req.addEventListener("error", () => {
      forget();
      reject(req.error);
    });
  });
  dbPromise = pending;
  pending.catch(() => {
    if (!blocked) forget();
  });
  return pending;
}

const request = Effect.fn("IndexedDb.request")(function* <T>(
  store: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest,
): Effect.fn.Return<T, PersistError> {
  return yield* Effect.tryPromise({
    try: async () => {
      const db = await open();
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const dbRequest = run(tx.objectStore(store));
        // A write that succeeded can still be undone, when the disk is full say, until
        // its transaction completes. A request that failed aborts it.
        tx.addEventListener("complete", () => resolve(dbRequest.result));
        tx.addEventListener("abort", () => reject(tx.error ?? dbRequest.error));
      });
    },
    catch: (cause) => new PersistError({ operation: `IndexedDb.${mode}.${store}`, cause }),
  });
});

export const idbGet = Effect.fn("IndexedDb.get")(function* <T>(
  store: string,
  key: string,
): Effect.fn.Return<T | undefined, PersistError> {
  return yield* request<T | undefined>(store, "readonly", (objectStore) => objectStore.get(key));
});

export const idbPut = Effect.fn("IndexedDb.put")(function* (
  store: string,
  key: string,
  value: unknown,
): Effect.fn.Return<void, PersistError> {
  yield* request<IDBValidKey>(store, "readwrite", (objectStore) => objectStore.put(value, key));
});

/** Replaces a value with one made from it, with no other tab's write in between. */
export const idbUpdate = Effect.fn("IndexedDb.update")(function* (
  store: string,
  key: string,
  update: (current: unknown) => unknown,
): Effect.fn.Return<void, PersistError> {
  yield* request<unknown>(store, "readwrite", (objectStore) => {
    const read = objectStore.get(key);
    read.addEventListener("success", () => objectStore.put(update(read.result), key));
    return read;
  });
});
