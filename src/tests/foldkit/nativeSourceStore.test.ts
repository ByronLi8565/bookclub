// @vitest-environment jsdom

import { nativeFiles, nativePlugins } from "../fixtures/nativePlatform.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserReaderEnvironment } from "../../client/foldkit/reader.ts";
import { getCachedSource, putCachedSource } from "../../client/logic/groups/sourceCache.ts";

const BLOB = "books/source-1";
const SIDECAR = "books/source-1.meta";

const book = () => new File(["PK the whole book"], "emma.epub", { type: "application/epub+zip" });

describe("the native book store", () => {
  const downloads: string[] = [];
  beforeEach(() => {
    nativeFiles.clear();
    downloads.length = 0;
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = String(input);
      // Node's own blob is not one a jsdom File can hold, so data URLs are decoded into jsdom's.
      if (url.startsWith("data:")) {
        const bytes = new Blob([atob(url.split(",")[1] ?? "")]);
        return Promise.resolve({ blob: () => Promise.resolve(bytes) });
      }
      downloads.push(url);
      return Promise.resolve(new Response("PK the whole book"));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const openBook = async () =>
    new TextDecoder().decode(await browserReaderEnvironment.loadSource("source-1", "club"));

  it("opens a saved book without the network", async () => {
    await putCachedSource("source-1", book());

    expect(await openBook()).toBe("PK the whole book");
    expect((await getCachedSource("source-1"))?.name).toBe("emma.epub");
    expect(downloads).toEqual([]);
  });

  it.each([
    ["missing its sidecar", () => nativeFiles.delete(SIDECAR)],
    ["holding half a sidecar", () => nativeFiles.set(SIDECAR, '{"name":"emma')],
    ["holding an unreadable sidecar", () => nativeFiles.set(SIDECAR, "{}")],
    ["holding half the book", () => nativeFiles.set(BLOB, btoa("PK the wh"))],
  ])("downloads the book again when the copy is %s", async (_case, damage) => {
    await putCachedSource("source-1", book());
    damage();

    expect(await openBook()).toBe("PK the whole book");
    expect(downloads).toHaveLength(1);
    await vi.waitFor(async () => expect(await getCachedSource("source-1")).not.toBeNull());
  });

  it("leaves nothing behind when the sidecar cannot be written", async () => {
    const { writeFile } = nativePlugins.Filesystem;
    vi.spyOn(nativePlugins.Filesystem, "writeFile").mockImplementation((call) =>
      call.path === SIDECAR ? Promise.reject(new Error("disk full")) : writeFile(call),
    );

    await expect(putCachedSource("source-1", book())).rejects.toThrow("disk full");
    expect([...nativeFiles.keys()]).toEqual([]);
  });
});
