// @vitest-environment jsdom
//
// epub.js cannot finish a render under jsdom, so what a reader sees belongs to
// the browser journeys. These cover the opens and teardowns those cannot time,
// and the damaged books they do not have.

import { readFileSync } from "node:fs";
import { Schema } from "effect";
import ePub from "epubjs";
import { Runtime } from "foldkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeEpubMount, openEpub } from "../../client/foldkit/mounts/epub.ts";

const dorianBytes = (): ArrayBuffer => {
  // A jsdom-realm ArrayBuffer; JSZip rejects node's Buffer ArrayBuffer.
  const bytes = new Uint8Array(readFileSync("assets/dorian.epub"));
  return bytes.buffer;
};

/** File names sit uncompressed in the zip, so an equally long new name leaves an
 *  intact archive whose package document points at files that are not there. */
const dorianRenaming = (from: string, to: string): ArrayBuffer => {
  const archive = Buffer.from(dorianBytes()).toString("latin1").replaceAll(from, to);
  const bytes = new Uint8Array(Buffer.from(archive, "latin1"));
  return bytes.buffer;
};

const opening = {
  sourceId: "a",
  layout: "auto",
  margins: "medium",
  fontSizePoints: 16,
  colors: { background: "#fff", text: "#000", link: "#00e" },
} as const;

/** Mounts a reader over the given bytes, showing each Message it publishes. */
function mountReader(loadSource: () => Promise<ArrayBuffer>) {
  const { Mount } = makeEpubMount(loadSource);
  const container = document.createElement("div");
  container.id = "foldkit-epub-mount-test";
  document.body.appendChild(container);
  return Runtime.embed(
    Runtime.makeElement({
      Model: Schema.Struct({ log: Schema.Array(Schema.String) }),
      container,
      init: () => [{ log: [] }, []],
      update: ({ log: seen }, message) => [{ log: [...seen, JSON.stringify(message)] }, []],
      view: ({ log: seen }, h) =>
        h.main(
          [],
          [
            h.pre([], [seen.join("\n")]),
            h.div([h.OnMount(Mount({ ...opening, groupRef: "club", initialCfi: null }))], []),
          ],
        ),
      devTools: false,
      slow: false,
    }),
  );
}

const openSession = (publish: (message: { readonly _tag: string }) => void = () => {}) => {
  const element = document.createElement("div");
  document.body.appendChild(element);
  return openEpub(ePub, element, opening, publish);
};

/** Drives a session while collecting the rejections nothing handled. */
const observeSession = async <Result>(
  use: (session: ReturnType<typeof openEpub>) => Promise<Result>,
) => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => void rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  const session = openSession();
  const result = await use(session);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  process.off("unhandledRejection", onRejection);
  return { session, result, rejections };
};

const log = () => document.querySelector("pre")?.textContent ?? "";
const logged = (text: string) =>
  vi.waitFor(() => expect(log()).toContain(text), { timeout: 5_000 });
describe("EPUB Foldkit Mount", () => {
  let iframeRangeObserver: MutationObserver;

  beforeEach(() => {
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, 0, 1, 1),
    });
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [],
    });
    vi.stubGlobal("scrollTo", () => {});
    iframeRangeObserver = new MutationObserver(() => {
      for (const frame of document.querySelectorAll("iframe")) {
        const frameDocument = frame.contentDocument;
        if (!frameDocument) continue;
        const frameRangePrototype = Object.getPrototypeOf(frameDocument.createRange());
        Object.defineProperty(frameRangePrototype, "getBoundingClientRect", {
          configurable: true,
          value: () => new DOMRect(0, 0, 1, 1),
        });
        Object.defineProperty(frameRangePrototype, "getClientRects", {
          configurable: true,
          value: () => [],
        });
        if (frame.contentWindow) frame.contentWindow.scrollTo = () => {};
      }
    });
    iframeRangeObserver.observe(document.body, { childList: true, subtree: true });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    );
  });

  afterEach(() => {
    iframeRangeObserver.disconnect();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("says why a book could not be fetched", async () => {
    const handle = mountReader(() => Promise.reject(new Error("source download failed")));
    await logged('"FailedEpubLoad","sourceId":"a","message":"source download failed"');
    handle.dispose();
  });

  it("rejects only the caller when a real session fails to open", async () => {
    const {
      session,
      result: failure,
      rejections,
    } = await observeSession((failing) =>
      failing.load(new TextEncoder().encode("not an epub").buffer, null).then(
        () => null,
        (error: unknown) => error,
      ),
    );

    expect(failure).not.toBeNull();
    expect(rejections).not.toContain(failure);
    session.destroy();
  });

  it("tears a real session down mid-open without throwing inside epub.js", async () => {
    // `renderTo` queues `start` behind `book.opened`. Destroying the rendition
    // before that queued task runs takes away the book reference it reads, and
    // it throws where no caller can catch it — the failure a reader sees as a
    // blank page. Opening a book that has been read before does exactly this,
    // because the restored place remounts the element.
    const { rejections } = await observeSession(async (session) => {
      // Not awaited: the teardown has to land while the open is still in flight.
      void session.load(dorianBytes(), null).catch(() => {});
      session.destroy();
      // The epub.js teardown waits for the open to settle; once the book is
      // destroyed, a macrotask boundary lets any stranded rejection surface.
      await vi.waitFor(() => expect(session.book.spine).toBeUndefined(), { timeout: 5_000 });
    });

    // Not "no rejections at all": jsdom cannot finish an epub.js render, so its
    // own teardown raises noise no amount of correctness here removes. The
    // regression has a shape of its own — epub.js reading a property off the
    // book reference the destroy dropped.
    const strandedReads = rejections
      .map(String)
      .filter((reason) => /reading '(package|navigation|spine|opened|packaging)'/u.test(reason));
    expect(strandedReads).toEqual([]);
  }, 10_000);

  it.each([
    ["the section it aimed for", "epub/text/chapter-1.xhtml", "epub/text/chapter-X.xhtml"],
    ["its contents file", "epub/toc.xhtml", "epub/gone.html"],
  ])(
    "opens a book whose archive is missing %s",
    async (_missing, from, to) => {
      const handle = mountReader(() => Promise.resolve(dorianRenaming(from, to)));

      await logged('"OpenedEpub","sourceId":"a","title":"The Picture of Dorian Gray"');
      handle.dispose();
    },
    10_000,
  );

  it("reports a book whose every section is missing from the archive", async () => {
    const handle = mountReader(() => Promise.resolve(dorianRenaming("epub/text/", "epub/gone/")));

    await logged('"message":"No displayable section found in epub"');
    expect(log()).not.toContain("OpenedEpub");
    handle.dispose();
  }, 10_000);

  it("keeps a passage painted while any highlight on it remains", () => {
    const published = vi.fn();
    const session = openSession(published);
    const cfi = "epubcfi(/6/8!/4/2/2)";
    let marks: ((event: Event) => void)[] = [];
    const view = {
      index: 3,
      highlight: (_cfi: string, _data: unknown, click: (event: Event) => void) =>
        void marks.push(click),
      unhighlight: () => void marks.pop(),
    };
    let views: unknown[] = [];
    Object.defineProperty(session.book.rendition, "views", { value: () => views });

    session.syncHighlights([{ id: "a", cfi }]);
    session.syncHighlights([]);
    views = [view];
    session.syncHighlights([
      { id: "a", cfi },
      { id: "b", cfi },
    ]);
    expect(marks).toHaveLength(1);
    session.syncHighlights([{ id: "b", cfi }]);
    expect(marks).toHaveLength(1);
    // A view can be given its highlights before epub.js announces it as rendered.
    void session.book.rendition.hooks.render.trigger(view);
    expect(marks).toHaveLength(1);
    marks[0]?.(new Event("touchstart"));
    marks[0]?.(new Event("click"));
    expect(published).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ _tag: "ClickedEpubHighlight", highlightId: "b" }),
    );

    session.syncHighlights([]);
    expect(marks).toEqual([]);
    session.destroy();
  });

  it("ignores a page turn before epub.js has installed its manager", async () => {
    const session = openSession();

    await expect(session.turnPage("previous")).resolves.toBeUndefined();

    session.destroy();
  });
});
