// @vitest-environment jsdom
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getLocalBookmarks,
  mergeBookmarks,
  restoreBookmarksWith,
  setLocalBookmark,
  syncBookmarksWith,
} from "../client/logic/settings/bookmarks.ts";
import type { BookmarkColor } from "../shared/types/bookmarks.ts";

const ref = { userId: "reader-1", groupId: "group-1", sourceId: "source-1" };
const position = { kind: "epub" as const, cfi: "epubcfi(/6/8)", percentage: 0.21 };

const save = (color: BookmarkColor) =>
  setLocalBookmark({ ...ref, color, position, deleted: false });
const remove = (color: BookmarkColor) =>
  setLocalBookmark({ ...ref, color, position, deleted: true });

describe("bookmark storage", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-22T12:00:00.000Z"));
  });

  afterEach(() => vi.useRealTimers());

  it("keeps one latest record per color, including deletion tombstones", () => {
    save("red");
    vi.setSystemTime(new Date("2026-08-22T12:00:01.000Z"));
    const removed = remove("red");

    expect(getLocalBookmarks(ref)).toEqual([removed]);
    expect(removed.deletedAt).toBe("2026-08-22T12:00:01.000Z");
  });

  it("prefers the newest color record when merging another device", () => {
    const local = save("blue");
    const remote = {
      ...local,
      position: { ...position, cfi: "epubcfi(/6/10)" },
      updatedAt: "2026-08-22T12:00:02.000Z",
    };

    expect(mergeBookmarks(ref, [remote])).toEqual([remote]);
  });

  it("pushes a changed slot once and skips it when the server already has it", async () => {
    const bookmark = save("orange");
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

    await Effect.runPromise(syncBookmarksWith(transport, ref));
    await Effect.runPromise(syncBookmarksWith(transport, ref));
    expect(pushed).toEqual(["orange"]);
  });

  it("retries an unsent deletion when the server read fails", async () => {
    const deleted = remove("red");
    let sent: typeof deleted | undefined;
    const transport = {
      fetch: () => Effect.fail("offline"),
      push: (bookmark: typeof deleted) =>
        Effect.sync(() => {
          sent = bookmark;
          return [bookmark];
        }),
    };

    await Effect.runPromise(syncBookmarksWith(transport, ref));
    expect(sent).toEqual(deleted);
  });

  it("accepts a newer remote deletion without pushing the old bookmark", async () => {
    const local = save("red");
    const updatedAt = new Date(Date.parse(local.updatedAt) + 1_000).toISOString();
    const deleted = { ...local, updatedAt, deletedAt: updatedAt };
    const transport = {
      fetch: () => Effect.succeed([deleted]),
      push: () => Effect.die("an older bookmark should not be pushed"),
    };
    const result = await Effect.runPromise(syncBookmarksWith(transport, ref));
    expect(result).toEqual([deleted]);
  });

  it("reads the account again after the opening read failed, then stops asking", async () => {
    const remote = save("red");
    localStorage.clear();
    let online = false;
    const fetch = vi.fn(() => (online ? Effect.succeed([remote]) : Effect.fail("offline")));
    const transport = { fetch, push: () => Effect.die("this device has nothing to push") };

    expect(await Effect.runPromise(restoreBookmarksWith(transport, ref))).toEqual([]);
    online = true;
    expect(await Effect.runPromise(syncBookmarksWith(transport, ref))).toEqual([remote]);

    localStorage.clear();
    await Effect.runPromise(syncBookmarksWith(transport, ref));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("retries a tied deletion after another color's response and a failed write", async () => {
    const red = save("red");
    const removed = remove("blue");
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

    await Effect.runPromise(syncBookmarksWith(transport, ref));
    expect(getLocalBookmarks(ref)).toEqual([red, removed]);

    failDeletion = false;
    await Effect.runPromise(syncBookmarksWith(transport, ref));
    expect(remote).toEqual([red, removed]);
  });
});
