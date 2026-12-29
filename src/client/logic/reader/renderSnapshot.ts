import type { SourceKind } from "../../../shared/types/sources.ts";
import * as Effect from "effect/Effect";
import { idbGet, idbPut, READER_SNAPSHOTS_STORE } from "../db.ts";
import { makeLruCache } from "./lruCache.ts";

export interface RenderSnapshot {
  sourceId: string;
  kind: SourceKind;
  locationKey: string;
  width: number;
  height: number;
  dataUrl: string;
  capturedAt: number;
}

const snapshots = makeLruCache<RenderSnapshot>({ maxEntries: 8 });

export async function getRenderSnapshot(sourceId: string): Promise<RenderSnapshot | null> {
  const snapshot = snapshots.get(sourceId);
  if (snapshot) return snapshot;
  const stored = await Effect.runPromise(
    idbGet<RenderSnapshot>(READER_SNAPSHOTS_STORE, sourceId).pipe(Effect.orElseSucceed(() => null)),
  );
  if (stored) snapshots.put(sourceId, stored);
  return stored ?? null;
}

export async function putRenderSnapshot(snapshot: RenderSnapshot): Promise<void> {
  snapshots.put(snapshot.sourceId, snapshot);
  await Effect.runPromise(
    idbPut(READER_SNAPSHOTS_STORE, snapshot.sourceId, snapshot).pipe(Effect.ignore),
  );
}
