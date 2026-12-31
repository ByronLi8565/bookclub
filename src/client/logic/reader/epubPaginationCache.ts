import * as Schema from "effect/Schema";
import { decode } from "../../../shared/schema.ts";
import { readLocal, writeLocal } from "../storage.ts";
import type { EpubPagination } from "./epubPagination.ts";

const STORAGE_KEY = "bookclub.epubPagination:v2";
const MAX_CACHED_PAGINATIONS = 12;

/** Counted books, the latest used first. */
const StoredPaginations = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    total: Schema.Number,
    divisor: Schema.Number,
    offsets: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
  }),
);

const stored = () => decode(StoredPaginations, readLocal(STORAGE_KEY)) ?? [];

export function getCachedEpubPagination(key: string): EpubPagination | null {
  const found = stored().find((entry) => entry.key === key);
  return found
    ? { total: found.total, divisor: found.divisor, offsetByIndex: new Map(found.offsets) }
    : null;
}

export function putCachedEpubPagination(
  key: string,
  { total, divisor, offsetByIndex }: EpubPagination,
): void {
  const others = stored().filter((entry) => entry.key !== key);
  const entries = [{ key, total, divisor, offsets: [...offsetByIndex] }, ...others];
  writeLocal(STORAGE_KEY, entries.slice(0, MAX_CACHED_PAGINATIONS));
}
