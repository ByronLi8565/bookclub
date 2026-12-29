import * as Schema from "effect/Schema";
import { decode } from "../../../shared/schema.ts";
import { readLocal, writeLocal } from "../storage.ts";
import type { EpubPagination } from "./epubPagination.ts";
import { makeLruCache } from "./lruCache.ts";

const STORAGE_KEY = "bookclub.epubPagination:v1";
const MAX_CACHED_PAGINATIONS = 12;

const StoredPagination = Schema.Struct({
  key: Schema.String,
  total: Schema.Number,
  divisor: Schema.Number,
  offsets: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
  lastUsedAt: Schema.Number,
});
const StoredPaginations = Schema.Array(StoredPagination);
type StoredPagination = typeof StoredPagination.Type;

const memory = makeLruCache<EpubPagination>({ maxEntries: MAX_CACHED_PAGINATIONS });

function stored(): readonly StoredPagination[] {
  return decode(StoredPaginations, readLocal(STORAGE_KEY)) ?? [];
}

export function getCachedEpubPagination(key: string): EpubPagination | null {
  const cached = memory.get(key);
  if (cached !== null) return cached;
  const persisted = stored().find((entry) => entry.key === key);
  if (persisted === undefined) return null;
  const { total, divisor, offsets } = persisted;
  const pagination = { total, divisor, offsetByIndex: new Map(offsets) };
  memory.put(key, pagination);
  return pagination;
}

export function putCachedEpubPagination(key: string, pagination: EpubPagination): void {
  memory.put(key, pagination);
  const { total, divisor, offsetByIndex } = pagination;
  const entry = { key, total, divisor, offsets: [...offsetByIndex], lastUsedAt: Date.now() };
  const entries = [...stored().filter((other) => other.key !== key), entry]
    .toSorted((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_CACHED_PAGINATIONS);
  writeLocal(STORAGE_KEY, entries);
}
