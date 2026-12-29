// @vitest-environment jsdom
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getReadingPosition,
  setLocalReadingPosition,
  syncReadingPositionWith,
} from "../client/logic/settings/readingPositions.ts";
import type { StoredReadingPosition } from "../shared/types/readingPositions.ts";

const ref = { userId: "user-1", groupId: "group-1", sourceId: "source-1" };

describe("reading-position sync", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not overwrite navigation that happens while a sync request is in flight", async () => {
    const first = setLocalReadingPosition(ref, {
      kind: "pdf",
      page: 2,
      scrollRatio: 0,
      zoom: 100,
      percentage: 0.2,
    });
    const answer = Deferred.makeUnsafe<StoredReadingPosition | null>();
    const push = vi.fn(() => Deferred.await(answer));
    const syncing = Effect.runPromise(
      syncReadingPositionWith({ fetch: () => Effect.succeed(null), push }, ref),
    );
    expect(push).toHaveBeenCalledOnce();

    vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
    const latest = setLocalReadingPosition(ref, {
      kind: "pdf",
      page: 3,
      scrollRatio: 0,
      zoom: 100,
      percentage: 0.3,
    });
    await Effect.runPromise(Deferred.succeed(answer, first.position));
    await syncing;

    const settled = getReadingPosition(ref, "pdf");
    expect(settled?.position).toEqual(latest.position);
    expect(settled?.lastSyncedPosition).toEqual(first.position);
    expect(settled?.sync.status).toBe("dirty");
  });

  it("retries a persisted syncing record after a previous runtime stopped", async () => {
    const record = setLocalReadingPosition(ref, {
      kind: "epub",
      cfi: "epubcfi(/6/2)",
      percentage: 0.1,
    });
    localStorage.setItem(
      "bookclub.readingPositions:v1",
      JSON.stringify({
        ["user-1:group-1:source-1"]: { ...record, sync: { ...record.sync, status: "syncing" } },
      }),
    );
    const push = vi.fn(() => Effect.succeed(record.position));

    await expect(
      Effect.runPromise(syncReadingPositionWith({ fetch: () => Effect.succeed(null), push }, ref)),
    ).resolves.toBe(true);
    expect(push).toHaveBeenCalledOnce();
  });
});
