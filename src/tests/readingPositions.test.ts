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

const USER_ID = "user-1";
const GROUP_ID = "group-1";
const SOURCE_ID = "source-1";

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
    const first = setLocalReadingPosition(USER_ID, GROUP_ID, SOURCE_ID, {
      kind: "pdf",
      page: 2,
      scrollRatio: 0,
      zoom: 100,
      percentage: 0.2,
    });
    const answer = Deferred.makeUnsafe<StoredReadingPosition | null>();
    const push = vi.fn(() => Deferred.await(answer));
    const syncing = Effect.runPromise(
      syncReadingPositionWith(
        { fetch: () => Effect.succeed(null), push },
        USER_ID,
        GROUP_ID,
        SOURCE_ID,
      ),
    );
    expect(push).toHaveBeenCalledOnce();

    vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
    const latest = setLocalReadingPosition(USER_ID, GROUP_ID, SOURCE_ID, {
      kind: "pdf",
      page: 3,
      scrollRatio: 0,
      zoom: 100,
      percentage: 0.3,
    });
    await Effect.runPromise(Deferred.succeed(answer, first.position));
    await syncing;

    const settled = getReadingPosition(USER_ID, GROUP_ID, SOURCE_ID, "pdf");
    expect(settled?.position).toEqual(latest.position);
    expect(settled?.lastSyncedPosition).toEqual(first.position);
    expect(settled?.sync.status).toBe("dirty");
  });

  it("retries a persisted syncing record after a previous runtime stopped", async () => {
    const record = setLocalReadingPosition(USER_ID, GROUP_ID, SOURCE_ID, {
      kind: "epub",
      cfi: "epubcfi(/6/2)",
      percentage: 0.1,
    });
    localStorage.setItem(
      "bookclub.readingPositions:v1",
      JSON.stringify({
        [`${USER_ID}:${GROUP_ID}:${SOURCE_ID}`]: {
          ...record,
          sync: { ...record.sync, status: "syncing" },
        },
      }),
    );
    const push = vi.fn(() => Effect.succeed(record.position));

    await expect(
      Effect.runPromise(
        syncReadingPositionWith(
          { fetch: () => Effect.succeed(null), push },
          USER_ID,
          GROUP_ID,
          SOURCE_ID,
        ),
      ),
    ).resolves.toBe(true);
    expect(push).toHaveBeenCalledOnce();
  });
});
