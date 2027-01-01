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
import { Margins, PdfPageLayout, type SmartArrows } from "../../../shared/types/userPrefs.ts";
import {
  expandToWordBoundaries,
  popupPoint,
  quoteForRange,
  scanText,
  type SearchMatch,
} from "../../logic/notes/highlights.ts";
import {
  loadPdf,
  pageGeometry,
  type PageGeometry,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from "../../logic/sources/pdf.ts";
import { loadPdfRuntime } from "../../logic/sources/pdfRuntime.ts";
import {
  SPREAD_GUTTER_PX,
  cropBox,
  fitScale,
  spreadFits,
  spreadPages,
  spreadStart,
} from "../../logic/reader/pdfSpread.ts";
import type { Chapter } from "../reader.ts";
import { ClickedEpubHighlight } from "./epub.ts";
import { putRenderSnapshot } from "../../logic/reader/renderSnapshot.ts";
import {
  failureMessage,
  makeLiveSlot,
  onForegroundResume,
  panesSettled,
} from "../../logic/mountSupport.ts";
import { makeLayoutQueue } from "../../logic/reader/layoutQueue.ts";

const MAX_RENDER_DPR = 2;
const MAX_RASTER_DIMENSION = 4096;
/** Beyond this, three spreads of pixels are more than a phone browser will hold. */
const MAX_DRAWN_AHEAD_PIXELS = 12_000_000;
/** Around the text on screen, around each page of a spread, and around a page cropped to its text. */
const MARGINS_PX = {
  narrow: { view: 8, spread: 8, cropped: 6 },
  medium: { view: 24, spread: 16, cropped: 12 },
  wide: { view: 64, spread: 36, cropped: 30 },
} as const;
/** How long the page must keep its height before it is fitted again, since bars slide away. */
const HEIGHT_SETTLE_MS = 120;
/** Narrower than this, a page's own margins cost more than they are worth. */
const CROPPED_PAGE_BELOW_PX = 600;
/** The least of a page's width a crop keeps, so a lone short title or caption is not blown up. */
const MIN_CROP_SHARE = 0.6;
const SCROLL_EDGE_EPSILON_PX = 20;

const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number });

export const PdfDocumentReady = m("PdfDocumentReady", {
  sourceId: Schema.String,
  title: Schema.NullOr(Schema.String),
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
export const PdfMountMessage = Schema.Union([
  PdfDocumentReady,
  PdfSpreadRendered,
  PdfDocumentLoadFailed,
  PdfSelectionChanged,
]);
/** The reader hears of a pressed highlight in one way, whichever renderer drew it. */
export type PdfMountMessage = typeof PdfMountMessage.Type | typeof ClickedEpubHighlight.Type;

type PdfViewport = ReturnType<PDFPageProxy["getViewport"]>;

export interface PdfColors {
  readonly background: string;
  readonly text: string;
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

/** One page's pixels at one size. */
interface Raster {
  readonly canvas: HTMLCanvasElement;
  readonly drawn: Promise<void>;
  /** Forgets the pixels, stopping pdf.js if it is still drawing them. */
  readonly drop: () => void;
  finished: boolean;
}

/** Draws off screen, so a page is only ever shown whole and in the theme's colors. */
function drawPage(
  page: PDFPageProxy,
  viewport: PdfViewport,
  dpr: number,
  colors: PdfColors,
): Pick<Raster, "canvas" | "drawn"> & { cancel: () => void } {
  const canvas = document.createElement("canvas");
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
  const context = canvas.getContext("2d");
  if (!context) return { canvas, drawn: Promise.resolve(), cancel: () => {} };
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  const task = page.render({ canvas, canvasContext: context, viewport: rasterViewport });
  const drawn = task.promise.then(() =>
    recolorPdfCanvas(context, canvas.width, canvas.height, colors),
  );
  return { canvas, drawn, cancel: () => task.cancel() };
}

interface Pane {
  readonly page: number;
  readonly width: number;
  readonly height: number;
  readonly el: HTMLDivElement;
  readonly inner: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  readonly highlight: HTMLDivElement;
  readonly underline: HTMLDivElement;
  readonly selection: HTMLDivElement;
  /** The text's top and bottom, in pixels down the pane. */
  readonly text: { readonly top: number; readonly bottom: number } | null;
  textLayer: TextLayerBuilder | null;
}

/** What the reader wants to see. Replaced on every change, so a pass that is
 *  drawing an earlier one can tell. */
interface Wanted {
  readonly page: number;
  readonly layout: PdfPageLayout;
  readonly margins: Margins;
  readonly zoom: number | "fit";
  readonly colors: PdfColors;
  /** Raised to draw again what may be on screen already. */
  readonly redraw: number;
}

interface PaintedHighlight {
  readonly id: string;
  readonly anchor: HighlightAnchor;
}

interface Session {
  readonly sourceId: string;
  readonly groupRef: string;
  readonly emit: (message: PdfMountMessage) => void;
  readonly scroller: HTMLDivElement;
  readonly wrap: HTMLDivElement;
  readonly draw: () => Promise<void>;
  readonly teardown: (() => void)[];
  readonly geometry: Map<number, Promise<PageGeometry>>;
  /** The pages on screen and either side of it. */
  readonly rasters: Map<string, Raster>;
  document: PDFDocumentProxy | null;
  wanted: Wanted;
  /** What the pass now running is waiting for. */
  drawing: readonly Raster[];
  /** The spread on screen, left page first. */
  panes: readonly Pane[];
  spread: boolean;
  zoom: number;
  /** The next spread shown rests at its top rather than where this one is scrolled. */
  reframe: boolean;
  highlights: readonly PaintedHighlight[];
  searchMatch: SearchMatch | null;
  snapshotTimer: number | undefined;
  released: boolean;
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

/** Client rects of the selected *text* only, mapped into fractions of the
 *  full-page box. Walking text nodes ignores pdf.js's stretched
 *  `.endOfContent` selection sink, which would otherwise inflate the anchor
 *  to the whole page. */
function pdfSelectionRects(range: Range, textLayer: Node, box: DOMRect): PdfRect[] {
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

/** The shared text scan, resolved to places in the page's text layer. */
function pdfPageMatches(page: number, geometry: PageGeometry, query: string): SearchMatch[] {
  return scanText(geometry.text, query).flatMap(({ start, excerpt }) => {
    const end = start + query.length;
    const runs = geometry.runs.filter(
      (run) => run.textLayerIndex !== null && run.start + run.str.length > start && run.start < end,
    );
    const first = runs[0];
    const last = runs.at(-1);
    if (!first || !last || first.textLayerIndex === null || last.textLayerIndex === null) return [];
    const pdfRange = {
      page,
      startNode: first.textLayerIndex,
      startOffset: Math.max(0, start - first.start),
      endNode: last.textLayerIndex,
      endOffset: Math.min(last.str.length, end - last.start),
    };
    return { anchor: pdfAnchor(page, []), pdfRange, excerpt };
  });
}

/** Resolve extracted PDF offsets back into the rendered text layer. Search and
 * user selections then share the browser's Range geometry instead of keeping
 * a second approximation of PDF font placement. */
function pdfTextRange(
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
      rect.y * height
    }px;width:${rect.width * width}px;height:${rect.height * height}px;`;
    layer.appendChild(node);
  }
}

/** Paints every wanted annotation into the pane showing its page. */
function paintAnnotations({ panes, highlights, searchMatch }: Session): void {
  for (const pane of panes) {
    pane.highlight.replaceChildren();
    pane.underline.replaceChildren();
    for (const { anchor } of highlights)
      if (anchor.kind === "pdf-text" && anchor.page === pane.page)
        paintRects(pane.highlight, anchor.rects, "bc-highlight");
    if (searchMatch?.anchor.kind !== "pdf-text" || searchMatch.anchor.page !== pane.page) continue;
    const layer = pane.textLayer?.div;
    const range = layer && searchMatch.pdfRange && pdfTextRange(layer, searchMatch.pdfRange);
    const rects = range
      ? pdfSelectionRects(range, layer, pane.inner.getBoundingClientRect())
      : searchMatch.anchor.rects;
    paintRects(pane.underline, rects, "bc-search");
  }
}

interface MeasuredPage {
  readonly page: PDFPageProxy;
  readonly base: PdfViewport;
  readonly bounds: Bounds | null;
}

/** What of a page's width is shown, or null for all of it. */
function cropOf({ bounds }: Pick<MeasuredPage, "bounds">, spread: boolean, viewWidth: number) {
  if (spread || bounds === null) return bounds;
  if (viewWidth >= CROPPED_PAGE_BELOW_PX) return null;
  const margin = (1 - MIN_CROP_SHARE) / 2;
  return { minX: Math.min(bounds.minX, margin), maxX: Math.max(bounds.maxX, 1 - margin) };
}

/** The zoom at which the spread's *text* fills the view, or null for pages
 *  without any (a scan). */
function fitZoom(
  { scroller, wanted }: Session,
  pages: readonly MeasuredPage[],
  vertical: Pick<Bounds, "minY" | "maxY"> | null,
  spread: boolean,
  fullWidthScale: number,
): number | null {
  if (vertical === null) return null;
  const margins = MARGINS_PX[wanted.margins];
  const crops = pages.map((page) => cropOf(page, spread, scroller.clientWidth));
  const textWidth = pages.reduce((total, { base }, index) => {
    const crop = crops[index];
    return total + base.width * (crop ? crop.maxX - crop.minX : 1);
  }, 0);
  // Words that fill a narrow view are worth scrolling for.
  if (!spread && crops[0])
    return Math.floor(
      ((scroller.clientWidth - 2 * margins.cropped) / textWidth / fullWidthScale) * 100,
    );
  const textHeight =
    (vertical.maxY - vertical.minY) * Math.max(...pages.map(({ base }) => base.height));
  const pad = spread ? margins.spread : 0;
  const width =
    scroller.clientWidth -
    (pages.length > 1 ? SPREAD_GUTTER_PX : 0) -
    2 * margins.view -
    pages.length * 2 * pad;
  const height = scroller.clientHeight - 2 * margins.view - 2 * pad;
  const scale = Math.min(Math.max(1, width) / textWidth, Math.max(1, height) / textHeight);
  const zoom = (scale / fullWidthScale) * 100;
  // Rounding up would leave a sliver to scroll in a page that is meant to fit.
  return zoom >= 1 ? Math.floor(zoom) : zoom;
}

/** An unreadable page has no text to select or search, but may still draw. */
function geometryOf(session: Session, page: PDFPageProxy): Promise<PageGeometry> {
  const known = session.geometry.get(page.pageNumber);
  if (known) return known;
  const geometry = pageGeometry(page).catch(() => ({ text: "", runs: [] }));
  session.geometry.set(page.pageNumber, geometry);
  return geometry;
}

interface SpreadLayout {
  readonly pages: readonly (MeasuredPage & { readonly viewport: PdfViewport })[];
  readonly vertical: Pick<Bounds, "minY" | "maxY"> | null;
  readonly zoom: number;
  readonly scale: number;
}

/** Measures the spread holding `from`, at the zoom the reader wants. */
async function layOut(
  session: Session,
  doc: PDFDocumentProxy,
  from: number,
  spread: boolean,
): Promise<SpreadLayout> {
  const numbers = spreadPages(spreadStart(from, spread), spread, doc.numPages);
  const measured = await Promise.all(
    numbers.map(async (number) => {
      const page = await doc.getPage(number);
      const bounds = boundsOf((await geometryOf(session, page)).runs);
      return { page, base: page.getViewport({ scale: 1 }), bounds };
    }),
  );
  const { wanted, scroller } = session;
  const vertical = sharedExtent(measured.map(({ bounds }) => bounds));
  const fullWidthScale = fitScale(scroller.clientWidth, measured[0]!.base.width, numbers.length);
  const zoom =
    wanted.zoom === "fit"
      ? (fitZoom(session, measured, vertical, spread, fullWidthScale) ?? session.zoom)
      : wanted.zoom;
  const scale = fullWidthScale * (zoom / 100);
  return {
    pages: measured.map((page) => ({ ...page, viewport: page.page.getViewport({ scale }) })),
    vertical,
    zoom,
    scale,
  };
}

function rastersOf(session: Session, { pages, scale }: SpreadLayout): Raster[] {
  const { rasters, wanted } = session;
  const dpr = Math.min(globalThis.devicePixelRatio || 1, MAX_RENDER_DPR);
  const { background, text } = wanted.colors;
  return pages.map(({ page, viewport }) => {
    const key = [page.pageNumber, scale, dpr, background, text, wanted.redraw].join(":");
    const known = rasters.get(key);
    if (known) return known;
    const { canvas, drawn, cancel } = drawPage(page, viewport, dpr, wanted.colors);
    const raster: Raster = {
      canvas,
      drawn,
      finished: false,
      drop: () => {
        if (!raster.finished) cancel();
        if (rasters.get(key) === raster) rasters.delete(key);
        canvas.width = 0;
        canvas.height = 0;
      },
    };
    rasters.set(key, raster);
    const finish = () => {
      raster.finished = true;
    };
    drawn.then(finish, () => {
      finish();
      raster.drop();
    });
    return raster;
  });
}

const layer = (className: string, ...children: Node[]): HTMLDivElement => {
  const node = document.createElement("div");
  node.className = className;
  for (const child of children) node.appendChild(child);
  return node;
};

function createPane(
  { page, bounds, viewport }: SpreadLayout["pages"][number],
  vertical: SpreadLayout["vertical"],
  spread: boolean,
  viewWidth: number,
  margins: Margins,
  { canvas }: Raster,
): Pane {
  // In a spread each page is cropped to its text: horizontally to its own
  // bounds, vertically to the union so the two pages stay aligned.
  const crop = cropBox(
    cropOf({ bounds }, spread, viewWidth),
    spread ? vertical : null,
    viewport.width,
    viewport.height,
    MARGINS_PX[margins][spread ? "spread" : "cropped"],
  );
  const highlight = layer("pdf-highlights");
  const underline = layer("pdf-underlines");
  const selection = layer("pdf-selection");
  for (const overlay of [highlight, underline, selection])
    overlay.style.cssText = "position:absolute;inset:0;pointer-events:none;";
  const inner = layer("pdf-pane-inner", canvas, highlight, underline, selection);
  inner.style.cssText = `position:absolute;width:${viewport.width}px;height:${viewport.height}px;left:${-crop.left}px;top:${-crop.top}px;`;
  const el = layer("pdf-pane", inner);
  el.style.width = `${crop.width}px`;
  el.style.height = `${crop.height}px`;
  const text = bounds && {
    top: bounds.minY * viewport.height - crop.top,
    bottom: bounds.maxY * viewport.height - crop.top,
  };
  return {
    page: page.pageNumber,
    width: crop.width,
    height: crop.height,
    el,
    inner,
    canvas,
    highlight,
    underline,
    selection,
    text,
    textLayer: null,
  };
}

/** Text is only needed to select and search, so the page does not wait for it. */
async function addTextLayer(session: Session, pane: Pane, page: PDFPageProxy, scale: number) {
  const { viewer } = await loadPdfRuntime();
  const builder = new viewer.TextLayerBuilder({ pdfPage: page });
  // SAFETY: the builder only consumes the viewport member supplied by pdf.js here.
  await builder.render({ viewport: page.getViewport({ scale }) } as Parameters<
    typeof builder.render
  >[0]);
  if (!session.panes.includes(pane)) return builder.cancel();
  pane.textLayer = builder;
  pane.inner.appendChild(builder.div);
  paintAnnotations(session);
}

/** Where arrow keys may scroll: from just above the text to just below it. */
function scrollBounds({ scroller, panes, wanted }: Session) {
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const texts = panes.flatMap(({ text }) => text ?? []);
  if (texts.length === 0) return { floor: 0, ceil: maxScroll };
  const margin = MARGINS_PX[wanted.margins].view;
  const top = Math.min(...texts.map((text) => text.top)) - margin;
  const bottom = Math.max(...texts.map((text) => text.bottom)) + margin;
  // Text shorter than the view rests in the middle of it.
  const spare = Math.max(0, scroller.clientHeight - (bottom - top));
  const floor = clamp(top - spare / 2, 0, maxScroll);
  return { floor, ceil: clamp(bottom - scroller.clientHeight, floor, maxScroll) };
}

/** Swaps finished pages onto the screen in one step. */
function showSpread(
  session: Session,
  doc: PDFDocumentProxy,
  layout: SpreadLayout,
  rasters: readonly Raster[],
): void {
  const { scroller, wrap } = session;
  const { pages, vertical, zoom, scale } = layout;
  const before = wrap.getBoundingClientRect();
  const x = scroller.scrollLeft / (before.width || 1);
  const y = scroller.scrollTop / (before.height || 1);

  for (const pane of session.panes) pane.textLayer?.cancel();
  session.zoom = zoom;
  session.panes = pages.map((page, index) =>
    createPane(
      page,
      vertical,
      session.spread,
      scroller.clientWidth,
      session.wanted.margins,
      rasters[index]!,
    ),
  );
  const gutter = pages.length > 1 ? SPREAD_GUTTER_PX : 0;
  const width = gutter + session.panes.reduce((total, pane) => total + pane.width, 0);
  const height = Math.max(...session.panes.map((pane) => pane.height));
  wrap.style.cssText = `position:relative;flex:none;margin:auto;width:${width}px;height:${height}px;--pdf-spread-gutter:${gutter}px;--total-scale-factor:${scale};--scale-factor:${scale};`;
  wrap.replaceChildren(...session.panes.map(({ el }) => el));

  if (session.reframe) {
    scroller.scrollLeft = 0;
    scroller.scrollTop = session.wanted.zoom === "fit" ? scrollBounds(session).floor : 0;
  } else {
    scroller.scrollLeft = x * width;
    scroller.scrollTop = y * height;
  }
  session.reframe = false;
  scroller.dataset.renderedZoom = String(zoom);

  const numbers = session.panes.map(({ page }) => page);
  session.emit(
    PdfSpreadRendered({
      sourceId: session.sourceId,
      pages: numbers,
      total: doc.numPages,
      atStart: numbers[0] === 1,
      atEnd: numbers.at(-1) === doc.numPages,
      percentage: numbers[0]! / doc.numPages,
      zoom,
    }),
  );
  paintAnnotations(session);
  for (const [index, pane] of session.panes.entries())
    void addTextLayer(session, pane, pages[index]!.page, scale).catch(() => {});
}

/** Draws the spreads either side of the one shown, so that turning the page is
 *  instant, and lets go of every other page. */
async function drawNeighbors(
  session: Session,
  doc: PDFDocumentProxy,
  shown: readonly Raster[],
): Promise<void> {
  const { wanted, spread, panes } = session;
  const keep = new Set(shown);
  const pixels = shown.reduce((total, { canvas }) => total + canvas.width * canvas.height, 0);
  const beside = [panes.at(-1)!.page + 1, panes[0]!.page - 1];
  for (const from of pixels > MAX_DRAWN_AHEAD_PIXELS ? [] : beside) {
    if (from < 1 || from > doc.numPages) continue;
    const layout = await layOut(session, doc, from, spread);
    if (session.released || session.wanted !== wanted) return;
    for (const raster of rastersOf(session, layout)) {
      keep.add(raster);
      await raster.drawn;
    }
    if (session.released || session.wanted !== wanted) return;
  }
  for (const raster of session.rasters.values()) if (!keep.has(raster)) raster.drop();
}

/** One pass of the session's queue: draws what is wanted when it starts, and
 *  gives way if that changes, since the change has queued another pass. */
async function drawSpread(session: Session): Promise<void> {
  const { document: doc, scroller } = session;
  // A hidden pane has no width to fit; showing it again draws.
  if (!doc || session.released || scroller.clientWidth === 0) return;
  const spread = spreadFits(session.wanted.layout, doc.numPages, scroller.clientWidth);
  if (spread !== session.spread) {
    session.spread = spread;
    session.reframe = true;
    session.wanted = { ...session.wanted, zoom: "fit" };
  }
  const { wanted } = session;
  const superseded = () =>
    session.released || session.wanted !== wanted || scroller.clientWidth === 0;
  try {
    const layout = await layOut(session, doc, wanted.page, spread);
    if (superseded()) return;
    const rasters = rastersOf(session, layout);
    for (const raster of session.rasters.values())
      if (!raster.finished && !rasters.includes(raster)) raster.drop();
    session.drawing = rasters;
    await Promise.all(rasters.map(({ drawn }) => drawn));
    if (superseded()) return;
    showSpread(session, doc, layout, rasters);
    scheduleSnapshot(session);
    void drawNeighbors(session, doc, rasters).catch(() => {});
  } catch (error) {
    if (!superseded()) throw error;
  } finally {
    session.drawing = [];
  }
}

function want(session: Session, change: Partial<Wanted>): Promise<void> {
  session.wanted = { ...session.wanted, ...change };
  for (const raster of session.drawing) if (!raster.finished) raster.drop();
  return session.draw();
}

const fitToText = (session: Session): Promise<void> => {
  session.reframe = true;
  return want(session, { zoom: "fit" });
};

function showPage(session: Session, page: number): Promise<void> {
  const next = clamp(Math.round(page), 1, session.document?.numPages ?? 1);
  if (next === session.wanted.page) return Promise.resolve();
  session.reframe = true;
  return want(session, { page: next });
}

function openSession(
  element: Element,
  { sourceId, groupRef, initialPage, layout, margins, colors }: OpenPdf,
  emit: (message: PdfMountMessage) => void,
): Session {
  const wrap = layer("pdf-page");
  const scroller = layer("pdf-scroller", wrap);
  element.appendChild(scroller);

  const session: Session = {
    sourceId,
    groupRef,
    emit,
    scroller,
    wrap,
    draw: makeLayoutQueue(() => drawSpread(session)),
    teardown: [],
    geometry: new Map(),
    rasters: new Map(),
    document: null,
    wanted: {
      page: Math.max(1, Math.round(initialPage)),
      layout,
      margins,
      zoom: "fit",
      colors,
      redraw: 0,
    },
    drawing: [],
    panes: [],
    spread: false,
    zoom: 100,
    reframe: true,
    highlights: [],
    searchMatch: null,
    snapshotTimer: undefined,
    released: false,
  };
  const redraw = (change: Partial<Wanted>) =>
    void want(session, change).catch((error: unknown) => console.error("PDF redraw failed", error));

  const onSelectionChange = () => publishSelection(session);
  document.addEventListener("selectionchange", onSelectionChange);
  session.teardown.push(() => document.removeEventListener("selectionchange", onSelectionChange));

  // On the scroller, or iOS would send no click for a tap on plain text.
  scroller.addEventListener("click", ({ clientX, clientY }) => {
    if (document.getSelection()?.isCollapsed === false) return;
    const hit = highlightAt(session, clientX, clientY);
    if (hit) emit(ClickedEpubHighlight({ sourceId, highlightId: hit.id }));
  });

  // Absent in jsdom.
  if (typeof ResizeObserver === "function") {
    let { clientWidth: width, clientHeight: height } = scroller;
    let settling: number | undefined;
    const refit = () => {
      session.reframe ||= session.wanted.zoom === "fit";
      redraw({});
    };
    let fittedWidth = width;
    // Every frame of a slide asks for this, and the first one answered is enough.
    const refitWidth = () => {
      if (session.released || scroller.clientWidth === fittedWidth) return;
      fittedWidth = scroller.clientWidth;
      refit();
    };
    const observer = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = scroller;
      const wider = clientWidth !== width;
      const taller = clientHeight !== height;
      width = clientWidth;
      height = clientHeight;
      // Words that fill a narrow view are fitted to its width alone.
      const fitsHeight =
        session.wanted.zoom === "fit" && (session.spread || width >= CROPPED_PAGE_BELOW_PX);
      if (!wider && !(taller && fitsHeight)) return;
      clearTimeout(settling);
      if (wider) void panesSettled(scroller).then(refitWidth);
      else settling = window.setTimeout(refit, HEIGHT_SETTLE_MS);
    });
    observer.observe(scroller);
    session.teardown.push(() => {
      observer.disconnect();
      clearTimeout(settling);
    });
  }

  // WebKit can discard a backgrounded page's pixels.
  session.teardown.push(onForegroundResume(() => redraw({ redraw: session.wanted.redraw + 1 })));
  return session;
}

function closeSession(session: Session): void {
  session.released = true;
  clearTimeout(session.snapshotTimer);
  for (const off of session.teardown) off();
  for (const { textLayer } of session.panes) textLayer?.cancel();
  for (const raster of session.rasters.values()) raster.drop();
  void session.document?.loadingTask.destroy();
  session.scroller.remove();
}

async function readTitle(doc: PDFDocumentProxy): Promise<string | null> {
  const metadata = await doc.getMetadata().catch(() => null);
  // SAFETY: pdf.js metadata info is an optional string-keyed dictionary.
  const info = metadata?.info as { Title?: string } | undefined;
  return info?.Title?.trim() || null;
}

interface PdfLoaders {
  readonly loadSource: (sourceId: string, groupRef: string) => Promise<ArrayBuffer>;
  readonly openDocument?: typeof loadPdf;
}

async function startSession(
  session: Session,
  { loadSource, openDocument = loadPdf }: PdfLoaders,
): Promise<void> {
  const { sourceId, emit } = session;
  try {
    const doc = await openDocument(loadSource(sourceId, session.groupRef));
    // Releasing the element cannot cancel a parse, so what it produced is let go here.
    if (session.released) return void doc.loadingTask.destroy();
    session.document = doc;
    session.wanted = { ...session.wanted, page: Math.min(session.wanted.page, doc.numPages) };
    void readTitle(doc).then((title) => emit(PdfDocumentReady({ sourceId, title })));
    await session.draw();
  } catch (error) {
    if (!session.released)
      emit(PdfDocumentLoadFailed({ sourceId, message: failureMessage(error) }));
  }
}

/** Keeps the page to stand in for the book while it next opens. */
function scheduleSnapshot(session: Session): void {
  clearTimeout(session.snapshotTimer);
  session.snapshotTimer = window.setTimeout(() => {
    const [pane] = session.panes;
    if (!pane?.canvas.width) return;
    const { canvas, page } = pane;
    const { width, height } = canvas;
    const dataUrl = canvas.toDataURL("image/webp", 0.82);
    void putRenderSnapshot(session.sourceId, {
      dataUrl,
      width,
      height,
      page,
      background: session.wanted.colors.background,
    }).then(() => {
      session.scroller.dataset.snapshotStatus = "persisted";
    });
  }, 250);
}

/** Scrolls by one view, unless the page has no more text that way. */
function scrollWithinPage(
  session: Session,
  direction: "next" | "previous",
  smartArrows: SmartArrows,
): boolean {
  if (smartArrows === "off") return false;
  const { scroller } = session;
  const { floor, ceil } = scrollBounds(session);
  if (ceil - floor <= SCROLL_EDGE_EPSILON_PX) return false;
  const step = direction === "next" ? scroller.clientHeight : -scroller.clientHeight;
  const top = clamp(scroller.scrollTop + step, floor, ceil);
  const moves = direction === "next" ? top - scroller.scrollTop : scroller.scrollTop - top;
  if (moves <= SCROLL_EDGE_EPSILON_PX) return false;
  scroller.scrollTo({ top, behavior: smartArrows === "smooth" ? "smooth" : "auto" });
  return true;
}

function publishSelection(session: Session): void {
  const { sourceId, panes, emit } = session;
  const selection = globalThis.getSelection?.();
  const clear = () => {
    for (const pane of panes) pane.selection.replaceChildren();
    emit(PdfSelectionChanged({ sourceId, anchor: null, quote: null, point: null }));
  };
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return clear();
  const raw = selection.getRangeAt(0);
  const pane = panes.find(({ textLayer }) => textLayer && raw.intersectsNode(textLayer.div));
  if (!pane?.textLayer) return;

  const range = expandToWordBoundaries(raw);
  if (range.toString().trim() === "") return clear();
  const inner = pane.inner.getBoundingClientRect();
  const rects = pdfSelectionRects(range, pane.textLayer.div, inner);
  const bounds = boundsOf(rects);
  if (bounds === null) return;
  pane.selection.replaceChildren();
  paintRects(pane.selection, rects, "bc-selection");
  emit(
    PdfSelectionChanged({
      sourceId,
      anchor: pdfAnchor(pane.page, rects),
      quote: quoteForRange(range, "pdf-text"),
      point: popupPoint(clientRectOf(bounds, inner)),
    }),
  );
}

/** The highlight painted under a point, topmost first. The text over it takes the press. */
function highlightAt({ panes, highlights }: Session, x: number, y: number) {
  for (const { page, inner } of panes) {
    const box = inner.getBoundingClientRect();
    const hit = highlights.findLast(
      ({ anchor }) =>
        anchor.kind === "pdf-text" &&
        anchor.page === page &&
        anchor.rects.some((rect) => {
          const left = box.left + rect.x * box.width;
          const top = box.top + rect.y * box.height;
          return (
            x >= left &&
            x <= left + rect.width * box.width &&
            y >= top &&
            y <= top + rect.height * box.height
          );
        }),
    );
    if (hit) return hit;
  }
  return null;
}

/** Scrolls an anchor on the shown spread into view. A page without rects shares
 *  its row with its neighbour, so only sideways scrolling can hide it. */
function revealAnchor({ scroller, panes }: Session, page: number, rects: readonly PdfRect[]): void {
  const pane = panes.find((candidate) => candidate.page === page);
  if (!pane) return;
  const view = scroller.getBoundingClientRect();
  const bounds = boundsOf(rects);
  const target =
    bounds === null
      ? pane.el.getBoundingClientRect()
      : clientRectOf(bounds, pane.inner.getBoundingClientRect());
  scroller.scrollLeft += scrollShift(target.left, target.right, view.left, view.right);
  if (bounds !== null)
    scroller.scrollTop += scrollShift(target.top, target.bottom, view.top, view.bottom);
}

/** An entry that leads nowhere is left out. */
async function readChapters(doc: PDFDocumentProxy): Promise<readonly Chapter[]> {
  const outline = ((await doc.getOutline()) ?? []).flatMap((item) => [
    { item, depth: 0 },
    ...item.items.map((child: typeof item) => ({ item: child, depth: 1 })),
  ]);
  const chapters = await Promise.all(
    outline.map(async ({ item: { title, dest }, depth }) => {
      try {
        const [target] = (typeof dest === "string" ? await doc.getDestination(dest) : dest) ?? [];
        const page = (typeof target === "number" ? target : await doc.getPageIndex(target)) + 1;
        return { title, depth, page, anchor: pdfAnchor(page, []) };
      } catch {
        return null;
      }
    }),
  );
  return chapters.filter((chapter) => chapter !== null);
}

const OpenPdf = Schema.Struct({
  sourceId: Schema.String,
  groupRef: Schema.String,
  initialPage: Schema.Number,
  layout: PdfPageLayout,
  margins: Margins,
  colors: Schema.Struct({ background: Schema.String, text: Schema.String }),
});
type OpenPdf = typeof OpenPdf.Type;

/**
 * The PDF.js adapter: a Mount that owns the open document and everything drawn
 * from it, and the operations the reader's Commands run against it. Only
 * another book needs another element; every other change redraws in place.
 */
export const makePdfMount = (loaders: PdfLoaders) => {
  const live = makeLiveSlot<Session>();

  /** A page that fails to draw is drawn again by the next turn or resize. */
  const onLiveSession = (use: (session: Session) => Promise<void> | void) =>
    Effect.promise(async () => {
      try {
        const session = live.get();
        if (session !== null) await use(session);
      } catch (error) {
        console.error("PDF reader command failed", error);
      }
    });

  const PdfDocument = Mount.defineStream(
    "PdfDocument",
    OpenPdf.fields,
    ...PdfMountMessage.members,
    ClickedEpubHighlight,
  )(
    (args) => (element) =>
      Stream.callback<PdfMountMessage>((queue) =>
        Effect.gen(function* () {
          const emit = (message: PdfMountMessage) => void Queue.offerUnsafe(queue, message);
          const session = yield* live.acquire(
            Effect.sync(() => openSession(element, args, emit)),
            closeSession,
          );
          yield* Effect.promise(() => startSession(session, loaders));
          return yield* Effect.never;
        }),
      ),
  );

  return {
    Mount: PdfDocument,
    turnPage: (direction: "next" | "previous", smartArrows: SmartArrows) =>
      onLiveSession((session) => {
        if (scrollWithinPage(session, direction, smartArrows)) return;
        const { spread, wanted } = session;
        const step = (spread ? 2 : 1) * (direction === "next" ? 1 : -1);
        return showPage(session, spreadStart(wanted.page, spread) + step);
      }),
    goTo: (anchor: HighlightAnchor) =>
      onLiveSession(async (session) => {
        if (anchor.kind !== "pdf-text") return;
        const { page, rects } = anchor;
        const shown = session.panes.map((pane) => pane.page);
        // A page already asked for may still be on its way.
        if (!shown.includes(page) || !shown.includes(session.wanted.page))
          await (page === session.wanted.page ? session.draw() : showPage(session, page));
        revealAnchor(session, page, rects);
      }),
    goToPage: (page: number) => onLiveSession((session) => showPage(session, page)),
    chapters: Effect.tryPromise({
      try: () => {
        const doc = live.get()?.document;
        return doc ? readChapters(doc) : Promise.resolve([]);
      },
      catch: (cause) => cause,
    }),
    syncHighlights: (highlights: readonly PaintedHighlight[]) =>
      onLiveSession((session) => {
        session.highlights = highlights;
        paintAnnotations(session);
      }),
    setSearchHighlight: (match: SearchMatch | null) =>
      onLiveSession((session) => {
        session.searchMatch = match;
        paintAnnotations(session);
      }),
    search: (query: string) =>
      Effect.tryPromise({
        try: async () => {
          const session = live.get();
          const doc = session?.document;
          const matches: SearchMatch[] = [];
          if (!session || !doc) return matches;
          for (let page = 1; page <= doc.numPages && !session.released; page++)
            matches.push(
              ...pdfPageMatches(page, await geometryOf(session, await doc.getPage(page)), query),
            );
          return matches;
        },
        catch: (cause) => cause,
      }),
    fitToText: onLiveSession(fitToText),
    dismissSelection: Effect.sync(() => {
      globalThis.getSelection?.()?.removeAllRanges();
    }),
    setColors: (colors: PdfColors) => onLiveSession((session) => want(session, { colors })),
    setLayout: (layout: PdfPageLayout, margins: Margins) =>
      onLiveSession((session) => {
        if (margins === session.wanted.margins) return want(session, { layout });
        session.reframe = true;
        return want(session, { layout, margins, zoom: "fit" });
      }),
    setZoom: (zoom: number) => onLiveSession((session) => want(session, { zoom })),
  };
};
