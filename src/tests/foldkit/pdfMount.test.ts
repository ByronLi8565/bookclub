// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { Runtime } from "foldkit";
import { m } from "foldkit/message";
import type { TextLayerBuilder } from "pdfjs-dist/web/pdf_viewer.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PdfDocumentLoadFailed,
  PdfDocumentReady,
  PdfSpreadRendered,
  makePdfMount,
  pdfSearchMatches,
  pdfTextRange,
  type PdfMountEnvironment,
  type PdfMountMessage,
  type PdfRenderTask,
} from "../../client/foldkit/mounts/pdf.ts";
import type { PdfPageLayout } from "../../shared/types/userPrefs.ts";
import { pdfAnchor } from "../../shared/types/notes.ts";
import { pageGeometry, type PDFDocumentProxy } from "../../client/logic/sources/pdf.ts";

const MOBY_DICK = readFileSync(`${process.cwd()}/assets/moby-dick.pdf`);
const WORKER_PATH = `${process.cwd()}/node_modules/pdfjs-dist/build/pdf.worker.min.mjs`;
type ShimTarget = Uint8Array | Map<unknown, unknown> | PromiseConstructor | Math;

function ensureMember(target: ShimTarget, name: string, value: unknown): void {
  if (name in target) return;
  Object.defineProperty(target, name, { value, configurable: true, writable: true });
}

// jsdom's realm predates the builtins pdf.js parsing relies on and provides no
// canvas backend. These shims make the *parsing* half of pdf.js runnable here;
// rasterization stays a seam the tests drive, because jsdom cannot rasterize.
function installPdfJsBrowserShims(): void {
  ensureMember(Uint8Array.prototype, "toHex", function toHex(this: Uint8Array) {
    return [...this].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  });
  ensureMember(Uint8Array.prototype, "toBase64", function toBase64(this: Uint8Array) {
    return Buffer.from(this).toString("base64");
  });
  ensureMember(Map.prototype, "getOrInsertComputed", function getOrInsertComputed<
    K,
    V,
  >(this: Map<K, V>, key: K, compute: (key: K) => V) {
    if (!this.has(key)) this.set(key, compute(key));
    return this.get(key);
  });
  ensureMember(Promise, "try", (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
    Promise.resolve().then(() => fn(...args)),
  );
  ensureMember(Math, "sumPrecise", (values: Iterable<number>) =>
    [...values].reduce((sum, value) => sum + value, 0),
  );
  // pdf.js only probes for these constructors at import time in a DOM realm.
  vi.stubGlobal("DOMMatrix", function DOMMatrixStub() {});
  vi.stubGlobal("Path2D", function Path2DStub() {});
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0),
  );
}

// The application loader resolves the worker through a Vite asset URL, which
// only exists when the app is served; under Node the worker is a real file.
async function loadRealDocument(bytes: ArrayBuffer): Promise<PDFDocumentProxy> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = WORKER_PATH;
  return pdfjs.getDocument({ data: bytes }).promise;
}

const mobyDickBytes = (): Promise<ArrayBuffer> =>
  new File([new Uint8Array(MOBY_DICK)], "moby-dick.pdf").arrayBuffer();

const settledTask = (): PdfRenderTask => ({ promise: Promise.resolve(), cancel: () => {} });

interface PendingTask extends PdfRenderTask {
  cancelled: number;
}
// Never settles on its own; cancelling rejects it, as pdf.js does.
const pendingTask = (): PendingTask => {
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((_, rejectPromise) => {
    reject = rejectPromise;
  });
  const task: PendingTask = {
    cancelled: 0,
    promise,
    cancel: () => {
      task.cancelled += 1;
      reject(new Error("Rendering cancelled"));
    },
  };
  return task;
};

interface ExclusiveRender {
  readonly page: number;
  readonly finish: () => void;
}

// Like pdf.js, refuses a canvas another unfinished render is still drawing into.
const exclusiveRasterizer = () => {
  const inUse = new Set<HTMLCanvasElement>();
  const renders: ExclusiveRender[] = [];
  const rasterize: PdfMountEnvironment["rasterize"] = ({ page, canvas }) => {
    if (inUse.has(canvas)) {
      return { promise: Promise.reject(new Error("Cannot use the same canvas")), cancel: () => {} };
    }
    inUse.add(canvas);
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    }).finally(() => inUse.delete(canvas));
    renders.push({ page: page.pageNumber, finish });
    return { promise, cancel: () => fail(new Error("Rendering cancelled")) };
  };
  return { rasterize, renders };
};

const sizePane = (width: number, height: number): void => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height);
};

const stubCanvasContext = (): void => {
  // SAFETY: copying a raster only draws into the context.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions
  const context = { drawImage: () => {} } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
};

const testEnvironment = (overrides: Partial<PdfMountEnvironment> = {}): PdfMountEnvironment => ({
  loadSource: mobyDickBytes,
  prepareDocument: () => Promise.resolve(),
  loadDocument: loadRealDocument,
  rasterize: settledTask,
  loadTextLayerBuilder: null,
  devicePixelRatio: () => 1,
  cacheDocumentsAcrossMounts: false,
  captureSnapshots: false,
  prefetchAdjacentPages: false,
  ...overrides,
});

const OpenedSource = m("OpenedSource", { sourceId: Schema.String });
const Model = Schema.Struct({ sourceId: Schema.String, page: Schema.Number });
type Model = typeof Model.Type;
type Message = PdfMountMessage | typeof OpenedSource.Type;

// One reader element per source: the keyed element makes a source switch a
// destroy/insert, which is what releases the prior Mount's live resources.
function runReader(
  environment: PdfMountEnvironment,
  initialSourceId = "source-a",
  { layout = "single", page = 1 }: { layout?: PdfPageLayout; page?: number } = {},
) {
  const received: Message[] = [];
  const container = document.createElement("div");
  container.id = "foldkit-pdf-mount-test";
  document.body.appendChild(container);
  const adapter = makePdfMount(environment);
  const PdfDocument = adapter.Mount;

  const handle = Runtime.embed(
    Runtime.makeElement<Model, Message>({
      Model,
      container,
      init: () => [{ sourceId: initialSourceId, page }, []],
      update: (model, message) => {
        received.push(message);
        return [
          message._tag === "OpenedSource" ? { ...model, sourceId: message.sourceId } : model,
          [],
        ];
      },
      view: (model, h) =>
        h.main(
          [],
          [
            h.button([h.OnClick(OpenedSource({ sourceId: "source-b" }))], ["switch"]),
            h.div(
              [
                h.Key(`pdf:${model.sourceId}`),
                h.OnMount(
                  PdfDocument({
                    sourceId: model.sourceId,
                    groupRef: "club-abc123",
                    initialPage: model.page,
                    zoom: 100,
                    layout,
                    colors: { background: "#fff", text: "#000" },
                    smartArrows: "instant",
                  }),
                ),
              ],
              [],
            ),
          ],
        ),
      devTools: false,
      slow: false,
    }),
  );
  return { adapter, handle, received };
}

const messagesOf = (received: readonly Message[], tag: Message["_tag"]) =>
  received.filter((message) => message._tag === tag);

const spreadsOf = (received: readonly Message[]) =>
  received.filter((message) => message._tag === "PdfSpreadRendered");

const switchSource = () => document.querySelector("button")?.click();

describe("PDF Foldkit Mount", () => {
  beforeEach(() => {
    installPdfJsBrowserShims();
    // jsdom lays nothing out, and a pane without a width counts as hidden.
    sizePane(800, 900);
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("acquires the real document and publishes ready and rendered events", async () => {
    const { handle, received } = runReader(testEnvironment());

    await vi.waitFor(() => expect(messagesOf(received, "PdfSpreadRendered")).toHaveLength(1), {
      timeout: 5_000,
    });
    const [ready] = messagesOf(received, "PdfDocumentReady");
    const [rendered] = messagesOf(received, "PdfSpreadRendered");
    expect(Schema.is(PdfDocumentReady)(ready) && ready.totalPages).toBe(468);
    expect(Schema.is(PdfDocumentReady)(ready) && ready.title).toBe("Herman Melville, Moby Dick");
    expect(Schema.is(PdfSpreadRendered)(rendered) && rendered.pages).toEqual([1]);
    expect(Schema.is(PdfSpreadRendered)(rendered) && rendered.atStart).toBe(true);
    // Reading position follows the render, so the Model never holds a handle.
    expect(messagesOf(received, "PdfPositionChanged").length).toBeGreaterThan(0);
    // The reader DOM belongs to the Mount, not to the view.
    expect(document.querySelectorAll(".pdf-scroller")).toHaveLength(1);

    handle.dispose();
    await vi.waitFor(() => expect(document.querySelector(".pdf-scroller")).toBeNull());
  }, 10_000);

  it("rerenders the current page when a backgrounded tab becomes visible", async () => {
    const rasterized: number[] = [];
    const { handle, received } = runReader(
      testEnvironment({
        rasterize: ({ page }) => {
          rasterized.push(page.pageNumber);
          return settledTask();
        },
      }),
    );
    await vi.waitFor(() => expect(messagesOf(received, "PdfSpreadRendered")).toHaveLength(1), {
      timeout: 5_000,
    });

    document.dispatchEvent(new Event("visibilitychange"));

    await vi.waitFor(() => expect(rasterized.filter((page) => page === 1)).toHaveLength(2));
    expect(messagesOf(received, "PdfSpreadRendered")).toHaveLength(2);
    handle.dispose();
  }, 10_000);

  it("turns to a prefetched page without rasterizing it again", async () => {
    stubCanvasContext();
    const rasterized: number[] = [];
    const { adapter, handle, received } = runReader(
      testEnvironment({
        prefetchAdjacentPages: true,
        rasterize: ({ page, canvas }) => {
          canvas.width = 100;
          canvas.height = 120;
          rasterized.push(page.pageNumber);
          return settledTask();
        },
      }),
    );

    await vi.waitFor(() => expect(rasterized).toContain(2), { timeout: 5_000 });
    expect(rasterized.filter((page) => page === 2)).toHaveLength(1);
    await Effect.runPromise(adapter.turnPage("next"));
    await vi.waitFor(() => expect(messagesOf(received, "PdfSpreadRendered")).toHaveLength(2));
    expect(rasterized.filter((page) => page === 2)).toHaveLength(1);

    handle.dispose();
  }, 10_000);

  it("adopts an in-flight prefetch when its page is requested", async () => {
    stubCanvasContext();
    let finishPrefetch!: () => void;
    const rasterized: number[] = [];
    const { adapter, handle, received } = runReader(
      testEnvironment({
        prefetchAdjacentPages: true,
        rasterize: ({ page, canvas }) => {
          canvas.width = 100;
          canvas.height = 120;
          rasterized.push(page.pageNumber);
          return page.pageNumber === 2
            ? {
                promise: new Promise<void>((resolve) => {
                  finishPrefetch = resolve;
                }),
                cancel: () => {},
              }
            : settledTask();
        },
      }),
    );

    await vi.waitFor(() => expect(finishPrefetch).toBeDefined(), { timeout: 5_000 });
    const turned = Effect.runPromise(adapter.turnPage("next"));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(rasterized.filter((page) => page === 2)).toHaveLength(1);
    finishPrefetch();
    await turned;
    await vi.waitFor(() => expect(messagesOf(received, "PdfSpreadRendered")).toHaveLength(2));
    expect(rasterized.filter((page) => page === 2)).toHaveLength(1);

    handle.dispose();
  }, 10_000);

  it("renders a page itself when the prefetch it was waiting on fails", async () => {
    stubCanvasContext();
    let failPrefetch!: (error: Error) => void;
    const rasterized: number[] = [];
    const { adapter, handle, received } = runReader(
      testEnvironment({
        prefetchAdjacentPages: true,
        rasterize: ({ page }) => {
          rasterized.push(page.pageNumber);
          const prefetch = page.pageNumber === 2 && failPrefetch === undefined;
          return prefetch
            ? {
                promise: new Promise<void>((_resolve, reject) => {
                  failPrefetch = reject;
                }),
                cancel: () => {},
              }
            : settledTask();
        },
      }),
    );

    await vi.waitFor(() => expect(failPrefetch).toBeDefined(), { timeout: 5_000 });
    const turned = Effect.runPromise(adapter.turnPage("next"));
    // The same handoff the adoption test uses: the turn reaches the pending
    // prefetch before it fails.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    failPrefetch(new Error("prefetch failed"));
    await turned;

    await vi.waitFor(() => expect(messagesOf(received, "PdfSpreadRendered")).toHaveLength(2));
    expect(rasterized.filter((page) => page === 2)).toHaveLength(2);
    // The reader's colors are themed, so the spread stays hidden until revealed.
    const canvas = document.querySelector<HTMLCanvasElement>(".pdf-pane canvas");
    expect(canvas?.style.visibility).toBe("visible");

    handle.dispose();
  }, 10_000);

  it("shows the newest page when turns outrun the page still being drawn", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rasterize, renders } = exclusiveRasterizer();
    const { adapter, handle, received } = runReader(testEnvironment({ rasterize }));
    await vi.waitFor(() => expect(renders.map(({ page }) => page)).toEqual([1]), {
      timeout: 5_000,
    });

    const second = Effect.runPromise(adapter.turnPage("next"));
    await vi.waitFor(() => expect(renders.map(({ page }) => page)).toEqual([1, 2]));
    const third = Effect.runPromise(adapter.turnPage("next"));
    await vi.waitFor(() => expect(renders.map(({ page }) => page)).toEqual([1, 2, 3]));
    renders.at(-1)?.finish();
    await Promise.all([second, third]);

    await vi.waitFor(() => expect(spreadsOf(received).map(({ pages }) => pages)).toEqual([[3]]));
    expect(document.querySelector<HTMLElement>(".pdf-pane canvas")?.style.visibility).toBe(
      "visible",
    );
    expect(errors, "a cancelled render is not a failure").not.toHaveBeenCalled();
    expect(messagesOf(received, "PdfDocumentLoadFailed")).toEqual([]);
    handle.dispose();
  }, 10_000);

  it("reports a page that fails to draw instead of taking it for a cancelled one", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const damaged = new Error("damaged page");
    const { adapter, handle, received } = runReader(
      testEnvironment({
        rasterize: ({ page }) =>
          page.pageNumber === 2
            ? { promise: Promise.reject(damaged), cancel: () => {} }
            : settledTask(),
      }),
    );
    await vi.waitFor(() => expect(spreadsOf(received)).toHaveLength(1), { timeout: 5_000 });

    await Effect.runPromise(adapter.turnPage("next"));
    expect(errors).toHaveBeenCalledWith("PDF reader command failed", damaged);
    handle.dispose();

    const opening = runReader(
      testEnvironment({
        rasterize: () => ({ promise: Promise.reject(damaged), cancel: () => {} }),
      }),
    );
    await vi.waitFor(() =>
      expect(opening.received).toContainEqual(
        PdfDocumentLoadFailed({ sourceId: "source-a", message: "damaged page" }),
      ),
    );
    opening.handle.dispose();
  }, 10_000);

  it("fits a double page to the spread it shows, however it got there", async () => {
    sizePane(1200, 800);
    const { adapter, handle, received } = runReader(testEnvironment(), "source-a", {
      layout: "auto",
      page: 200,
    });
    const shown = () => spreadsOf(received).at(-1);
    await vi.waitFor(() => expect(shown()?.pages).toEqual([200, 201]), { timeout: 5_000 });
    const opened = shown()?.zoom;
    await Effect.runPromise(adapter.fitToText);
    await vi.waitFor(() => expect(spreadsOf(received)).toHaveLength(2));
    expect(opened).toBe(shown()?.zoom);

    await Effect.runPromise(adapter.goTo(pdfAnchor(303, [])));
    await vi.waitFor(() => expect(shown()?.pages).toEqual([302, 303]));
    const jumped = shown()?.zoom;
    await Effect.runPromise(adapter.fitToText);
    await vi.waitFor(() => expect(spreadsOf(received)).toHaveLength(4));
    expect(jumped).toBe(shown()?.zoom);
    handle.dispose();
  }, 10_000);

  it("keeps its zoom when a hidden pane leaves it nothing to fit", async () => {
    sizePane(1200, 800);
    const { adapter, handle, received } = runReader(testEnvironment());
    await vi.waitFor(() => expect(spreadsOf(received)).toHaveLength(1), { timeout: 5_000 });
    const shown = spreadsOf(received)[0]?.zoom;
    sizePane(0, 800);
    await Effect.runPromise(adapter.fitToText);
    await vi.waitFor(() => expect(spreadsOf(received)).toHaveLength(2));
    expect(spreadsOf(received)[1]?.zoom).toBe(shown);
    handle.dispose();
  }, 10_000);

  it("keeps the newest page's fit when an earlier page is measured last", async () => {
    sizePane(1200, 800);
    let releaseSlowPage = () => {};
    const slowPage = new Promise<void>((resolve) => {
      releaseSlowPage = resolve;
    });
    const { adapter, handle, received } = runReader(
      testEnvironment({
        loadDocument: async (bytes) => {
          const doc = await loadRealDocument(bytes);
          const getPage = doc.getPage.bind(doc);
          doc.getPage = async (page) => {
            if (page === 2) await slowPage;
            return getPage(page);
          };
          return doc;
        },
      }),
    );
    await vi.waitFor(() => expect(spreadsOf(received)).toHaveLength(1), { timeout: 5_000 });

    const turned = Effect.runPromise(adapter.turnPage("next"));
    await Effect.runPromise(adapter.goTo(pdfAnchor(200, [])));
    await vi.waitFor(() => expect(spreadsOf(received)).toHaveLength(2));
    releaseSlowPage();
    await turned;
    await Effect.runPromise(adapter.setColors({ background: "#000000", text: "#ffffff" }));
    await vi.waitFor(() => expect(spreadsOf(received).length).toBeGreaterThan(2));

    const [, fitted, ...later] = spreadsOf(received);
    expect(fitted?.pages).toEqual([200]);
    expect(later.map(({ zoom }) => zoom)).toEqual(later.map(() => fitted?.zoom));
    handle.dispose();
  }, 10_000);

  it("prefetches the page before the last one", async () => {
    stubCanvasContext();
    const rasterized: number[] = [];
    const { handle } = runReader(
      testEnvironment({
        prefetchAdjacentPages: true,
        rasterize: ({ page, canvas }) => {
          canvas.width = 100;
          canvas.height = 120;
          rasterized.push(page.pageNumber);
          return settledTask();
        },
      }),
      "source-a",
      { page: 468 },
    );

    await vi.waitFor(() => expect(rasterized).toEqual([468, 467]), { timeout: 5_000 });
    handle.dispose();
  }, 10_000);

  it("fails a search over an unreadable page without crashing the reader", async () => {
    const { adapter, handle, received } = runReader(
      testEnvironment({
        loadDocument: async (bytes) => {
          const doc = await loadRealDocument(bytes);
          const getPage = doc.getPage.bind(doc);
          doc.getPage = (page) =>
            page === 3 ? Promise.reject(new Error("damaged page")) : getPage(page);
          return doc;
        },
      }),
    );
    await vi.waitFor(() => expect(spreadsOf(received)).toHaveLength(1), { timeout: 5_000 });

    const outcome = adapter.search("whale").pipe(
      Effect.as("found"),
      Effect.catch(() => Effect.succeed("failed")),
    );
    await expect(Effect.runPromise(outcome)).resolves.toBe("failed");
    handle.dispose();
  }, 10_000);

  it("keeps a newer text layer when an older one fails to load", async () => {
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [new DOMRect(10, 10, 20, 10)],
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 100, 100),
    );
    class FakeTextLayerBuilder {
      readonly div = document.createElement("div");
      constructor() {
        this.div.innerHTML = "<span>whale</span>";
      }
      render(): Promise<void> {
        return Promise.resolve();
      }
      cancel(): void {}
    }
    const loads: {
      resolve: (ctor: typeof TextLayerBuilder) => void;
      reject: (error: Error) => void;
    }[] = [];
    const { adapter, handle, received } = runReader(
      testEnvironment({
        loadTextLayerBuilder: () =>
          new Promise((resolve, reject) => {
            loads.push({ resolve, reject });
          }),
      }),
    );

    await vi.waitFor(() => expect(loads).toHaveLength(1), { timeout: 5_000 });
    await Effect.runPromise(adapter.turnPage("next"));
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    // SAFETY: the Mount constructs the builder and uses only div, render, and cancel.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions
    loads[1]?.resolve(FakeTextLayerBuilder as unknown as typeof TextLayerBuilder);
    await vi.waitFor(() => expect(document.querySelector(".pdf-pane-inner span")).not.toBeNull());
    loads[0]?.reject(new Error("text layer chunk failed"));
    // A macrotask boundary: every microtask the rejection schedules has run.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    const word = document.querySelector(".pdf-pane-inner span")?.firstChild;
    if (!word) throw new Error("no text layer word");
    const range = document.createRange();
    range.setStart(word, 0);
    range.setEnd(word, 5);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));

    await vi.waitFor(() =>
      expect(
        messagesOf(received, "PdfSelectionChanged").some(
          (message) => message._tag === "PdfSelectionChanged" && message.anchor !== null,
        ),
      ).toBe(true),
    );

    word.textContent = "sea whale";
    range.setStart(word, 3);
    range.setEnd(word, 4);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await vi.waitFor(() =>
      expect(
        messagesOf(received, "PdfSelectionChanged").at(-1),
        "a lone space offers nothing to highlight",
      ).toMatchObject({ anchor: null }),
    );
    // SAFETY: removing the test's own shim restores jsdom's Range prototype.
    delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
    handle.dispose();
  }, 10_000);

  it("absorbs a failed render in the reader's Commands", async () => {
    let broken = false;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { adapter, handle, received } = runReader(
      testEnvironment({
        loadDocument: async (bytes) => {
          const doc = await loadRealDocument(bytes);
          const getPage = doc.getPage.bind(doc);
          doc.getPage = (page) =>
            broken ? Promise.reject(new Error("pdf.js worker is gone")) : getPage(page);
          return doc;
        },
      }),
    );
    await vi.waitFor(() => expect(messagesOf(received, "PdfSpreadRendered")).toHaveLength(1), {
      timeout: 5_000,
    });

    broken = true;
    await expect(Effect.runPromise(adapter.fitToText)).resolves.toBeUndefined();
    await expect(Effect.runPromise(adapter.setZoom(150))).resolves.toBeUndefined();
    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalledWith("PDF reader command failed", expect.any(Error));

    broken = false;
    handle.dispose();
  }, 10_000);

  it("releases the prior document and render task when the source switches", async () => {
    const tasks: PendingTask[] = [];
    const opened: string[] = [];
    const documents: PDFDocumentProxy[] = [];
    const { handle, received } = runReader(
      testEnvironment({
        loadSource: (sourceId) => {
          opened.push(sourceId);
          return mobyDickBytes();
        },
        loadDocument: async (bytes) => {
          const doc = await loadRealDocument(bytes);
          documents.push(doc);
          return doc;
        },
        rasterize: () => {
          const task = pendingTask();
          tasks.push(task);
          return task;
        },
      }),
    );

    await vi.waitFor(() => expect(tasks).toHaveLength(1), { timeout: 5_000 });
    switchSource();

    await vi.waitFor(() => expect(opened).toEqual(["source-a", "source-b"]), { timeout: 5_000 });
    expect(tasks[0]?.cancelled).toBe(1);
    await vi.waitFor(() => expect(documents[0]?.loadingTask.destroyed).toBe(true));
    await vi.waitFor(() => expect(messagesOf(received, "PdfDocumentReady")).toHaveLength(2));
    // The replacement element owns exactly one reader; the prior one is gone.
    expect(document.querySelectorAll(".pdf-scroller")).toHaveLength(1);

    handle.dispose();
    await vi.waitFor(() => expect(documents[1]?.loadingTask.destroyed).toBe(true));
  }, 10_000);

  it("publishes a load failure and still releases the element's resources", async () => {
    const { handle, received } = runReader(
      testEnvironment({
        loadSource: () =>
          new File([new TextEncoder().encode("this is not a pdf")], "broken.pdf").arrayBuffer(),
      }),
    );

    await vi.waitFor(() => expect(messagesOf(received, "PdfDocumentLoadFailed")).toHaveLength(1), {
      timeout: 5_000,
    });
    const [failure] = messagesOf(received, "PdfDocumentLoadFailed");
    expect(Schema.is(PdfDocumentLoadFailed)(failure) && failure.sourceId).toBe("source-a");
    expect(Schema.is(PdfDocumentLoadFailed)(failure) && failure.message).not.toBe("");
    expect(messagesOf(received, "PdfDocumentReady")).toHaveLength(0);

    handle.dispose();
    await vi.waitFor(() => expect(document.querySelector(".pdf-scroller")).toBeNull());
  }, 10_000);

  it("destroys a document that finishes loading after the element was released", async () => {
    const late = await loadRealDocument(await mobyDickBytes());
    let deliver!: (doc: PDFDocumentProxy) => void;
    const { handle } = runReader(
      testEnvironment({
        loadDocument: () =>
          new Promise<PDFDocumentProxy>((resolve) => {
            deliver = resolve;
          }),
      }),
    );

    await vi.waitFor(() => expect(deliver).toBeDefined(), { timeout: 5_000 });
    handle.dispose();
    // Effect interruption cannot cancel the underlying pdf.js promise, so the
    // handle only becomes reachable after release and must still be destroyed.
    deliver(late);
    await vi.waitFor(() => expect(late.loadingTask.destroyed).toBe(true));
  }, 10_000);

  it("reopens an immutable source without reading or parsing its bytes again", async () => {
    let sourceLoads = 0;
    let documentLoads = 0;
    const environment = testEnvironment({
      cacheDocumentsAcrossMounts: true,
      loadSource: () => {
        sourceLoads += 1;
        return mobyDickBytes();
      },
      loadDocument: (bytes) => {
        documentLoads += 1;
        return loadRealDocument(bytes);
      },
    });

    const first = runReader(environment, "cached-content-hash");
    await vi.waitFor(() => expect(messagesOf(first.received, "PdfSpreadRendered")).toHaveLength(1));
    first.handle.dispose();
    const second = runReader(environment, "cached-content-hash");
    await vi.waitFor(() =>
      expect(messagesOf(second.received, "PdfSpreadRendered")).toHaveLength(1),
    );

    expect(sourceLoads).toBe(1);
    expect(documentLoads).toBe(1);
    second.handle.dispose();
  }, 10_000);

  it("keeps PDF search as text offsets until the rendered range can supply geometry", async () => {
    const doc = await loadRealDocument(await mobyDickBytes());
    const geometry = new Map([[1, await pageGeometry(await doc.getPage(1))]]);
    const word = geometry.get(1)?.text.trim().split(/\s+/u)[1] ?? "";

    const matches = pdfSearchMatches(geometry, word);
    expect(word).not.toBe("");
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]).toMatchObject({
      anchor: { kind: "pdf-text", page: 1, rects: [] },
      pdfRange: { page: 1, startNode: 0, endNode: 0 },
    });
    expect(pdfSearchMatches(geometry, "zzzunlikelyquery")).toEqual([]);
    await doc.loadingTask.destroy();
  }, 10_000);

  it("resolves search offsets through the same DOM Range used by PDF selections", () => {
    const layer = document.createElement("div");
    layer.className = "textLayer";
    layer.innerHTML = "<span>unrelated glyphs</span><span>Of the monstrous pictures</span>";

    const range = pdfTextRange(layer, {
      page: 1,
      startNode: 1,
      startOffset: 3,
      endNode: 1,
      endOffset: 6,
    });

    expect(range?.toString()).toBe("the");
  });
});
