import { Effect, Queue, Schema, Stream } from "effect";
import { Mount } from "foldkit";
import { m } from "foldkit/message";
import type { TextLayerBuilder } from "pdfjs-dist/web/pdf_viewer.mjs";
import { hexToRgb } from "../../../shared/color.ts";
import { clamp } from "../../../shared/format.ts";
import {
  HighlightAnchor,
  QuoteSelector,
  pdfAnchor,
  type PdfRect,
} from "../../../shared/types/notes.ts";
import { SourceReadingPosition } from "../../../shared/types/readingPositions.ts";
import { PdfPageLayout, SmartArrows } from "../../../shared/types/userPrefs.ts";
import {
  expandToWordBoundaries,
  popupPoint,
  quoteForRange,
  scanText,
  type SearchMatch,
} from "../../logic/notes/highlights.ts";
import {
  loadPdf,
  loadTextLayerBuilderCtor,
  pageGeometry,
  preparePdfRuntime,
  type PageGeometry,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from "../../logic/sources/pdf.ts";
import {
  SPREAD_GUTTER_PX,
  cropBox,
  fitScale,
  spreadFits,
  spreadPages,
  spreadStart,
} from "../../logic/reader/pdfSpread.ts";
import {
  getCachedPdfDocument,
  hasCachedPdfDocument,
  makePdfRasterCache,
  putCachedPdfDocument,
} from "../../logic/reader/renderCache.ts";
import { putRenderSnapshot } from "../../logic/reader/renderSnapshot.ts";
import { makeLiveSlot, onForegroundResume } from "../../logic/mountSupport.ts";
import { makeLayoutQueue } from "../../logic/reader/layoutQueue.ts";

const MAX_RENDER_DPR = 2;
const MAX_RASTER_DIMENSION = 4096;
const SPREAD_CROP_PAD_PX = 16;
const PDF_RECT_Y_NUDGE_PX = 4;
const TEXT_TOP_MARGIN_PX = 24;
const SCROLL_EDGE_EPSILON_PX = 20;

const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number });

export const PdfDocumentReady = m("PdfDocumentReady", {
  sourceId: Schema.String,
  totalPages: Schema.Number,
  title: Schema.NullOr(Schema.String),
  zoom: Schema.Number,
});
export const PdfSpreadRendered = m("PdfSpreadRendered", {
  sourceId: Schema.String,
  pages: Schema.Array(Schema.Number),
  total: Schema.Number,
  atStart: Schema.Boolean,
  atEnd: Schema.Boolean,
  percentage: Schema.Number,
  zoom: Schema.Number,
});
export const PdfDocumentLoadFailed = m("PdfDocumentLoadFailed", {
  sourceId: Schema.String,
  message: Schema.String,
});
export const PdfSelectionChanged = m("PdfSelectionChanged", {
  sourceId: Schema.String,
  anchor: Schema.NullOr(HighlightAnchor),
  quote: Schema.NullOr(QuoteSelector),
  point: Schema.NullOr(Point),
});
export const PdfPositionChanged = m("PdfPositionChanged", {
  sourceId: Schema.String,
  position: SourceReadingPosition,
});

export const PdfMountMessage = Schema.Union([
  PdfDocumentReady,
  PdfSpreadRendered,
  PdfDocumentLoadFailed,
  PdfSelectionChanged,
  PdfPositionChanged,
]);
export type PdfMountMessage = typeof PdfMountMessage.Type;

/** A cancellable rasterization of one page. pdf.js render tasks must be
 *  cancelled rather than dropped: an abandoned task keeps rasterizing into a
 *  canvas the Mount has already released. */
export interface PdfRenderTask {
  readonly promise: Promise<void>;
  readonly cancel: () => void;
}

type PdfViewport = ReturnType<PDFPageProxy["getViewport"]>;

/** A PDF page is rasterized once into a canvas — there's no live stylesheet
 *  left to theme afterward, only pixels. `recolorPdfCanvas` is the closest a
 *  baked page gets to following the theme. */
export interface PdfColors {
  readonly background: string;
  readonly text: string;
}

export interface PdfRasterizeRequest {
  readonly page: PDFPageProxy;
  readonly canvas: HTMLCanvasElement;
  readonly viewport: PdfViewport;
  readonly dpr: number;
  readonly colors: PdfColors;
}

const DEFAULT_PDF_COLORS: PdfColors = { background: "#ffffff", text: "#000000" };

const isDefaultPdfColors = (colors: PdfColors): boolean =>
  colors.background.toLowerCase() === DEFAULT_PDF_COLORS.background &&
  colors.text.toLowerCase() === DEFAULT_PDF_COLORS.text;

const GRAYSCALE_SATURATION_THRESHOLD = 24;

/**
 * A PDF page is baked pixels, not a stylesheet, so theming it is a tradeoff:
 * this remaps only near-grayscale pixels (the ink and the paper) onto the
 * theme's text/background colors, by luminance, and leaves anything more
 * saturated alone — photos, colored diagrams, colored ink — the same
 * restraint a "smart" e-reader dark mode uses so illustrations don't get
 * inverted into unreadable negatives.
 */
function recolorPdfCanvas(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  colors: PdfColors,
): void {
  if (width <= 0 || height <= 0 || isDefaultPdfColors(colors)) return;
  const [bgR, bgG, bgB] = hexToRgb(colors.background);
  const [textR, textG, textB] = hexToRgb(colors.text);
  const imageData = context.getImageData(0, 0, width, height);
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    if (Math.max(r, g, b) - Math.min(r, g, b) > GRAYSCALE_SATURATION_THRESHOLD) continue;
    const lum = (r + g + b) / (3 * 255);
    data[i] = Math.round(textR + (bgR - textR) * lum);
    data[i + 1] = Math.round(textG + (bgG - textG) * lum);
    data[i + 2] = Math.round(textB + (bgB - textB) * lum);
  }
  context.putImageData(imageData, 0, 0);
}

/** The live seams the Mount needs from the outside world. Everything here is
 *  imperative and environment-bound, which is exactly what keeps the Model
 *  free of handles: the application supplies one environment at construction
 *  and the Mount owns whatever it produces for the element's lifetime. */
export interface PdfMountEnvironment {
  readonly loadSource: (sourceId: string, groupRef: string) => Promise<ArrayBuffer>;
  readonly prepareDocument: () => Promise<void>;
  readonly loadDocument: (bytes: ArrayBuffer) => Promise<PDFDocumentProxy>;
  readonly rasterize: (request: PdfRasterizeRequest) => PdfRenderTask;
  readonly loadTextLayerBuilder: (() => Promise<typeof TextLayerBuilder>) | null;
  readonly devicePixelRatio: () => number;
  /** Keeping a parsed document alive across mounts skips the reparse when a
   *  reader is reopened. The browser environment keeps it on; a host whose
   *  pdf.js worker can be reclaimed while backgrounded (the next RPC to it
   *  never settles) can turn it off. */
  readonly cacheDocumentsAcrossMounts: boolean;
  /** Snapshotting encodes the rendered page after each render to give the
   *  next open an instant placeholder. The browser environment keeps it on;
   *  hosts without a canvas backend turn it off. */
  readonly captureSnapshots: boolean;
  /** Browser readers warm adjacent spreads; deterministic/low-memory hosts can opt out. */
  readonly prefetchAdjacentPages: boolean;
}

const canvasRasterizer = ({
  page,
  canvas,
  viewport,
  dpr,
  colors,
}: PdfRasterizeRequest): PdfRenderTask => {
  const themed = !isDefaultPdfColors(colors);
  // The display size stays unrestricted; only the backing pixels are bounded
  // so large zooms do not exceed the browser's canvas allocation limits.
  const rasterScale = Math.min(
    1,
    MAX_RASTER_DIMENSION / (Math.max(viewport.width, viewport.height) * dpr),
  );
  const rasterViewport = page.getViewport({ scale: viewport.scale * rasterScale });
  canvas.width = Math.max(1, Math.floor(rasterViewport.width * dpr));
  canvas.height = Math.max(1, Math.floor(rasterViewport.height * dpr));
  canvas.style.cssText = `width:${viewport.width}px;height:${viewport.height}px;`;
  // PDF.js paints progressively in the document's original colors. Keep that
  // intermediate frame out of view until its pixels have been remapped, or a
  // dark reader flashes a white page on every turn.
  if (themed) canvas.style.visibility = "hidden";
  const context = canvas.getContext("2d");
  if (!context) return { promise: Promise.resolve(), cancel: () => {} };
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  const task = page.render({ canvas, canvasContext: context, viewport: rasterViewport });
  const promise = task.promise.then(() => {
    recolorPdfCanvas(context, canvas.width, canvas.height, colors);
  });
  return { promise, cancel: () => task.cancel() };
};

export const browserPdfMountEnvironment = (
  loadSource: (sourceId: string, groupRef: string) => Promise<ArrayBuffer>,
): PdfMountEnvironment => ({
  loadSource,
  prepareDocument: preparePdfRuntime,
  loadDocument: loadPdf,
  rasterize: canvasRasterizer,
  loadTextLayerBuilder: loadTextLayerBuilderCtor,
  devicePixelRatio: () => globalThis.devicePixelRatio || 1,
  cacheDocumentsAcrossMounts: true,
  captureSnapshots: true,
  prefetchAdjacentPages: true,
});

interface Pane {
  el: HTMLDivElement;
  inner: HTMLDivElement;
  canvas: HTMLCanvasElement;
  highlight: HTMLDivElement;
  underline: HTMLDivElement;
  selection: HTMLDivElement;
  builder: TextLayerBuilder | null;
  textLayer: HTMLDivElement | null;
  page: number | null;
  pageHeightPx: number;
  cropTopPx: number;
}

/** What the reader asked for when the document was mounted. */
interface SessionOpening {
  readonly sourceId: string;
  readonly groupRef: string;
  readonly layout: PdfPageLayout;
  readonly smartArrows: SmartArrows;
  zoom: number;
  colors: PdfColors;
}

interface Session extends SessionOpening {
  readonly environment: PdfMountEnvironment;
  zoomAnchor: { page: number; x: number; y: number } | null;
  readonly scroller: HTMLDivElement;
  readonly wrap: HTMLDivElement;
  readonly panes: Pane[];
  readonly geometry: Map<number, PageGeometry>;
  /** The highlights the reader wants painted, by id. A spread change or a page
   *  turn rebuilds the panes, so the session repaints from this rather than
   *  from what the previous panes held. */
  readonly highlights: Map<string, HighlightAnchor>;
  /** The render drawing into the visible panes, with the moment it lets go of
   *  their canvas. pdf.js refuses a second render on a canvas still in use. */
  visibleRender: { readonly task: PdfRenderTask; readonly settled: Promise<void> } | null;
  readonly rasterCache: ReturnType<typeof makePdfRasterCache>;
  /** In-flight speculative rasterizations, by raster key. */
  readonly prefetches: Map<string, { task: PdfRenderTask; completed: Promise<void> }>;
  readonly teardown: (() => void)[];
  readonly emit: (message: PdfMountMessage) => void;
  document: PDFDocumentProxy | null;
  renderSeq: number;
  fitSeq: number;
  page: number;
  /** The pages on screen, left first; empty while a render replaces them. */
  drawn: readonly number[];
  spread: boolean;
  searchMatch: SearchMatch | null;
  fitToPage: boolean;
  released: boolean;
  snapshotTimer: number | null;
}

function createPane(): Pane {
  const el = document.createElement("div");
  el.className = "pdf-pane";
  const inner = document.createElement("div");
  inner.className = "pdf-pane-inner";
  inner.style.position = "absolute";
  el.appendChild(inner);
  const canvas = document.createElement("canvas");
  const layer = (className: string) => {
    const node = document.createElement("div");
    node.className = className;
    node.style.cssText = "position:absolute;inset:0;pointer-events:none;";
    return node;
  };
  const highlight = layer("pdf-highlights");
  const underline = layer("pdf-underlines");
  const selection = layer("pdf-selection");
  for (const child of [canvas, highlight, underline, selection]) inner.appendChild(child);
  return {
    el,
    inner,
    canvas,
    highlight,
    underline,
    selection,
    builder: null,
    textLayer: null,
    page: null,
    pageHeightPx: 0,
    cropTopPx: 0,
  };
}

interface Bounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

function boundsOf(rects: readonly PdfRect[]): Bounds | null {
  if (rects.length === 0) return null;
  return {
    minX: Math.min(...rects.map((rect) => rect.x)),
    maxX: Math.max(...rects.map((rect) => rect.x + rect.width)),
    minY: Math.min(...rects.map((rect) => rect.y)),
    maxY: Math.max(...rects.map((rect) => rect.y + rect.height)),
  };
}

const textBounds = (geometry: PageGeometry | null | undefined): Bounds | null =>
  boundsOf(geometry?.runs ?? []);

/** The vertical extent a spread's pages share, so cropping keeps them aligned. */
function sharedExtent(pages: readonly (Bounds | null)[]): Pick<Bounds, "minY" | "maxY"> | null {
  const measured = pages.filter((bounds) => bounds !== null);
  if (measured.length === 0) return null;
  return {
    minY: Math.min(...measured.map(({ minY }) => minY)),
    maxY: Math.max(...measured.map(({ maxY }) => maxY)),
  };
}

const clientRectOf = ({ minX, maxX, minY, maxY }: Bounds, page: DOMRect): DOMRect =>
  new DOMRect(
    page.left + minX * page.width,
    page.top + minY * page.height,
    (maxX - minX) * page.width,
    (maxY - minY) * page.height,
  );

/** How far to scroll one axis so a target is in view, and no further: nothing
 *  when it already fits inside the view or covers it. */
function scrollShift(start: number, end: number, viewStart: number, viewEnd: number): number {
  const before = start - viewStart;
  const after = end - viewEnd;
  if (Math.sign(before) !== Math.sign(after)) return 0;
  return Math.abs(before) < Math.abs(after) ? before : after;
}

const maxScrollOf = (scroller: HTMLElement): number =>
  Math.max(0, scroller.scrollHeight - scroller.clientHeight);

/** Client rects of the selected *text* only, mapped into fractions of the
 *  full-page box. Walking text nodes ignores pdf.js's stretched
 *  `.endOfContent` selection sink, which would otherwise inflate the anchor
 *  to the whole page. */
export function pdfSelectionRects(range: Range, textLayer: Node, box: DOMRect): PdfRect[] {
  const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT);
  const rects: DOMRect[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    const sub = document.createRange();
    sub.selectNodeContents(node);
    if (node === range.startContainer) sub.setStart(node, range.startOffset);
    if (node === range.endContainer) sub.setEnd(node, range.endOffset);
    rects.push(...sub.getClientRects());
  }
  if (box.width <= 0 || box.height <= 0) return [];
  return rects.map((rect) => ({
    x: (rect.left - box.left) / box.width,
    y: (rect.top - box.top) / box.height,
    width: rect.width / box.width,
    height: rect.height / box.height,
  }));
}

/** Renderer-independent in-page search: the shared text scan, resolved against
 *  captured page geometry into page anchors. Commands call this with the
 *  geometry the Mount has published; it touches no DOM. */
export function pdfSearchMatches(
  geometry: ReadonlyMap<number, PageGeometry>,
  query: string,
): SearchMatch[] {
  return [...geometry.entries()]
    .toSorted(([a], [b]) => a - b)
    .flatMap(([page, pageGeom]) =>
      scanText(pageGeom.text, query).flatMap((match) => {
        const end = match.start + query.length;
        const runs = pageGeom.runs.filter(
          (run) =>
            run.textLayerIndex !== null &&
            run.start + run.str.length > match.start &&
            run.start < end,
        );
        const first = runs[0];
        const last = runs.at(-1);
        if (!first || !last || first.textLayerIndex === null || last.textLayerIndex === null) {
          return [];
        }
        return {
          anchor: pdfAnchor(page, []),
          pdfRange: {
            page,
            startNode: first.textLayerIndex,
            startOffset: Math.max(0, match.start - first.start),
            endNode: last.textLayerIndex,
            endOffset: Math.min(last.str.length, end - last.start),
          },
          excerpt: match.excerpt,
        };
      }),
    );
}

/** Resolve extracted PDF offsets back into the rendered text layer. Search and
 * user selections then share the browser's Range geometry instead of keeping
 * a second approximation of PDF font placement. */
export function pdfTextRange(
  textLayer: Node,
  locator: NonNullable<SearchMatch["pdfRange"]>,
): Range | null {
  const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT);
  const nodes: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest(".endOfContent")) continue;
    if ((node.textContent?.length ?? 0) > 0) nodes.push(node);
  }
  const first = nodes[locator.startNode];
  const last = nodes[locator.endNode];
  const firstLength = first?.textContent?.length ?? 0;
  const lastLength = last?.textContent?.length ?? 0;
  if (!first || !last || locator.startOffset > firstLength || locator.endOffset > lastLength) {
    return null;
  }
  const range = document.createRange();
  range.setStart(first, locator.startOffset);
  range.setEnd(last, locator.endOffset);
  return range;
}

function paintRects(layer: HTMLDivElement, rects: readonly PdfRect[], className: string): void {
  const width = layer.clientWidth;
  const height = layer.clientHeight;
  for (const rect of rects) {
    const node = document.createElement("div");
    node.className = className;
    node.style.cssText = `position:absolute;left:${rect.x * width}px;top:${
      rect.y * height + PDF_RECT_Y_NUDGE_PX
    }px;width:${rect.width * width}px;height:${rect.height * height}px;`;
    layer.appendChild(node);
  }
}

/** Paint every wanted annotation into the pane showing its page. Panes are
 *  rebuilt on each render, so this is the only way annotations survive a page
 *  turn or a spread change. */
function paintAnnotations(session: Session): void {
  for (const pane of session.panes) {
    pane.highlight.replaceChildren();
    pane.underline.replaceChildren();
  }
  for (const anchor of session.highlights.values()) {
    if (anchor.kind !== "pdf-text") continue;
    const pane = session.panes.find((candidate) => candidate.page === anchor.page);
    if (pane) paintRects(pane.highlight, anchor.rects, "bc-highlight");
  }
  const match = session.searchMatch;
  if (!match) return;
  const { anchor } = match;
  if (anchor.kind !== "pdf-text") return;
  const pane = session.panes.find((candidate) => candidate.page === anchor.page);
  if (!pane) return;
  const { textLayer } = pane;
  const range = match.pdfRange && textLayer ? pdfTextRange(textLayer, match.pdfRange) : null;
  const rects =
    range && textLayer
      ? pdfSelectionRects(range, textLayer, pane.inner.getBoundingClientRect())
      : anchor.rects;
  paintRects(pane.underline, rects, "bc-search");
}

/** The zoom at which the current spread's *text* fills the viewport. Returns
 *  null when nothing is open or the pages carry no text geometry to fit to (a
 *  scan), in which case the reader leaves the zoom alone. */
async function computeFitZoomAt(
  session: Session,
  left: number,
  spread: boolean,
): Promise<number | null> {
  const doc = session.document;
  if (!doc || session.released) return null;
  const pages = spreadPages(left, spread, doc.numPages);
  const measured = await Promise.all(
    pages.map(async (pageNum) => {
      const page = await doc.getPage(pageNum);
      return {
        base: page.getViewport({ scale: 1 }),
        bounds: textBounds(await geometryFor(session, pageNum)),
      };
    }),
  );
  const first = measured[0];
  if (!first || session.released) return null;

  // With a spread each page is cropped to its own text, so the fit is against
  // the combined text width; a single page is uncropped, so it fits its full
  // width. Height fits the union of both pages' vertical extents, which is what
  // the render actually crops to.
  let combinedWidth = 0;
  let maxBaseHeight = 0;
  for (const { base, bounds } of measured) {
    maxBaseHeight = Math.max(maxBaseHeight, base.height);
    const cropped = spread && bounds !== null ? bounds.maxX - bounds.minX : 1;
    combinedWidth += cropped * base.width;
  }
  const vertical = sharedExtent(measured.map(({ bounds }) => bounds));
  if (vertical === null) return null;

  const gutter = pages.length > 1 ? SPREAD_GUTTER_PX : 0;
  const pad = spread ? SPREAD_CROP_PAD_PX : 0;
  const fit = fitScale(session.scroller.clientWidth, first.base.width, pages.length);
  // A hidden pane has no width to fit, and showing it again measures afresh.
  if (fit <= 0) return null;
  const widthBudget =
    session.scroller.clientWidth - gutter - 2 * TEXT_TOP_MARGIN_PX - pages.length * 2 * pad;
  const widthScale = Math.max(1, widthBudget) / combinedWidth;
  const heightScale =
    Math.max(1, session.scroller.clientHeight - 2 * TEXT_TOP_MARGIN_PX - 2 * pad) /
    ((vertical.maxY - vertical.minY) * maxBaseHeight);
  // Floor rather than round: a zoom above the computed scale leaves a sliver of
  // scroll range, so a fit would immediately be followed by a scroll.
  const zoom = (Math.min(widthScale, heightScale) / fit) * 100;
  return zoom >= 1 ? Math.floor(zoom) : zoom;
}

/** Zooms the session to fit the pages it is about to show. Resolves false when
 *  a newer fit or a manual zoom took over while this one was measuring. */
async function adoptFitZoom(session: Session, doc: PDFDocumentProxy): Promise<boolean> {
  const seq = ++session.fitSeq;
  session.spread = spreadFits(session.layout, doc.numPages, session.scroller.clientWidth);
  session.page = spreadStart(session.page, session.spread);
  const zoom = await computeFitZoomAt(session, session.page, session.spread);
  if (seq !== session.fitSeq || !session.fitToPage) return false;
  if (zoom !== null) session.zoom = zoom;
  return true;
}

function openSession(
  element: Element,
  environment: PdfMountEnvironment,
  { initialPage, ...opening }: SessionOpening & { readonly initialPage: number },
  emit: (message: PdfMountMessage) => void,
): Session {
  const scroller = document.createElement("div");
  scroller.className = "pdf-scroller";
  const wrap = document.createElement("div");
  wrap.className = "pdf-page";
  wrap.style.position = "relative";
  wrap.style.margin = "0 auto";
  scroller.appendChild(wrap);
  element.appendChild(scroller);

  const session: Session = {
    ...opening,
    environment,
    zoomAnchor: null,
    scroller,
    wrap,
    panes: [],
    geometry: new Map(),
    highlights: new Map(),
    visibleRender: null,
    rasterCache: makePdfRasterCache(),
    prefetches: new Map(),
    teardown: [],
    emit,
    document: null,
    renderSeq: 0,
    fitSeq: 0,
    page: Math.max(1, Math.round(initialPage)),
    drawn: [],
    spread: false,
    searchMatch: null,
    fitToPage: true,
    released: false,
    snapshotTimer: null,
  };

  const onScroll = () => publishPosition(session);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  session.teardown.push(() => scroller.removeEventListener("scroll", onScroll));

  const onSelectionChange = () => publishSelection(session);
  document.addEventListener("selectionchange", onSelectionChange);
  session.teardown.push(() => document.removeEventListener("selectionchange", onSelectionChange));

  // ResizeObserver is absent outside browsers (jsdom, workerd); a Mount that
  // simply never re-fits is preferable to one that cannot acquire at all.
  if (typeof ResizeObserver === "function") {
    let lastWidth = scroller.clientWidth;
    const observer = new ResizeObserver(() => {
      if (scroller.clientWidth === lastWidth) return;
      lastWidth = scroller.clientWidth;
      discardRasters(session);
      const oldMax = maxScrollOf(scroller);
      const ratio = oldMax > 0 ? scroller.scrollTop / oldMax : 0;
      const spreadFlipped =
        spreadFits(session.layout, session.document?.numPages ?? 1, scroller.clientWidth) !==
        session.spread;
      void (
        session.fitToPage || spreadFlipped
          ? fitSession(session)
          : renderSpread(session).then(() => {
              const newMax = maxScrollOf(scroller);
              scroller.scrollTop = ratio * newMax;
            })
      ).catch((error: unknown) => console.error("PDF resize render failed", error));
    });
    observer.observe(scroller);
    session.teardown.push(() => observer.disconnect());
  }

  session.teardown.push(
    onForegroundResume(() => {
      if (session.released || session.document === null) return;
      discardRasters(session);
      void redraw(session).catch((error: unknown) =>
        console.error("PDF resume render failed", error),
      );
    }),
  );

  return session;
}

function closeSession(session: Session): void {
  session.released = true;
  session.renderSeq += 1;
  discardRasters(session);
  session.visibleRender?.task.cancel();
  if (session.snapshotTimer !== null) clearTimeout(session.snapshotTimer);
  for (const off of session.teardown) off();
  session.teardown.length = 0;
  for (const pane of session.panes) releaseTextLayer(pane);
  session.panes.length = 0;
  const doc = session.document;
  session.document = null;
  if (doc && !hasCachedPdfDocument(session.sourceId, doc)) void doc.loadingTask.destroy();
  session.scroller.remove();
}

function releaseTextLayer(pane: Pane): void {
  pane.builder?.cancel();
  pane.builder?.div.remove();
  pane.builder = null;
  pane.textLayer = null;
}

function cancelPrefetch(session: Session, retainedKey?: string): void {
  for (const [key, { task }] of session.prefetches) {
    if (key === retainedKey) continue;
    task.cancel();
    session.prefetches.delete(key);
  }
}

/** Every cached or speculative raster was drawn for the old size, zoom, or
 *  colors, so none of it may be shown again. */
function discardRasters(session: Session): void {
  cancelPrefetch(session);
  session.rasterCache.clear();
}

function ensurePanes(session: Session, count: number): Pane[] {
  const { panes, wrap } = session;
  while (panes.length < count) {
    const pane = createPane();
    panes.push(pane);
    wrap.appendChild(pane.el);
  }
  while (panes.length > count) {
    const pane = panes.pop();
    pane?.builder?.cancel();
    pane?.el.remove();
  }
  return panes;
}

async function geometryFor(session: Session, page: number): Promise<PageGeometry | null> {
  const doc = session.document;
  if (!doc || page < 1 || page > doc.numPages) return null;
  const cached = session.geometry.get(page);
  if (cached) return cached;
  const geometry = await pageGeometry(await doc.getPage(page));
  session.geometry.set(page, geometry);
  return geometry;
}

function publishPosition(session: Session): void {
  const doc = session.document;
  if (!doc || session.released) return;
  const { scroller } = session;
  const maxScroll = maxScrollOf(scroller);
  const scrollRatio = maxScroll > 0 ? clamp(scroller.scrollTop / maxScroll, 0, 1) : 0;
  session.emit(
    PdfPositionChanged({
      sourceId: session.sourceId,
      position: {
        kind: "pdf",
        page: session.page,
        scrollRatio,
        zoom: session.zoom,
        percentage: doc.numPages > 0 ? (session.page - 1 + scrollRatio) / doc.numPages : 0,
      },
    }),
  );
}

function scrollBounds(session: Session) {
  const { scroller } = session;
  const maxScroll = maxScrollOf(scroller);
  let minTop = Infinity;
  let maxBottom = -Infinity;
  for (const pane of session.panes) {
    const bounds = pane.page === null ? null : textBounds(session.geometry.get(pane.page));
    if (!bounds) continue;
    const offset = pane.el.offsetTop - pane.cropTopPx;
    minTop = Math.min(minTop, offset + bounds.minY * pane.pageHeightPx);
    maxBottom = Math.max(maxBottom, offset + bounds.maxY * pane.pageHeightPx);
  }
  if (minTop === Infinity) return { floor: 0, ceil: maxScroll };
  const floor = Math.min(maxScroll, Math.max(0, minTop - TEXT_TOP_MARGIN_PX));
  const ceil = Math.max(
    floor,
    Math.min(maxScroll, maxBottom + TEXT_TOP_MARGIN_PX - scroller.clientHeight),
  );
  return { floor, ceil };
}

function scrollWithinPage(session: Session, direction: "next" | "previous"): boolean {
  if (session.smartArrows === "off") return false;
  const { floor, ceil } = scrollBounds(session);
  if (ceil - floor <= SCROLL_EDGE_EPSILON_PX) return false;
  const down = direction === "next";
  const atEdge = down
    ? session.scroller.scrollTop >= ceil - SCROLL_EDGE_EPSILON_PX
    : session.scroller.scrollTop <= floor + SCROLL_EDGE_EPSILON_PX;
  if (atEdge) return false;
  const target = down
    ? Math.min(ceil, session.scroller.scrollTop + session.scroller.clientHeight)
    : Math.max(floor, session.scroller.scrollTop - session.scroller.clientHeight);
  session.scroller.scrollTo({
    top: target,
    behavior: session.smartArrows === "smooth" ? "smooth" : "auto",
  });
  return true;
}

function publishSelection(session: Session): void {
  if (session.released) return;
  const selection = globalThis.getSelection?.();
  const clear = () => {
    for (const pane of session.panes) pane.selection.replaceChildren();
    session.emit(
      PdfSelectionChanged({ sourceId: session.sourceId, anchor: null, quote: null, point: null }),
    );
  };
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return clear();
  const raw = selection.getRangeAt(0);
  const pane = session.panes.find((p) => p.textLayer !== null && raw.intersectsNode(p.textLayer));
  if (!pane?.textLayer || pane.page === null) return;

  const range = expandToWordBoundaries(raw);
  if (range.toString().trim() === "") return clear();
  const inner = pane.inner.getBoundingClientRect();
  const rects = pdfSelectionRects(range, pane.textLayer, inner);
  const bounds = boundsOf(rects);
  if (bounds === null) return;
  pane.selection.replaceChildren();
  paintRects(pane.selection, rects, "bc-selection");
  session.emit(
    PdfSelectionChanged({
      sourceId: session.sourceId,
      anchor: pdfAnchor(pane.page, rects),
      quote: quoteForRange(range, "pdf-text"),
      point: popupPoint(clientRectOf(bounds, inner)),
    }),
  );
}

function captureSnapshot(session: Session, total: number): void {
  const pane = session.panes[0];
  // A zero-sized backing store means nothing was rasterized (no canvas backend).
  if (!pane || pane.page === null || pane.canvas.width === 0 || pane.canvas.height === 0) return;
  try {
    const dataUrl = pane.canvas.toDataURL("image/webp", 0.82);
    if (!dataUrl.startsWith("data:image/")) return;
    void putRenderSnapshot({
      sourceId: session.sourceId,
      kind: "pdf",
      locationKey: `pdf:${session.page}:${total}:${pane.canvas.width}x${pane.canvas.height}`,
      width: pane.canvas.width,
      height: pane.canvas.height,
      dataUrl,
      capturedAt: Date.now(),
    }).then(() => {
      if (!session.released) session.scroller.dataset.snapshotStatus = "persisted";
    });
  } catch {
    // A snapshot is an opening-placeholder optimization; never fail a render for it.
  }
}

function scheduleSnapshot(session: Session, total: number): void {
  if (!session.environment.captureSnapshots) return;
  if (session.snapshotTimer !== null) clearTimeout(session.snapshotTimer);
  const page = session.page;
  session.snapshotTimer = window.setTimeout(() => {
    session.snapshotTimer = null;
    if (!session.released && session.page === page) captureSnapshot(session, total);
  }, 250);
}

function rasterKey(page: number, viewport: PdfViewport, dpr: number, colors: PdfColors): string {
  return [
    page,
    Math.floor(viewport.width * dpr),
    Math.floor(viewport.height * dpr),
    dpr,
    colors.background.toLowerCase(),
    colors.text.toLowerCase(),
  ].join(":");
}

function copyRaster(
  source: HTMLCanvasElement,
  destination: HTMLCanvasElement,
  viewport: Pick<PdfViewport, "width" | "height">,
): boolean {
  const visibility = destination.style.visibility;
  destination.width = source.width;
  destination.height = source.height;
  destination.style.cssText = `width:${viewport.width}px;height:${viewport.height}px;`;
  destination.style.visibility = visibility;
  const context = destination.getContext("2d");
  if (!context) return false;
  context.drawImage(source, 0, 0);
  return true;
}

function cacheRaster(session: Session, key: string, source: HTMLCanvasElement): void {
  const cached = document.createElement("canvas");
  if (copyRaster(source, cached, { width: source.width, height: source.height })) {
    session.rasterCache.put(key, cached);
  }
}

async function rasterizeVisiblePage(
  session: Session,
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  viewport: PdfViewport,
  dpr: number,
  stale: () => boolean,
): Promise<void> {
  const key = rasterKey(page.pageNumber, viewport, dpr, session.colors);
  cancelPrefetch(session, key);
  // A failed prefetch only means there is nothing cached; render it here.
  await session.prefetches.get(key)?.completed.catch(() => {});
  if (stale()) return;
  const cached = session.rasterCache.get(key);
  if (cached && copyRaster(cached, canvas, viewport)) {
    return;
  }

  const { environment, colors } = session;
  const task = environment.rasterize({ page, canvas, viewport, dpr, colors });
  const render = {
    task,
    settled: task.promise.then(
      () => {},
      () => {},
    ),
  };
  session.visibleRender = render;
  try {
    await task.promise;
    if (environment.prefetchAdjacentPages) cacheRaster(session, key, canvas);
  } finally {
    if (session.visibleRender === render) session.visibleRender = null;
  }
}

async function prefetchPage(
  session: Session,
  pageNumber: number,
  scale: number,
  dpr: number,
): Promise<void> {
  const doc = session.document;
  if (!doc || session.released) return;
  const page = await doc.getPage(pageNumber);
  if (session.released) return;
  const viewport = page.getViewport({ scale });
  const key = rasterKey(pageNumber, viewport, dpr, session.colors);
  if (session.rasterCache.get(key) || session.prefetches.has(key)) return;
  const canvas = document.createElement("canvas");
  const { environment, colors } = session;
  const task = environment.rasterize({ page, canvas, viewport, dpr, colors });
  const completed = task.promise.then(() => {
    if (session.released) return;
    session.rasterCache.put(key, canvas);
  });
  session.prefetches.set(key, { task, completed });
  try {
    await completed;
  } catch {
    // Prefetch is speculative; the foreground render remains the recovery path.
  } finally {
    if (session.prefetches.get(key)?.task === task) session.prefetches.delete(key);
  }
}

async function prefetchNeighbors(session: Session, renderedPage: number): Promise<void> {
  const doc = session.document;
  if (!doc || session.released || !session.environment.prefetchAdjacentPages) return;
  const step = session.spread ? 2 : 1;
  for (const candidate of [renderedPage + step, renderedPage - step]) {
    if (session.page !== renderedPage) return;
    if (candidate < 1 || candidate > doc.numPages) continue;
    const left = spreadStart(candidate, session.spread);
    const pages = spreadPages(left, session.spread, doc.numPages);
    const first = await doc.getPage(pages[0]!);
    if (session.released || session.page !== renderedPage) return;
    const base = first.getViewport({ scale: 1 });
    const fit = fitScale(session.scroller.clientWidth || base.width, base.width, pages.length);
    const targetZoom = session.fitToPage
      ? await computeFitZoomAt(session, left, session.spread)
      : session.zoom;
    if (targetZoom === null || session.page !== renderedPage) return;
    const scale = fit * (targetZoom / 100);
    const dpr = Math.min(session.environment.devicePixelRatio(), MAX_RENDER_DPR);
    for (const pageNumber of pages) {
      if (session.page !== renderedPage) return;
      await prefetchPage(session, pageNumber, scale, dpr);
    }
  }
}

function renderTextLayer(
  session: Session,
  pane: Pane,
  page: PDFPageProxy,
  viewport: PdfViewport,
  seq: number,
): void {
  const load = session.environment.loadTextLayerBuilder;
  if (!load) return;
  // The text layer ships in a separately imported chunk; when it is unavailable
  // the page must stay readable, so only selection and search are lost.
  void (async () => {
    try {
      const TextLayerBuilderCtor = await load();
      if (seq !== session.renderSeq) return;
      const builder = new TextLayerBuilderCtor({ pdfPage: page });
      // SAFETY: the builder only consumes the viewport member supplied by pdf.js here.
      await builder.render({ viewport } as Parameters<typeof builder.render>[0]);
      if (seq !== session.renderSeq || !session.panes.includes(pane)) {
        builder.cancel();
        builder.div.remove();
        return;
      }
      releaseTextLayer(pane);
      pane.builder = builder;
      pane.textLayer = builder.div;
      pane.inner.appendChild(builder.div);
      paintAnnotations(session);
    } catch {
      // Only the render that owns the pane may clear it; a stale failure
      // would otherwise wipe the newer render's text layer.
      if (seq === session.renderSeq) pane.textLayer = null;
    }
  })();
}

async function renderSpread(session: Session): Promise<void> {
  const doc = session.document;
  if (!doc || session.released) return;
  const seq = ++session.renderSeq;
  const zoom = session.zoom;
  const stale = () => seq !== session.renderSeq || session.released || zoom !== session.zoom;
  session.drawn = [];

  const spread = spreadFits(session.layout, doc.numPages, session.scroller.clientWidth);
  session.spread = spread;
  const left = spreadStart(session.page, spread);
  session.page = left;
  const pages = spreadPages(left, spread, doc.numPages);
  const panes = ensurePanes(session, pages.length);
  const gutter = pages.length > 1 ? SPREAD_GUTTER_PX : 0;
  const dpr = Math.min(session.environment.devicePixelRatio(), MAX_RENDER_DPR);
  const themed = !isDefaultPdfColors(session.colors);
  if (themed) {
    // A reused right pane still contains the previous spread while the left
    // page renders. Hide the whole spread up front and reveal it atomically.
    for (const pane of panes) pane.canvas.style.visibility = "hidden";
  }

  session.visibleRender?.task.cancel();
  const [firstPage] = await Promise.all([doc.getPage(pages[0]!), session.visibleRender?.settled]);
  if (stale()) return;
  const base = firstPage.getViewport({ scale: 1 });
  const available = session.wrap.parentElement?.clientWidth || base.width;
  const scale = fitScale(available, base.width, pages.length) * (zoom / 100);
  session.wrap.style.setProperty("--pdf-spread-gutter", `${gutter}px`);
  session.wrap.style.setProperty("--total-scale-factor", String(scale));
  session.wrap.style.setProperty("--scale-factor", String(scale));

  // In a spread each page is cropped to its text: horizontally to its own
  // bounds, vertically to the union so the two pages stay aligned.
  const bounds = new Map<number, Bounds | null>();
  if (spread) {
    for (const pageNum of pages) {
      bounds.set(pageNum, textBounds(await geometryFor(session, pageNum)));
      if (stale()) return;
    }
  }
  const vertical = sharedExtent([...bounds.values()]);

  let totalWidth = 0;
  let maxHeight = 0;
  for (const [index, pageNum] of pages.entries()) {
    const pane = panes[index]!;
    const page = index === 0 ? firstPage : await doc.getPage(pageNum);
    if (stale()) return;
    const viewport = page.getViewport({ scale });
    // Cached pixels can replace a page synchronously; its old transparent text
    // layer must not remain selectable while the matching layer catches up.
    releaseTextLayer(pane);
    pane.page = pageNum;

    try {
      await rasterizeVisiblePage(session, page, pane.canvas, viewport, dpr, stale);
    } catch (error) {
      // Only a newer render or a release cancels this one, so while it is still
      // the current render the rejection is a real failure.
      if (stale()) return;
      throw error;
    }
    if (stale()) return;

    const crop = cropBox(
      spread ? (bounds.get(pageNum) ?? null) : null,
      vertical,
      viewport.width,
      viewport.height,
      SPREAD_CROP_PAD_PX,
    );
    pane.inner.style.width = `${viewport.width}px`;
    pane.inner.style.height = `${viewport.height}px`;
    pane.inner.style.left = `${-crop.left}px`;
    pane.inner.style.top = `${-crop.top}px`;
    pane.el.style.width = `${crop.width}px`;
    pane.el.style.height = `${crop.height}px`;
    pane.pageHeightPx = viewport.height;
    pane.cropTopPx = crop.top;
    totalWidth += crop.width;
    maxHeight = Math.max(maxHeight, crop.height);

    renderTextLayer(session, pane, page, viewport, seq);
  }

  session.wrap.style.width = `${totalWidth + gutter}px`;
  session.wrap.style.height = `${maxHeight}px`;
  const anchor = session.zoomAnchor;
  if (anchor?.page === session.page) {
    session.scroller.scrollLeft = anchor.x * (totalWidth + gutter);
    session.scroller.scrollTop = anchor.y * maxHeight;
  }
  session.zoomAnchor = null;
  if (themed) {
    for (const pane of panes) pane.canvas.style.visibility = "visible";
  }

  const lastPage = pages.at(-1) ?? left;
  session.drawn = pages;
  session.scroller.dataset.renderedZoom = String(zoom);
  session.emit(
    PdfSpreadRendered({
      sourceId: session.sourceId,
      pages,
      total: doc.numPages,
      atStart: left <= 1,
      atEnd: lastPage >= doc.numPages,
      percentage: doc.numPages > 0 ? left / doc.numPages : 0,
      zoom,
    }),
  );
  paintAnnotations(session);
  scheduleSnapshot(session, doc.numPages);
  publishPosition(session);
  // The document can be released while speculative page/geometry requests are
  // in flight; foreground navigation remains the recovery path.
  void prefetchNeighbors(session, left).catch(() => {});
}

async function startSession(session: Session): Promise<void> {
  const { environment } = session;
  try {
    // Source ids are SHA-256 content hashes, so the id itself fully identifies
    // the parsed document and can be checked before its bytes are read again.
    const cached = environment.cacheDocumentsAcrossMounts
      ? getCachedPdfDocument(session.sourceId)
      : null;
    let bytesLength = 0;
    let doc: PDFDocumentProxy;
    if (cached === null) {
      const [bytes] = await Promise.all([
        environment.loadSource(session.sourceId, session.groupRef),
        environment.prepareDocument(),
      ]);
      bytesLength = bytes.byteLength;
      doc = await environment.loadDocument(bytes);
    } else {
      doc = cached;
    }
    // The release may have run while the document was still parsing: an Effect
    // interruption does not cancel the underlying promise, so the handle only
    // becomes reachable here and must be disposed of on the spot.
    if (session.released) {
      if (!cached) void doc.loadingTask.destroy();
      return;
    }
    if (environment.cacheDocumentsAcrossMounts && cached === null) {
      putCachedPdfDocument(session.sourceId, doc, bytesLength);
    }
    session.document = doc;
    session.page = clamp(session.page, 1, Math.max(1, doc.numPages));

    const [metadata] = await Promise.all([
      doc.getMetadata().catch(() => null),
      adoptFitZoom(session, doc),
    ]);
    // SAFETY: pdf.js metadata info is an optional string-keyed dictionary.
    const info = metadata?.info as { Title?: string } | undefined;
    if (session.released) return;
    session.emit(
      PdfDocumentReady({
        sourceId: session.sourceId,
        totalPages: doc.numPages,
        title: info?.Title?.trim() || null,
        zoom: session.zoom,
      }),
    );
    await renderSpread(session);
    session.scroller.scrollTop = scrollBounds(session).floor;
  } catch (error) {
    if (session.released) return;
    session.emit(
      PdfDocumentLoadFailed({
        sourceId: session.sourceId,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

async function fitSession(session: Session): Promise<void> {
  const doc = session.document;
  if (!doc || session.released) return;
  session.fitToPage = true;
  if (!(await adoptFitZoom(session, doc))) return;
  await renderSpread(session);
  session.scroller.scrollTop = scrollBounds(session).floor;
  publishPosition(session);
}

/** Whether a page is on screen now, with no page turn or zoom about to move it. */
const isShown = (session: Session, page: number): boolean =>
  session.drawn[0] === session.page && session.drawn.includes(page) && session.zoomAnchor === null;

/** Scrolls an anchor on the shown spread into view. A page without rects shares
 *  its row with its neighbour, so only sideways scrolling can hide it. */
function revealAnchor(session: Session, page: number, rects: readonly PdfRect[]): void {
  const pane = session.panes.find((candidate) => candidate.page === page);
  if (!pane || !isShown(session, page)) return;
  const { scroller } = session;
  const view = scroller.getBoundingClientRect();
  const bounds = boundsOf(rects);
  const target =
    bounds === null
      ? pane.el.getBoundingClientRect()
      : clientRectOf(bounds, pane.inner.getBoundingClientRect());
  scroller.scrollLeft += scrollShift(target.left, target.right, view.left, view.right);
  if (bounds !== null)
    scroller.scrollTop += scrollShift(
      target.top + PDF_RECT_Y_NUDGE_PX,
      target.bottom + PDF_RECT_Y_NUDGE_PX,
      view.top,
      view.bottom,
    );
}

const redraw = (session: Session): Promise<void> =>
  session.fitToPage ? fitSession(session) : renderSpread(session);

/**
 * The PDF.js adapter: the Mount plus the imperative operations the reader's
 * Commands need against whichever document is currently displayed. The Mount
 * owns the document handle, page render tasks, canvases, text-layer builders,
 * the resize observer, and the selection listener, and publishes only domain
 * events back into the Message loop.
 *
 * Args are captured at mount, so a source or layout change is expressed as a
 * new element key in the view. That destroys this element — cancelling
 * in-flight render tasks and destroying the document — before the replacement
 * acquires, which is what makes source switching deterministic. Everything the
 * reader changes *without* rebuilding the document (page, highlights, search
 * match) goes through the operations below instead.
 */
export const makePdfMount = (environment: PdfMountEnvironment) => {
  const live = makeLiveSlot<Session>();
  const renderZoom = makeLayoutQueue(async () => {
    const session = live.get();
    if (session !== null && !session.released) await renderSpread(session);
  });

  // The reader's Commands have no failure to report: a render that fails is
  // logged, and the next page turn or resize renders again.
  const onLiveSession = (use: (session: Session) => Promise<void> | void) =>
    Effect.suspend(() => {
      const session = live.get();
      if (session === null || session.released) return Effect.void;
      return Effect.tryPromise({
        try: async () => {
          await use(session);
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => console.error("PDF reader command failed", error)),
        ),
      );
    });

  const PdfDocument = Mount.defineStream(
    "PdfDocument",
    {
      sourceId: Schema.String,
      groupRef: Schema.String,
      initialPage: Schema.Number,
      zoom: Schema.Number,
      layout: PdfPageLayout,
      colors: Schema.Struct({ background: Schema.String, text: Schema.String }),
      smartArrows: SmartArrows,
    },
    ...PdfMountMessage.members,
  )(
    (args) => (element) =>
      Stream.callback<PdfMountMessage>((queue) =>
        Effect.gen(function* () {
          const session = yield* live.acquire(
            Effect.sync(() =>
              openSession(element, environment, args, (message) => {
                Queue.offerUnsafe(queue, message);
              }),
            ),
            closeSession,
          );
          yield* Effect.promise(() => startSession(session));
          return yield* Effect.never;
        }),
      ),
  );

  const showPage = (session: Session, page: number) => {
    const total = session.document?.numPages ?? 1;
    const next = clamp(Math.round(page), 1, Math.max(1, total));
    if (next === session.page) return Promise.resolve();
    session.page = next;
    // A page entered from a turn rests at its origin rather than inheriting
    // panning from a differently sized or cropped page.
    session.scroller.scrollTop = 0;
    session.scroller.scrollLeft = 0;
    return redraw(session);
  };

  return {
    Mount: PdfDocument,
    turnPage: (direction: "next" | "previous", requestedZoom = live.get()?.zoom ?? 100) =>
      onLiveSession((session) => {
        // Commands may execute concurrently. A page turn carries the Model's
        // zoom so it cannot overtake a manual zoom and accidentally preserve
        // the old fit-to-page mode.
        const adoptsPendingZoom = requestedZoom !== session.zoom;
        if (adoptsPendingZoom) {
          discardRasters(session);
          session.fitToPage = false;
          session.zoom = requestedZoom;
        }
        // The user issued this turn after the Model accepted a zoom step, but
        // its render command has not reached the mount yet. The old page's
        // scroll bounds no longer describe the requested zoom, so do not let
        // those stale bounds consume the page-turn intent.
        if (!adoptsPendingZoom && scrollWithinPage(session, direction)) return;
        const step = (session.spread ? 2 : 1) * (direction === "next" ? 1 : -1);
        const from = session.page;
        const turned = showPage(session, from + step);
        // With no page left to turn to, the adopted zoom still has to be drawn.
        return adoptsPendingZoom && session.page === from ? renderZoom() : turned;
      }),
    goTo: (anchor: HighlightAnchor) =>
      onLiveSession(async (session) => {
        if (anchor.kind !== "pdf-text") return;
        const { page, rects } = anchor;
        if (!isShown(session, page)) await showPage(session, page);
        revealAnchor(session, page, rects);
      }),
    syncHighlights: (highlights: readonly { id: string; anchor: HighlightAnchor }[]) =>
      onLiveSession((session) => {
        session.highlights.clear();
        for (const { id, anchor } of highlights) session.highlights.set(id, anchor);
        paintAnnotations(session);
      }),
    setSearchHighlight: (match: SearchMatch | null) =>
      onLiveSession((session) => {
        session.searchMatch = match;
        paintAnnotations(session);
      }),
    /** The renderer-independent text scan over the geometry the open document
     *  has captured, so search does not reach back into the DOM. */
    search: (query: string) =>
      Effect.suspend(() => {
        const session = live.get();
        if (session === null || session.document === null) {
          return Effect.succeed<readonly SearchMatch[]>([]);
        }
        const doc = session.document;
        return Effect.tryPromise({
          try: async () => {
            for (let page = 1; page <= doc.numPages; page++) {
              if (session.released) break;
              await geometryFor(session, page);
            }
            return pdfSearchMatches(session.geometry, query);
          },
          catch: (cause) => cause,
        });
      }),
    /** Reframe the current spread around its text. Computing a percentage is
     *  only half of fit-to-page: the live scroller must also land on the text
     *  top after the resized page has established its final DOM geometry. */
    fitToText: onLiveSession((session) => fitSession(session)),
    dismissSelection: Effect.sync(() => {
      globalThis.getSelection?.()?.removeAllRanges();
    }),
    /** A PDF page is baked pixels, not a stylesheet, so a theme change has
     *  nothing to re-flow — only a re-render can repaint it. The reader
     *  keeps its scroll position because `renderSpread` redraws the same
     *  page in place rather than reopening the document. */
    setColors: (colors: PdfColors) =>
      onLiveSession((session) => {
        discardRasters(session);
        session.colors = colors;
        return renderSpread(session);
      }),
    setZoom: (zoom: number) =>
      onLiveSession((session) => {
        session.fitToPage = false;
        if (session.zoom === zoom) return;
        // Held keys may request several scales before a render completes.
        // Keep the anchor from the last committed layout until the new one lands.
        session.zoomAnchor ??= {
          page: session.page,
          x: session.scroller.scrollLeft / (session.wrap.getBoundingClientRect().width || 1),
          y: session.scroller.scrollTop / (session.wrap.getBoundingClientRect().height || 1),
        };
        discardRasters(session);
        session.zoom = zoom;
        return renderZoom();
      }),
  };
};
