// @vitest-environment jsdom
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { localBookmarks, setBookmark, syncBookmarks } from "../client/logic/settings/bookmarks.ts";
import {
  localPosition,
  pushPosition,
  recordPosition,
  restorePosition,
} from "../client/logic/settings/readingPositions.ts";
import { SetBookmarkRequest, type StoredBookmark } from "../shared/types/bookmarks.ts";
import {
  SetReadingPositionRequest,
  type StoredReadingPosition,
} from "../shared/types/readingPositions.ts";

const ref = { userId: "reader-1", groupId: "group-1", sourceId: "source-1" };
const at = (page: number) => ({
  kind: "pdf" as const,
  page,
  scrollRatio: 0,
  zoom: 100,
  percentage: page / 10,
});
const dated = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

/** The account as the worker keeps it: the later change wins. */
interface Account {
  online: boolean;
  /** How many requests fail before the next one is answered. */
  failures: number;
  position: StoredReadingPosition | null;
  bookmarks: StoredBookmark[];
}
const account: Account = { online: true, failures: 0, position: null, bookmarks: [] };

const answer = async (request: Request): Promise<Response> => {
  if (!account.online || account.failures-- > 0) throw new TypeError("Failed to fetch");
  const sent: unknown = request.method === "PUT" ? await request.json() : null;
  if (request.url.includes("/me/bookmarks")) {
    if (sent !== null) {
      const { bookmark } = Schema.decodeUnknownSync(SetBookmarkRequest)(sent);
      const saved = account.bookmarks.find(({ color }) => color === bookmark.color);
      if (!saved || saved.updatedAt <= bookmark.updatedAt)
        account.bookmarks = [...account.bookmarks.filter((one) => one !== saved), bookmark];
    }
    return Response.json({ bookmarks: account.bookmarks });
  }
  if (sent !== null) {
    const { position } = Schema.decodeUnknownSync(SetReadingPositionRequest)(sent);
    if (!account.position || account.position.updatedAt <= position.updatedAt)
      account.position = position;
  }
  return Response.json({ position: account.position });
};

const clock = (second: number) => vi.setSystemTime(dated(second));

beforeEach(() => {
  localStorage.clear();
  Object.assign(account, { online: true, failures: 0, position: null, bookmarks: [] });
  vi.useFakeTimers({ toFake: ["Date"] });
  clock(1);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    answer(new Request(new URL(String(input), "http://club.test"), init)),
  );
});

describe("reading position", () => {
  const open = () => Effect.runPromise(restorePosition(ref, "prefer-sync"));

  it("opens at a place read offline, and sends it once the account answers", async () => {
    account.position = { ...ref, ...at(2), updatedAt: dated(0) };
    account.online = false;
    recordPosition(ref, at(7));
    await Effect.runPromise(pushPosition(ref));
    expect(await open()).toMatchObject({ page: 7 });

    account.online = true;
    expect(await open()).toMatchObject({ page: 7 });
    await vi.waitFor(() => expect(account.position).toMatchObject({ page: 7 }));
  });

  it("gives way to a later place from another device", async () => {
    recordPosition(ref, at(3));
    account.position = { ...ref, ...at(50), updatedAt: dated(9) };
    await Effect.runPromise(pushPosition(ref));
    expect(account.position).toMatchObject({ page: 50 });
    expect(await open()).toMatchObject({ page: 50 });
  });

  it("keeps a page turned to while an earlier one was still being sent", async () => {
    recordPosition(ref, at(2));
    const sending = Effect.runPromise(pushPosition(ref));
    clock(2);
    recordPosition(ref, at(3));
    await sending;
    expect(localPosition(ref)).toMatchObject({ page: 3 });
  });

  it("reads the record earlier versions left on the device", () => {
    const position = { ...ref, ...at(4), updatedAt: dated(0) };
    const sync = { status: "syncing", lastSyncAttemptAt: null, lastSyncError: null };
    localStorage.setItem(
      "bookclub.readingPositions:v1",
      JSON.stringify({ "reader-1:group-1:source-1": { position, lastSyncedPosition: null, sync } }),
    );
    expect(localPosition(ref)).toMatchObject({ page: 4 });
  });
});

describe("bookmarks", () => {
  const sync = () => Effect.runPromise(syncBookmarks(ref));
  const live = (bookmarks: readonly StoredBookmark[]) =>
    bookmarks.filter(({ deletedAt }) => deletedAt === null).map(({ color }) => color);

  it("carries a bookmark and a removal made offline to the account", async () => {
    setBookmark(ref, "red", at(1), false);
    await sync();
    expect(live(account.bookmarks)).toEqual(["red"]);

    account.online = false;
    clock(2);
    setBookmark(ref, "red", at(1), true);
    setBookmark(ref, "blue", at(5), false);
    expect(live(await sync())).toEqual(["blue"]);

    account.online = true;
    await sync();
    expect(live(account.bookmarks)).toEqual(["blue"]);
  });

  it("reads the account again when the first read fails, before a new one can replace what it holds", async () => {
    account.bookmarks = [
      { ...ref, color: "red", position: at(9), updatedAt: dated(0), deletedAt: null },
    ];
    account.failures = 1;
    expect(live(await sync())).toEqual(["red"]);
  });

  it("takes another device's later change to a color without sending its own back", async () => {
    setBookmark(ref, "red", at(1), false);
    await sync();
    const [saved] = account.bookmarks;
    account.bookmarks = [{ ...saved!, updatedAt: dated(9), deletedAt: dated(9) }];
    expect(live(await sync())).toEqual([]);
    expect(live(localBookmarks(ref))).toEqual([]);
    expect(live(account.bookmarks)).toEqual([]);
  });
});
