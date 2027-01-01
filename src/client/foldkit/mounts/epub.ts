import { Effect, Queue, Schema, Stream } from "effect";
import type ePub from "epubjs";
import type { Book, Contents, Rendition } from "epubjs";
import EpubCFI from "epubjs/src/epubcfi.js";
import type View from "epubjs/types/managers/view";
import type Section from "epubjs/types/section";
import { Mount } from "foldkit";
import { m } from "foldkit/message";
import {
  expandToWordBoundaries,
  popupPoint,
  quoteForRange,
  type SearchMatch,
} from "../../logic/notes/highlights.ts";
import { Margins, PdfPageLayout } from "../../../shared/types/userPrefs.ts";
import { QuoteSelector, type HighlightAnchor } from "../../../shared/types/notes.ts";
import {
  epubPageCount,
  measureEpubPagination,
  type EpubLayout,
  type EpubPagination,
} from "../../logic/reader/epubPagination.ts";
import { makeEpubFontSize } from "../../logic/reader/epubFontSize.ts";
import { measureOnlyShownText } from "../../logic/reader/epubTextWidth.ts";
import {
  getCachedEpubPagination,
  putCachedEpubPagination,
} from "../../logic/reader/epubPaginationCache.ts";
import type { Chapter } from "../reader.ts";
import { searchEpub } from "../../logic/reader/epubReader.ts";
import { makeLayoutQueue } from "../../logic/reader/layoutQueue.ts";
import {
  failureMessage,
  makeLiveSlot,
  nextFrames,
  onForegroundResume,
} from "../../logic/mountSupport.ts";

declare module "epubjs/types/utils/queue" {
  export default interface Queue {
    tick: (callback: () => void) => void;
  }
}

/** Zero pages until the book has been counted. */
const EpubPageCount = Schema.Struct({
  page: Schema.Number,
  total: Schema.Number,
  percentage: Schema.Number,
});

export const EpubPlace = Schema.Struct({
  cfi: Schema.NullOr(Schema.String),
  endCfi: Schema.optionalKey(Schema.String),
  count: EpubPageCount,
  atStart: Schema.Boolean,
  atEnd: Schema.Boolean,
});
export type EpubPlace = typeof EpubPlace.Type;

const epubCfi = new EpubCFI();

/** Whether a text anchor is visible in the rendition's current page or spread.
 * CFI ordering is independent of pagination, font size, and single/double-page
 * layout, which is why bookmarks remain stable through all three. */
export function cfiIsVisible(anchor: string, start: string, end: string): boolean {
  try {
    return epubCfi.compare(start, anchor) <= 0 && epubCfi.compare(anchor, end) <= 0;
  } catch {
    return false;
  }
}

export const OpenedEpub = m("OpenedEpub", {
  sourceId: Schema.String,
  title: Schema.NullOr(Schema.String),
  place: Schema.NullOr(EpubPlace),
});
export const MovedEpub = m("MovedEpub", { sourceId: Schema.String, place: EpubPlace });
/** The same place, counted again after the layout changed under it. */
export const RelaidOutEpub = m("RelaidOutEpub", { sourceId: Schema.String, place: EpubPlace });
export const SelectedEpubText = m("SelectedEpubText", {
  sourceId: Schema.String,
  cfi: Schema.String,
  quote: QuoteSelector,
  point: Schema.Struct({ x: Schema.Number, y: Schema.Number }),
});
export const ClearedEpubSelection = m("ClearedEpubSelection", { sourceId: Schema.String });
export const ClickedEpubHighlight = m("ClickedEpubHighlight", {
  sourceId: Schema.String,
  highlightId: Schema.String,
});
export const FailedEpubLoad = m("FailedEpubLoad", {
  sourceId: Schema.String,
  message: Schema.String,
});

export const EpubMountMessage = Schema.Union([
  OpenedEpub,
  MovedEpub,
  RelaidOutEpub,
  SelectedEpubText,
  ClearedEpubSelection,
  ClickedEpubHighlight,
  FailedEpubLoad,
]);
export type EpubMountMessage = typeof EpubMountMessage.Type;

/** A highlight the reader wants painted, in the renderer's own terms. */
interface PaintedHighlight {
  id: string;
  cfi: string;
}

/** The book's own stylesheet sets its own colors, so epub.js needs `!important`
 *  to actually repaint the page rather than being outranked by it. */
const EpubColors = Schema.Struct({
  background: Schema.String,
  text: Schema.String,
  link: Schema.String,
});
export type EpubColors = typeof EpubColors.Type;

const OpenEpub = Schema.Struct({
  sourceId: Schema.String,
  /** The first open downloads the book from this club. */
  groupRef: Schema.String,
  initialCfi: Schema.NullOr(Schema.String),
  layout: PdfPageLayout,
  margins: Margins,
  fontSizePoints: Schema.Number,
  colors: EpubColors,
});
type OpenEpub = typeof OpenEpub.Type;

const spreadOf = (layout: PdfPageLayout): string => (layout === "auto" ? "auto" : "none");

/** Beyond the 20px epub.js keeps above and below the text. */
const MARGIN_ABOVE_PX = { narrow: 0, medium: 12, wide: 44 } as const;
const GAP_SHARE = { narrow: 1 / 24, medium: 1 / 12, wide: 1 / 6 } as const;

/** The room between two pages, half of which stands at either edge. */
const gapOf = (margins: Margins, width: number): number =>
  2 * Math.floor((width * GAP_SHARE[margins]) / 2);

const sameLayout = (a: EpubLayout, b: EpubLayout): boolean =>
  a.spread === b.spread &&
  a.gap === b.gap &&
  a.fontSize === b.fontSize &&
  a.width === b.width &&
  a.height === b.height;

function linearSpineTarget(book: Book, target: string | null | undefined): string | undefined {
  if (!target) return undefined;
  try {
    return book.spine.get(target)?.linear ? target : undefined;
  } catch {
    return undefined;
  }
}

function linearSpineTargets(book: Book): string[] {
  const targets: string[] = [];
  book.spine.each((section: Section) => {
    if (section.linear) targets.push(section.href);
  });
  return targets;
}

function readPlace(rendition: Rendition, pagination: EpubPagination | null): EpubPlace | null {
  const currentLocation: unknown = rendition.currentLocation();
  // SAFETY: epub.js currentLocation uses this documented location shape after display.
  const location = currentLocation as
    | {
        start?: { index: number; cfi?: string; displayed?: { page: number } };
        end?: { cfi?: string };
        atStart?: boolean;
        atEnd?: boolean;
      }
    | undefined;
  const start = location?.start;
  if (!start?.displayed) return null;
  const place: EpubPlace = {
    cfi: start.cfi ?? null,
    count: epubPageCount(pagination, { spineIndex: start.index, page: start.displayed.page }),
    atStart: location?.atStart ?? false,
    atEnd: location?.atEnd ?? false,
  };
  return location?.end?.cfi === undefined ? place : { ...place, endCfi: location.end.cfi };
}

function displayedContents(rendition: Rendition): Contents[] {
  const contents: unknown = rendition.getContents();
  // SAFETY: epub.js getContents returns its Contents instances despite the incomplete declaration.
  return contents as Contents[];
}

function readSelection(rendition: Rendition) {
  for (const content of displayedContents(rendition)) {
    const selection = content.window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) continue;
    const range = expandToWordBoundaries(selection.getRangeAt(0));
    if (range.toString().trim() === "") continue;
    const frame = content.window.frameElement?.getBoundingClientRect();
    return {
      cfi: content.cfiFromRange(range),
      quote: quoteForRange(range, "epub-cfi"),
      point: popupPoint(range.getBoundingClientRect(), frame),
    };
  }
  return null;
}

const SELECTION_POLL_MS = 300;
const HIGHLIGHT_CLASS = "bc-highlight";
const SEARCH_HIGHLIGHT_CLASS = "bc-search";

/** Re-registers the whole "default" theme, since epub.js has no way to patch
 *  just the color rules within it — every call must restate the selection
 *  styles alongside whatever colors are current. */
function applyEpubTheme(rendition: Rendition, colors: EpubColors): void {
  rendition.themes.default({
    body: {
      "-webkit-user-select": "text",
      "user-select": "text",
      background: `${colors.background} !important`,
      color: `${colors.text} !important`,
    },
    a: { color: `${colors.link} !important` },
  });
}

/** One open book: its epub.js Book and Rendition, until `destroy`. */
export function openEpub(
  createBook: typeof ePub,
  host: Element,
  {
    sourceId,
    layout: firstLayout,
    margins: firstMargins,
    fontSizePoints,
    colors,
  }: Omit<OpenEpub, "groupRef" | "initialCfi">,
  publish: (message: EpubMountMessage) => void,
) {
  const spread = spreadOf(firstLayout);
  let destroyed = false;
  const emit = (message: EpubMountMessage): void => {
    if (!destroyed) publish(message);
  };
  // epub.js sizes its pages to the element it is given, so the margins above and
  // below them are the space around that.
  const element = document.createElement("div");
  element.style.cssText = `position:absolute;inset:${MARGIN_ABOVE_PX[firstMargins]}px 0;`;
  host.appendChild(element);
  const book = createBook();
  // epub.js leaves `loaded.navigation` pending for good when the contents file is
  // missing, and opening waits for it. The contents only suggest where to start.
  const loadNavigation = book.loadNavigation.bind(book);
  book.loadNavigation = (packaging) => loadNavigation(packaging).catch(() => book.navigation);
  // SAFETY: epub.js hands every setting to its manager, which reads `gap`; its declaration omits it.
  const rendition = book.renderTo(element, {
    width: "100%",
    height: "100%",
    flow: "paginated",
    spread,
    gap: gapOf(firstMargins, element.clientWidth),
  } as Parameters<Book["renderTo"]>[1]);
  // epub.js already waits for a frame before reporting the final location.
  // Its command queue can advance as soon as the preceding task completes.
  rendition.q.tick = queueMicrotask;
  // Keyboard events inside the EPUB iframe do not bubble into the application
  // document. Re-dispatch them there so the one reader keyboard contract owns
  // arrows, layout toggles, search, and chrome regardless of where focus sits.
  const forwardKey = (event: KeyboardEvent) => {
    const forwarded = new KeyboardEvent("keydown", {
      key: event.key,
      code: event.code,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      repeat: event.repeat,
      cancelable: true,
      bubbles: true,
    });
    if (!document.dispatchEvent(forwarded)) event.preventDefault();
  };
  const forwardPress = () => {
    element.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
  };
  // Watched rather than listened for: WebKit runs no listener, not even one of
  // ours, in a frame that may not run scripts, which is how a book is shown.
  let selectionWatch: number | undefined;
  let reportedSelection: string | null = null;
  const reportSelection = () => {
    const selection = readSelection(rendition);
    if ((selection?.cfi ?? null) === reportedSelection) return;
    reportedSelection = selection?.cfi ?? null;
    emit(
      selection ? SelectedEpubText({ sourceId, ...selection }) : ClearedEpubSelection({ sourceId }),
    );
  };
  // A click leaves the keyboard in the frame, where WebKit would run no shortcut.
  // A selection keeps it, to be copied, and so does a link reached with Tab.
  const returnKeyboard = () => {
    const frame = document.activeElement;
    if (!(frame instanceof HTMLIFrameElement) || !element.contains(frame)) return;
    const inside = frame.contentDocument;
    // WebKit ignores `frame.blur()`.
    if (document.hasFocus() && inside?.activeElement === inside?.body) window.focus();
  };
  const watchBook = () => {
    reportSelection();
    if (reportedSelection === null) returnKeyboard();
  };
  // Listen on the iframe document itself: no event from this browsing context
  // can bubble to the application's document-level Foldkit Subscriptions. The
  // listeners die with the iframe, so there is nothing to remove on teardown.
  const bridgeContent = (content: Contents) => {
    content.document.addEventListener("keydown", forwardKey);
    content.document.addEventListener("mousedown", forwardPress, { passive: true });
    content.document.addEventListener("touchstart", forwardPress, { passive: true });
    // Where the frame runs no listener, epub.js cannot hear a press on a highlight
    // through it. The highlight then takes the press itself, at the price of
    // starting no selection from it.
    let heard = false;
    content.document.addEventListener("bookclub-probe", () => (heard = true), { once: true });
    content.document.dispatchEvent(new Event("bookclub-probe"));
    element.classList.toggle("epub-frame-deaf", !heard);
    const forwardTouch = ({ type, touches, changedTouches }: TouchEvent) => {
      const frame = content.window.frameElement?.getBoundingClientRect();
      if (!frame) return;
      const inPage = (list: TouchList) =>
        Array.from(
          list,
          ({ identifier, clientX, clientY }) =>
            new Touch({
              identifier,
              target: element,
              clientX: frame.left + clientX,
              clientY: frame.top + clientY,
            }),
        );
      element.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          touches: inPage(touches),
          changedTouches: inPage(changedTouches),
        }),
      );
    };
    content.document.addEventListener("touchstart", forwardTouch, { passive: true });
    content.document.addEventListener("touchend", forwardTouch, { passive: true });
  };
  rendition.hooks.content.register(bridgeContent);
  // epub.js draws every highlight as a view renders, on top of any already drawn
  // there, and twice if one was removed and added back while no view was open. A
  // second copy darkens the passage and outlives its removal, so each replaces the last.
  const drawOnce = (view: View) => {
    const draw = view.highlight.bind(view);
    view.highlight = (cfi, ...rest) => {
      view.unhighlight(cfi);
      draw(cfi, ...rest);
    };
  };
  rendition.hooks.render.list().unshift(drawOnce);
  const resizeRendition = rendition.resize.bind(rendition);
  // SAFETY: epub.js's declaration omits the manager that its own resize
  // implementation immediately dereferences, the "resize" event that manager
  // emits whenever a view changes size, and the display in progress. ResizeObserver may fire before
  // startup assigns it, which is why the added property remains optional.
  const renditionState = rendition as Rendition & {
    manager?: {
      on(event: "resize", listener: () => void): void;
      container: HTMLElement;
      layout: { delta: number };
      settings: { gap: number };
      _stageSize?: unknown;
      scrollBy(x: number, y: number, silent: boolean): void;
    };
    reportLocation(): Promise<void>;
    displaying?: { resolve: () => void };
  };
  // epub.js can retain a queued resize after Rendition.destroy has discarded
  // that same manager. Keep both edge callbacks harmless.
  rendition.resize = (width, height) => {
    if (!destroyed && renditionState.manager) resizeRendition(width, height);
  };
  /** The painted highlight's id, by CFI: epub.js holds one annotation per
   *  passage, however many highlights sit on it. */
  const drawn = new Map<string, string>();
  let searchCfi: string | null = null;
  let pagination: EpubPagination | null = null;
  applyEpubTheme(rendition, colors);
  const fontSize = makeEpubFontSize(rendition, fontSizePoints);
  rendition.hooks.content.register(measureOnlyShownText);

  // SAFETY: bound because epub.js reads `this.displaying` inside `display`, and
  // its public declaration accepts the same optional string target.
  const startDisplay = rendition.display.bind(rendition) as (target?: string) => Promise<void>;
  // epub.js reports a section it cannot load only through this event: the
  // promise it returned for the display never settles, and its command queue
  // waits on that promise, so page turns would wait with it.
  const display = (target?: string): Promise<void> => {
    let onFailure: (error: unknown) => void = () => {};
    const failed = new Promise<never>((_resolve, reject) => {
      onFailure = (error) => {
        renditionState.displaying?.resolve();
        reject(error);
      };
      rendition.on("displayerror", onFailure);
    });
    return Promise.race([startDisplay(target), failed]).finally(() =>
      rendition.off("displayerror", onFailure),
    );
  };

  let opening: Promise<unknown> | null = null;
  let ready: Promise<boolean> | null = null;
  let lastTarget: string | null = null;
  // Where a jump sent the reader. A relayout redisplays this rather than the
  // page's first line: reflow can push the jumped-to text onto the next page
  // while the first line stays put. Turning the page lets it go.
  let focus: string | null = null;

  const placeNow = () => readPlace(rendition, pagination);
  rendition.on("relocated", () => {
    if (destroyed) return;
    const place = placeNow();
    lastTarget = place?.cfi ?? lastTarget;
    if (place) emit(MovedEpub({ sourceId, place }));
  });

  const paintHighlight = (id: string, cfi: string) =>
    rendition.annotations.highlight(
      cfi,
      { id },
      // epub.js also calls this as a finger lands, which may be the start of a swipe.
      (event: Event) => {
        if (event.type === "click") emit(ClickedEpubHighlight({ sourceId, highlightId: id }));
      },
      HIGHLIGHT_CLASS,
    );
  const paintSearch = (cfi: string) =>
    rendition.annotations.highlight(cfi, {}, () => {}, SEARCH_HIGHLIGHT_CLASS);

  const syncHighlights = (highlights: readonly PaintedHighlight[]): void => {
    const wanted = new Map<string, string>();
    for (const { id, cfi } of highlights) if (!wanted.has(cfi)) wanted.set(cfi, id);
    for (const [cfi, id] of drawn) {
      if (wanted.get(cfi) === id) continue;
      rendition.annotations.remove(cfi, "highlight");
      drawn.delete(cfi);
    }
    for (const [cfi, id] of wanted) {
      if (drawn.has(cfi)) continue;
      paintHighlight(id, cfi);
      drawn.set(cfi, id);
    }
  };

  const setSearchHighlight = (cfi: string | null): void => {
    // epub.js would stack a second annotation on the passage already marked.
    if (cfi === searchCfi) return;
    if (searchCfi !== null) {
      rendition.annotations.remove(searchCfi, "highlight");
      // Removing by CFI takes the committed annotation with it when both sit
      // on the same passage, so that one is drawn again.
      const committed = drawn.get(searchCfi);
      if (committed !== undefined) paintHighlight(committed, searchCfi);
    }
    searchCfi = cfi;
    if (cfi !== null) paintSearch(cfi);
  };

  // Everything that moves text on the page funnels into one relayout: the
  // layout the reader wants is recorded here, and a pass applies whatever
  // differs from what is drawn, redisplays the reader's place, and counts the
  // pages again at exactly that layout. The redisplay is also what moves every
  // highlight: epub.js re-injects each registered annotation, from the reflowed
  // text's geometry, whenever it renders a view.
  let wantedSpread = spread;
  let wantedMargins = firstMargins;
  let wantedFontSize = fontSizePoints;
  let drawnLayout: EpubLayout | null = null;
  let redrawRequired = false;
  let measureSeq = 0;

  const countPages = async (layout: EpubLayout, superseded: () => boolean) => {
    const key = `${sourceId}:${Math.round(layout.width)}x${Math.round(layout.height)}:${layout.fontSize}:${layout.spread}:${layout.gap}`;
    const counted =
      getCachedEpubPagination(key) ?? (await measureEpubPagination(book, layout, superseded));
    if (counted === null || superseded()) return;
    pagination = counted;
    putCachedEpubPagination(key, counted);
    const place = placeNow();
    if (place) emit(RelaidOutEpub({ sourceId, place }));
  };

  /** Measurement is expensive, so a newer layout abandons the count in flight. */
  const recount = (layout: EpubLayout) => {
    const seq = ++measureSeq;
    void countPages(layout, () => destroyed || seq !== measureSeq).catch(() => {});
  };

  const relayout = makeLayoutQueue(async () => {
    // A layout change can also move the reader pane's width, and the real
    // workspace animates it: let Foldkit patch the DOM and the pane settle
    // before epub.js measures its stage.
    element.style.inset = `${MARGIN_ABOVE_PX[wantedMargins]}px 0`;
    await nextFrames();
    const pane = element.closest(".split-pane");
    if (pane) await Promise.allSettled(pane.getAnimations().map((animation) => animation.finished));
    if (!(await ready) || destroyed || !renditionState.manager) return;
    const next = {
      spread: wantedSpread,
      gap: gapOf(wantedMargins, element.clientWidth),
      fontSize: wantedFontSize,
      width: element.clientWidth,
      height: element.clientHeight,
    };
    if (next.width <= 0 || next.height <= 0) return;
    if (!redrawRequired && drawnLayout !== null && sameLayout(drawnLayout, next)) return;
    const target = focus ?? placeNow()?.cfi ?? lastTarget;
    renditionState.manager.settings.gap = next.gap;
    if (next.spread !== drawnLayout?.spread) rendition.spread(next.spread);
    // epub.js lays nothing out again at a size it has already seen.
    if (next.gap !== drawnLayout?.gap) delete renditionState.manager._stageSize;
    if (next.fontSize !== drawnLayout?.fontSize) fontSize.set(next.fontSize);
    rendition.resize(next.width, next.height);
    if (target) await display(target);
    // Committed only once the redisplay drew, so a failed pass is retried by the next request.
    drawnLayout = next;
    redrawRequired = false;
    recount(next);
  });
  const requestRelayout = () => void relayout().catch(() => {});

  // epub.js scrolls to a passage as soon as its section is drawn, but late
  // fonts and images then widen the section, and a scroll clamped to the
  // narrower one leaves the reader pages short of where it was sent.
  const keepFocusOnScreen = () => {
    const place = placeNow();
    if (destroyed || focus === null || !place?.cfi || !place.endCfi) return;
    if (!cfiIsVisible(focus, place.cfi, place.endCfi)) void display(focus).catch(() => {});
  };

  // A notification can already be queued when disconnect runs; the pass
  // checks `destroyed` before touching the dead rendition.
  const resizeObserver =
    typeof ResizeObserver === "function" ? new ResizeObserver(requestRelayout) : null;
  resizeObserver?.observe(element);
  // WebKit can discard a backgrounded page's rendering without resizing it.
  const stopResuming = onForegroundResume(() => {
    redrawRequired = true;
    requestRelayout();
  });

  return {
    book,
    async load(bytes: ArrayBuffer, initialCfi: string | null): Promise<string | null> {
      const loading = (async () => {
        // `Book.open()` only waits for package unpacking. `book.opened` also
        // waits for archived resource replacements, which must settle before
        // this session may render or destroy the Resources object they use.
        const unpacked = book.open(bytes, "binary");
        opening = Promise.all([unpacked, book.opened]);
        await opening;
        const metadata = await book.loaded.metadata.catch(() => null);
        const navigation = await book.loaded.navigation.catch(() => null);
        // Try the most specific target first: a body-matter landmark can fail to
        // resolve to a spine item, and a spine item can be missing from the
        // archive, so we end at the first explicitly linear spine item that loads
        // rather than trusting epub.js's version-dependent default target.
        const candidates = [
          linearSpineTarget(book, initialCfi),
          linearSpineTarget(book, navigation?.landmark?.("bodymatter")?.href),
          ...linearSpineTargets(book),
        ].filter((target) => target !== undefined);
        // epub.js keeps the blank view of a section that failed and calls it
        // displayed when asked again, so each section gets one attempt.
        const attempted = new Set<number>();
        for (const target of candidates) {
          const { index } = book.spine.get(target);
          if (attempted.has(index)) continue;
          attempted.add(index);
          try {
            await display(target);
            renditionState.manager?.on("resize", keepFocusOnScreen);
            lastTarget = placeNow()?.cfi ?? target;
            drawnLayout = {
              spread,
              gap: gapOf(firstMargins, element.clientWidth),
              fontSize: fontSizePoints,
              width: element.clientWidth,
              height: element.clientHeight,
            };
            recount(drawnLayout);
            if (!destroyed) selectionWatch = window.setInterval(watchBook, SELECTION_POLL_MS);
            return metadata?.title?.trim() || null;
          } catch {
            continue;
          }
        }
        throw new Error("No displayable section found in epub");
      })();
      // The caller of `load` reports the failure; `ready` only gates later commands.
      ready = loading.then(
        () => true,
        () => false,
      );
      return await loading;
    },
    place: placeNow,
    async turnPage(direction: "next" | "previous"): Promise<void> {
      // epub.js delegates to `manager.prev/next`; a queued command can outlive
      // the manager during a book switch even though the Rendition object is
      // still reachable.
      if (!(await ready) || destroyed || !renditionState.manager) return;
      focus = null;
      await (direction === "next" ? rendition.next() : rendition.prev());
    },
    async goTo(cfi: string): Promise<void> {
      const from = placeNow()?.cfi ?? lastTarget;
      const jumped = linearSpineTarget(book, cfi) ?? null;
      focus = jumped;
      try {
        await display(jumped ?? linearSpineTargets(book)[0]);
      } catch (error) {
        // The section left a blank page behind; put the reader back.
        if (!destroyed && focus === jumped) {
          focus = null;
          if (from) await display(from);
        }
        throw error;
      }
    },
    /** Pages are only counted within the section that holds them. */
    async goToPage(page: number): Promise<void> {
      if (!(await ready) || destroyed) return;
      const section = [...(pagination?.offsetByIndex ?? [])].findLast(
        ([, before]) => before < page,
      );
      if (section === undefined) return;
      const [index, before] = section;
      focus = null;
      await display(book.spine.get(index).href);
      const { manager } = renditionState;
      const turns = page - before - 1;
      if (destroyed || !manager || turns === 0) return;
      const { container, layout } = manager;
      // The section can still be growing to its full width, and a scroll past what
      // is there yet would stop short.
      for (let waits = 0; waits < 30 && container.scrollWidth <= layout.delta * turns; waits++) {
        await nextFrames();
      }
      manager.scrollBy(layout.delta * turns, 0, true);
      await renditionState.reportLocation();
    },
    chapters(): readonly Chapter[] {
      const entries = book.navigation.toc.flatMap((item) => [
        { ...item, depth: 0 },
        ...(item.subitems ?? []).map((child) => ({ ...child, depth: 1 })),
      ]);
      return entries.flatMap(({ href, label, depth }) => {
        const section = linearSpineTarget(book, href) && book.spine.get(href);
        if (!section) return [];
        // Only a chapter that opens its section is known to start on its first page.
        const before = href.includes("#")
          ? undefined
          : pagination?.offsetByIndex.get(section.index);
        return {
          title: label.trim(),
          depth,
          page: before === undefined ? null : before + 1,
          anchor: { kind: "epub-cfi", value: href },
        };
      });
    },
    setFontSize(points: number): Promise<void> {
      wantedFontSize = points;
      return relayout();
    },
    setColors(next: EpubColors): void {
      applyEpubTheme(rendition, next);
    },
    clearSelection(): void {
      for (const content of displayedContents(rendition)) {
        content.window.getSelection()?.removeAllRanges();
      }
    },
    syncHighlights,
    setSearchHighlight,
    setLayout(next: PdfPageLayout, margins: Margins): Promise<void> {
      wantedSpread = spreadOf(next);
      wantedMargins = margins;
      return relayout();
    },
    destroy(): void {
      destroyed = true;
      clearInterval(selectionWatch);
      stopResuming();
      fontSize.destroy();
      resizeObserver?.disconnect();
      // The replacement Mount may acquire before epub.js is safe to destroy.
      // Release the old session's visible DOM immediately so two renditions
      // can never share the reader while its handles finish asynchronously.
      element.remove();
      // Neither half of epub.js can be torn down while the book is still
      // opening.
      //
      // `renderTo` queues `start` behind `book.opened`, and `Rendition.destroy`
      // drops the very book reference that queued task goes on to read. It
      // throws inside the library's own queue, where no caller can catch it,
      // and the reader is left on an empty frame. `Book.destroy` drops the
      // deferred `loading` map the display-options fetch resolves against,
      // which fails the same way.
      //
      // So both wait for the open to settle, and for the start it unblocks to
      // have run. A session torn down before it ever opened has nothing in
      // flight to wait for; one whose open failed never starts at all, so
      // waiting on `started` there would wait for ever.
      if (opening === null) {
        rendition.destroy();
        book.destroy();
        return;
      }
      void opening
        .then(
          () => rendition.started.catch(() => {}),
          () => {},
        )
        .then(() => {
          rendition.destroy();
          book.destroy();
        });
    },
  };
}

type EpubSession = ReturnType<typeof openEpub>;

// Left to `tryPromise`'s own wrapper the reader would be told "An error occurred
// in Effect.tryPromise", which says nothing about the book that would not open.
const attempt = <Value>(run: () => Promise<Value>) =>
  Effect.tryPromise({ try: run, catch: (cause) => cause });

/** The Mount owns the open book; the other members act on whichever is open. */
export function makeEpubMount(
  loadSource: (sourceId: string, groupRef: string) => Promise<ArrayBuffer>,
) {
  const live = makeLiveSlot<EpubSession>();

  const onLiveSession = (use: (session: EpubSession) => Promise<void>) =>
    Effect.suspend(() => {
      const session = live.get();
      return session === null ? Effect.void : attempt(() => use(session));
    });
  const withLiveSession = (use: (session: EpubSession) => void) =>
    Effect.sync(() => {
      const session = live.get();
      if (session !== null) use(session);
    });

  const EpubSource = Mount.defineStream(
    "EpubSource",
    OpenEpub.fields,
    ...EpubMountMessage.members,
  )(
    (args) => (element) =>
      Stream.callback<EpubMountMessage>((queue) => {
        const { sourceId, groupRef, initialCfi } = args;
        const emit = (message: EpubMountMessage) => void Queue.offerUnsafe(queue, message);
        return Effect.gen(function* () {
          // The book and epub.js download side by side.
          const bytes = loadSource(sourceId, groupRef);
          void bytes.catch(() => {});
          const { default: createBook } = yield* attempt(() => import("epubjs"));
          const session = yield* live.acquire(
            Effect.sync(() => openEpub(createBook, element, args, emit)),
            (opened) => opened.destroy(),
          );
          const title = yield* attempt(async () => session.load(await bytes, initialCfi));
          emit(OpenedEpub({ sourceId, title, place: session.place() }));
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => emit(FailedEpubLoad({ sourceId, message: failureMessage(error) }))),
          ),
          // The element's unmount, not the end of loading, closes the book.
          Effect.andThen(Effect.never),
        );
      }),
  );

  return {
    Mount: EpubSource,
    search: (query: string) =>
      Effect.suspend(() => {
        const session = live.get();
        return session === null ? Effect.succeed([]) : searchEpub(session.book, query);
      }),
    turnPage: (direction: "next" | "previous") =>
      onLiveSession((session) => session.turnPage(direction)),
    goTo: (anchor: HighlightAnchor) =>
      anchor.kind === "epub-cfi"
        ? onLiveSession((session) => session.goTo(anchor.value))
        : Effect.void,
    goToPage: (page: number) => onLiveSession((session) => session.goToPage(page)),
    chapters: Effect.sync(() => live.get()?.chapters() ?? []),
    setFontSize: (points: number) => onLiveSession((session) => session.setFontSize(points)),
    setLayout: (layout: PdfPageLayout, margins: Margins) =>
      onLiveSession((session) => session.setLayout(layout, margins)),
    setColors: (colors: EpubColors) => withLiveSession((session) => session.setColors(colors)),
    dismissSelection: withLiveSession((session) => session.clearSelection()),
    syncHighlights: (highlights: readonly { id: string; anchor: HighlightAnchor }[]) =>
      withLiveSession((session) =>
        session.syncHighlights(
          highlights.flatMap(({ id, anchor }) =>
            anchor.kind === "epub-cfi" ? [{ id, cfi: anchor.value }] : [],
          ),
        ),
      ),
    setSearchHighlight: (match: SearchMatch | null) =>
      withLiveSession((session) =>
        session.setSearchHighlight(match?.anchor.kind === "epub-cfi" ? match.anchor.value : null),
      ),
  };
}
