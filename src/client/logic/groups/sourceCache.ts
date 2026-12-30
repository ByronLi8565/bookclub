import * as Effect from "effect/Effect";
import { BOOKS_STORE, idbGet, idbPut } from "../db.ts";
import { isNative } from "../net/api.ts";
import { getNativeSource, putNativeSource } from "./nativeSourceStore.ts";

// Best effort on the web, where a book can always be downloaded again; the
// durable, offline-guaranteed store on native.
export const getCachedSource = (sourceId: string): Promise<File | null> =>
  isNative
    ? getNativeSource(sourceId)
    : Effect.runPromise(
        idbGet<File>(BOOKS_STORE, sourceId).pipe(
          Effect.map((file) => file ?? null),
          Effect.orElseSucceed(() => null),
        ),
      );

export const putCachedSource = (sourceId: string, file: File): Promise<void> =>
  isNative
    ? putNativeSource(sourceId, file)
    : Effect.runPromise(idbPut(BOOKS_STORE, sourceId, file).pipe(Effect.ignore));
