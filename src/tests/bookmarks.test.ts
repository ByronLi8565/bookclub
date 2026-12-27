// @vitest-environment jsdom
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getLocalBookmarks,
  mergeBookmarks,
  setLocalBookmark,
  syncBookmarksWith,
} from "../client/logic/settings/bookmarks.ts";

const USER_ID = "reader-1";
const GROUP_ID = "group-1";
const SOURCE_ID = "source-1";
const position = { kind: "epub" as const, cfi: "epubcfi(/6/8)", percentage: 0.21 };

describe("bookmark storage", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-22T12:00:00.000Z"));
  });

  afterEach(() => vi.useRealTimers());

  it("keeps one latest record per color, including deletion tombstones", () => {
    setLocalBookmark({
      userId: USER_ID,
      groupId: GROUP_ID,
      sourceId: SOURCE_ID,
      color: "red",
      position,
      deleted: false,
    });
    vi.setSystemTime(new Date("2026-08-22T12:00:01.000Z"));
    const removed = setLocalBookmark({
      userId: USER_ID,
      groupId: GROUP_ID,
      sourceId: SOURCE_ID,
      color: "red",
      position,
      deleted: true,
    });

    expect(getLocalBookmarks(USER_ID, GROUP_ID, SOURCE_ID)).toEqual([removed]);
    expect(removed.deletedAt).toBe("2026-08-22T12:00:01.000Z");
  });

  it("prefers the newest color record when merging another device", () => {
    const local = setLocalBookmark({
      userId: USER_ID,
      groupId: GROUP_ID,
      sourceId: SOURCE_ID,
      color: "blue",
      position,
      deleted: false,
    });
    const remote = {
      ...local,
      position: { ...position, cfi: "epubcfi(/6/10)" },
      updatedAt: "2026-08-22T12:00:02.000Z",
    };

    expect(mergeBookmarks(USER_ID, GROUP_ID, SOURCE_ID, [remote])).toEqual([remote]);
  });

  it("pushes a changed slot once and skips it when the server already has it", async () => {
    const bookmark = setLocalBookmark({
      userId: USER_ID,
      groupId: GROUP_ID,
      sourceId: SOURCE_ID,
      color: "orange",
      position,
      deleted: false,
    });
    const pushed: string[] = [];
    let saved: (typeof bookmark)[] = [];
    const transport = {
      fetch: () => Effect.sync(() => saved),
      push: (candidate: typeof bookmark) =>
        Effect.sync(() => {
          pushed.push(candidate.color);
          saved = [structuredClone(candidate)];
          return saved;
        }),
    };

    await Effect.runPromise(syncBookmarksWith(transport, USER_ID, GROUP_ID, SOURCE_ID));
    await Effect.runPromise(syncBookmarksWith(transport, USER_ID, GROUP_ID, SOURCE_ID));
    expect(pushed).toEqual(["orange"]);
  });
  it("retries an unsent deletion when the server read fails", async () => {
    const deleted = setLocalBookmark({
      userId: USER_ID,
      groupId: GROUP_ID,
      sourceId: SOURCE_ID,
      color: "red",
      position,
      deleted: true,
    });
    let sent: typeof deleted | undefined;
    const transport = {
      fetch: () => Effect.fail("offline"),
      push: (bookmark: typeof deleted) =>
        Effect.sync(() => {
          sent = bookmark;
          return [bookmark];
        }),
    };

    await Effect.runPromise(syncBookmarksWith(transport, USER_ID, GROUP_ID, SOURCE_ID));
    expect(sent).toEqual(deleted);
  });

  it("accepts a newer remote deletion without pushing the old bookmark", async () => {
    const local = setLocalBookmark({
      userId: USER_ID,
      groupId: GROUP_ID,
      sourceId: SOURCE_ID,
      color: "red",
      position,
      deleted: false,
    });
    const updatedAt = new Date(Date.parse(local.updatedAt) + 1_000).toISOString();
    const deleted = { ...local, updatedAt, deletedAt: updatedAt };
    const transport = {
      fetch: () => Effect.succeed([deleted]),
      push: () => Effect.die("an older bookmark should not be pushed"),
    };
    const result = await Effect.runPromise(
      syncBookmarksWith(transport, USER_ID, GROUP_ID, SOURCE_ID),
    );
    expect(result).toEqual([deleted]);
  });
  it("retries a tied deletion after another color's response and a failed write", async () => {
    const red = setLocalBookmark({
      userId: USER_ID,
      groupId: GROUP_ID,
      sourceId: SOURCE_ID,
      color: "red",
      position,
      deleted: false,
    });
    const removed = setLocalBookmark({
      userId: USER_ID,
      groupId: GROUP_ID,
      sourceId: SOURCE_ID,
      color: "blue",
      position,
      deleted: true,
    });
    let remote: (typeof removed)[] = [{ ...removed, deletedAt: null }];
    let failDeletion = true;
    const transport = {
      fetch: () => Effect.sync(() => remote),
      push: (bookmark: typeof removed) => {
        if (bookmark.color === removed.color && failDeletion) return Effect.fail("offline");
        return Effect.sync(() => {
          remote = [...remote.filter(({ color }) => color !== bookmark.color), bookmark];
          return remote;
        });
      },
    };

    await Effect.runPromise(syncBookmarksWith(transport, USER_ID, GROUP_ID, SOURCE_ID));
    expect(getLocalBookmarks(USER_ID, GROUP_ID, SOURCE_ID)).toEqual([red, removed]);

    failDeletion = false;
    await Effect.runPromise(syncBookmarksWith(transport, USER_ID, GROUP_ID, SOURCE_ID));
    expect(remote).toEqual([red, removed]);
  });
});
