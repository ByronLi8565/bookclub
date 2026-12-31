import * as Effect from "effect/Effect";
import { idbGet, idbPut, READER_SNAPSHOTS_STORE } from "../db.ts";

export interface RenderSnapshot {
  dataUrl: string;
  width: number;
  height: number;
  /** The page drawn and the paper it was drawn on, which an earlier release did not keep. */
  page?: number;
  background?: string;
}

export const getRenderSnapshot = (sourceId: string): Promise<RenderSnapshot | null> =>
  Effect.runPromise(
    idbGet<RenderSnapshot>(READER_SNAPSHOTS_STORE, sourceId).pipe(
      Effect.map((stored) => stored ?? null),
      Effect.orElseSucceed(() => null),
    ),
  );

export const putRenderSnapshot = (sourceId: string, snapshot: RenderSnapshot): Promise<void> =>
  Effect.runPromise(idbPut(READER_SNAPSHOTS_STORE, sourceId, snapshot).pipe(Effect.ignore));
