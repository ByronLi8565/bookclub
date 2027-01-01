// @vitest-environment jsdom

import { Effect, Schema } from "effect";
import { Runtime } from "foldkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePdfMount, type PdfMountMessage } from "../../client/foldkit/mounts/pdf.ts";
import type { PDFDocumentProxy, PDFPageProxy } from "../../client/logic/sources/pdf.ts";

// Races between page turns, prefetching and closing, over a pdf.js whose every
// drawing a test finishes by hand. What a page looks like is left to the
// browser journeys.

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

interface Drawing {
  readonly page: number;
  readonly finish: () => void;
  readonly fail: (error: Error) => void;
  state: "drawing" | "done" | "cancelled";
}

function fakeDocument(numPages = 9) {
  const drawings: Drawing[] = [];
  const destroy = vi.fn(() => Promise.resolve());
  const page = (pageNumber: number) => ({
    pageNumber,
    getViewport: ({ scale }: { scale: number }) => ({
      scale,
      width: 600 * scale,
      height: 800 * scale,
    }),
    getTextContent: () => Promise.resolve({ items: [] }),
    render() {
      const { promise, resolve, reject } = deferred<void>();
      const drawing: Drawing = {
        page: pageNumber,
        state: "drawing",
        finish: () => {
          drawing.state = "done";
          resolve();
        },
        fail: reject,
      };
      drawings.push(drawing);
      const cancel = () => {
        drawing.state = "cancelled";
        reject(new Error("Rendering cancelled"));
      };
      return { promise, cancel };
    },
  });
  // SAFETY: the Mount uses only the members given here.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions
  const doc = {
    numPages,
    loadingTask: { destroy },
    getMetadata: () => Promise.resolve({ info: { Title: "Moby Dick" } }),
    // SAFETY: as above, for one page.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions
    getPage: (number: number) => Promise.resolve(page(number) as unknown as PDFPageProxy),
  } as unknown as PDFDocumentProxy;
  return { doc, drawings, destroy };
}

function openReader(openDocument: () => Promise<PDFDocumentProxy>) {
  const received: PdfMountMessage[] = [];
  const container = document.createElement("div");
  container.id = "pdf-mount-test";
  document.body.appendChild(container);
  const pdf = makePdfMount({ loadSource: () => Promise.resolve(new ArrayBuffer(0)), openDocument });
  const mount = pdf.Mount({
    sourceId: "source-a",
    groupRef: "club-abc123",
    initialPage: 1,
    layout: "single",
    margins: "medium",
    colors: { background: "#ffffff", text: "#000000" },
  });
  const { dispose } = Runtime.embed(
    Runtime.makeElement<null, PdfMountMessage>({
      Model: Schema.Null,
      container,
      init: () => [null, []],
      update: (model, message) => {
        received.push(message);
        return [model, []];
      },
      view: (_model, h) => h.div([h.OnMount(mount)], []),
      devTools: false,
      slow: false,
    }),
  );
  const shown = () =>
    received.flatMap((message) => (message._tag === "PdfSpreadRendered" ? message.pages : []));
  return { pdf, received, shown, dispose };
}

describe("PDF Foldkit Mount", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900);
    // SAFETY: drawing goes to the fake pdf.js, which leaves the context alone.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions
    const context = { setTransform: () => {} } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  /** A reader showing page 1, with page 2 already being drawn beside it. */
  const openAtFirstPage = async () => {
    const book = fakeDocument();
    const reader = openReader(() => Promise.resolve(book.doc));
    const drawing = (page: number) => {
      const found = book.drawings.findLast((one) => one.page === page);
      if (!found) throw new Error(`page ${page} was never drawn`);
      return found;
    };
    const started = (page: number) => vi.waitFor(() => drawing(page));
    (await started(1)).finish();
    await started(2);
    return { ...book, ...reader, drawing, started };
  };

  it("turns to a page drawn ahead without drawing it twice", async () => {
    const { pdf, drawings, drawing, shown, dispose } = await openAtFirstPage();
    const turned = Effect.runPromise(pdf.turnPage("next", "off"));
    drawing(2).finish();
    await turned;
    expect(shown()).toEqual([1, 2]);
    expect(drawings.filter(({ page }) => page === 2)).toHaveLength(1);
    dispose();
  });

  it("shows only the newest page when turns outrun the one being drawn", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { pdf, drawing, started, shown, dispose } = await openAtFirstPage();
    const second = Effect.runPromise(pdf.turnPage("next", "off"));
    await vi.waitFor(() => expect(drawing(2).state).toBe("drawing"));
    const third = Effect.runPromise(pdf.turnPage("next", "off"));
    (await started(3)).finish();
    await Promise.all([second, third]);

    expect(shown()).toEqual([1, 3]);
    expect(drawing(2).state, "the page nobody waits for stops").toBe("cancelled");
    expect(errors, "giving way is not a failure").not.toHaveBeenCalled();
    dispose();
  });

  it("applies a zoom made while a page was still being drawn", async () => {
    const { pdf, drawing, received, dispose } = await openAtFirstPage();
    const turned = Effect.runPromise(pdf.turnPage("next", "off"));
    const zoomed = Effect.runPromise(pdf.setZoom(150));
    await vi.waitFor(() => {
      drawing(2).finish();
      expect(received.at(-1)).toMatchObject({ pages: [2], zoom: 150 });
    });
    await Promise.all([turned, zoomed]);
    dispose();
  });

  it("draws a page itself when drawing it ahead failed", async () => {
    const { pdf, drawing, drawings, shown, dispose } = await openAtFirstPage();
    drawing(2).fail(new Error("damaged page"));
    const turned = Effect.runPromise(pdf.turnPage("next", "off"));
    await vi.waitFor(() => expect(drawings.filter(({ page }) => page === 2)).toHaveLength(2));
    drawing(2).finish();
    await turned;
    expect(shown()).toEqual([1, 2]);
    dispose();
  });

  it("stops drawing and lets the document go when the reader closes", async () => {
    const { drawing, destroy, dispose } = await openAtFirstPage();
    dispose();
    await vi.waitFor(() => expect(destroy).toHaveBeenCalledOnce());
    expect(drawing(2).state).toBe("cancelled");
    expect(document.querySelector(".pdf-scroller")).toBeNull();
  });

  it("lets go of a document that finishes loading after the reader closed", async () => {
    const { doc, destroy } = fakeDocument();
    const late = deferred<PDFDocumentProxy>();
    const openDocument = vi.fn(() => late.promise);
    const { dispose } = openReader(openDocument);
    await vi.waitFor(() => expect(openDocument).toHaveBeenCalled());
    dispose();
    late.resolve(doc);
    await vi.waitFor(() => expect(destroy).toHaveBeenCalledOnce());
  });

  it("reports a book that cannot be opened", async () => {
    const { received, dispose } = openReader(() =>
      Promise.reject(new Error("Invalid PDF structure")),
    );
    await vi.waitFor(() =>
      expect(received).toMatchObject([
        { _tag: "PdfDocumentLoadFailed", message: "Invalid PDF structure" },
      ]),
    );
    dispose();
  });
});
