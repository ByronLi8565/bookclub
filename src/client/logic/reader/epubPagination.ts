import { Contents, type Book, type Layout, type Rendition } from "epubjs";
import { makeEpubFontSize } from "./epubFontSize.ts";
import { measureOnlyShownText } from "./epubTextWidth.ts";

/** The book measured as arrow-key presses to the end. `offsetByIndex` maps a
 *  spine index to the number of presses that precede that section. */
export interface EpubPagination {
  total: number;
  divisor: number;
  offsetByIndex: Map<number, number>;
}

/** Everything that decides where text falls on the page. */
export interface EpubLayout {
  readonly spread: string;
  readonly gap: number;
  readonly fontSize: number;
  readonly width: number;
  readonly height: number;
}

/** Where the reader sits in the renderer's own terms, before it becomes a
 *  press count. */
interface EpubPlacement {
  spineIndex: number;
  page: number;
}

/** The parts of a hidden Rendition the measurement drives directly. */
interface ProbeInternals {
  readonly q: { tick: (callback: () => void) => void; enqueue(task: () => void): Promise<void> };
  readonly started: Promise<void>;
  readonly manager?: { readonly layout?: { readonly props?: { readonly divisor?: number } } };
  readonly hooks: {
    readonly content: {
      readonly hooks: ((...args: unknown[]) => unknown)[];
      trigger(...args: unknown[]): Promise<unknown>;
    };
  };
  readonly _layout: Layout & {
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly columnWidth: number;
    readonly gap: number;
    readonly pageWidth: number;
    readonly divisor: number;
    format(contents: Contents): void;
    count(totalLength: number): { pages: number };
  };
}

/** The members of an epub.js Contents the measurement writes through. */
interface WritableContents {
  width(width: number): number;
  height(height: number): number;
  css(property: string, value?: string, priority?: boolean): string;
  addStylesheetRules(rules: ImageRules): void;
}

type ImageRules = Readonly<Record<"img" | "svg", Readonly<Record<string, string>>>>;

function writableContents(contents: unknown): WritableContents {
  // SAFETY: epub.js Contents defines all of these; its declaration omits or narrows them.
  return contents as WritableContents;
}

/** The probe Rendition's internals, from the Rendition itself. */
function internalsOf(rendition: unknown): ProbeInternals {
  // SAFETY: every epub.js Rendition carries these members; its published types omit them.
  return rendition as ProbeInternals;
}

interface SpineSection {
  readonly index: number;
  readonly href: string;
  readonly linear?: string;
  readonly contents?: unknown;
  readonly cfiBase: string;
  render(request: unknown): Promise<string>;
  unload(): void;
}

type CountSection = (section: SpineSection) => Promise<{ pages: number; divisor: number }>;

/** The layout the reader would see reproduced reliably here, or a reason not to. */
class NotReproduced extends Error {}

function loadInto(frame: HTMLIFrameElement, html: string): Promise<Document> {
  return new Promise((resolve, reject) => {
    frame.addEventListener(
      "load",
      () => {
        const document = frame.contentDocument;
        if (document?.body) resolve(document);
        else reject(new Error("section did not load"));
      },
      { once: true },
    );
    frame.srcdoc = html;
  });
}

/**
 * Formats a section's document the way epub.js formats a paginated view, and
 * returns its width as `expand` would leave it.
 *
 * epub.js lays the section out many times on the way to that number: `format`
 * reads back every size and style it has just written, `adjustImages` reads
 * the body's laid-out height, and only then is the text measured. Each read
 * after a write forces a layout, and every one of them returns a value this
 * function already knows, so here the styles are written and the text is
 * measured once.
 */
async function laidOutWidth(
  contents: Contents,
  layout: ProbeInternals["_layout"],
  applyHooks: (contents: Contents) => Promise<unknown>,
): Promise<number> {
  // SAFETY: epub.js reads the current mode when called without one; its declaration requires one.
  const writingMode = (contents.writingMode as (mode?: string) => string).call(contents);
  if (writingMode.startsWith("vertical")) {
    throw new NotReproduced("vertical writing paginates by height");
  }
  const body = contents.document.body;
  const sized = writableContents(contents);
  sized.css = (property, value, priority) => {
    if (value) body.style.setProperty(property, value, priority ? "important" : "");
    else body.style.removeProperty(property);
    return value ?? "";
  };
  sized.width = (width) => {
    body.style.width = `${width}px`;
    return width;
  };
  sized.height = (height) => {
    body.style.height = `${height}px`;
    return height;
  };
  layout.format(contents);

  // `adjustImages`, without its layout: the body is border-box at the layout's
  // height, padded 20px above and below and half the gap either side.
  const horizontalPadding = layout.gap;
  const imageHeight = (layout.height - 40) * 0.95;
  const imageWidth = `${layout.columnWidth - horizontalPadding}px!important`;
  sized.addStylesheetRules({
    img: {
      "max-width": imageWidth,
      "max-height": `${imageHeight}px!important`,
      "object-fit": "contain",
      "page-break-inside": "avoid",
      "break-inside": "avoid",
      "box-sizing": "border-box",
    },
    svg: {
      "max-width": imageWidth,
      "max-height": `${imageHeight}px!important`,
      "page-break-inside": "avoid",
      "break-inside": "avoid",
    },
  });
  await applyHooks(contents);

  let width = contents.textWidth();
  if (width % layout.pageWidth > 0) width = Math.ceil(width / layout.pageWidth) * layout.pageWidth;
  // The default view manager forces an even count of pages across a spread.
  if (layout.divisor > 1 && (width / layout.pageWidth) % 2 > 0) width += layout.pageWidth;
  return width;
}

/** Formats every section in one reused frame, with the hooks the reader's own
 *  Rendition runs (themes, text size), and lays each out once. */
async function countByFormatting(
  host: HTMLElement,
  book: Book,
  rendition: Rendition,
): Promise<CountSection> {
  const probe = internalsOf(rendition);
  // `laidOutWidth` writes the image rule itself, without the layout this reads.
  // Found by name, which minifiers keep for methods; if it ever is not found,
  // the book is measured the slow way rather than with images sized twice.
  const hooks = probe.hooks.content.hooks;
  const adjustImages = hooks.findIndex((hook) => hook.name === "bound adjustImages");
  await probe.started;
  // Attaching is queued behind start; once it runs, the layout is calculated.
  await probe.q.enqueue(() => {});
  const { _layout: layout } = probe;
  if (adjustImages < 0 || layout.name !== "reflowable") {
    throw new NotReproduced(`${layout.name} layout`);
  }
  hooks.splice(adjustImages, 1);
  // Built as epub.js builds a section's frame, at the size its view settles on.
  const frame = document.createElement("iframe");
  frame.setAttribute("scrolling", "no");
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.style.cssText = `overflow:hidden;border:none;visibility:hidden;width:${host.style.width};height:${host.style.height};`;
  host.appendChild(frame);
  const request = book.load.bind(book);
  return async (section) => {
    const wasLoaded = section.contents !== undefined;
    const loaded = await loadInto(frame, await section.render(request));
    // The reader's own Rendition may be showing this section; leave it as found.
    if (!wasLoaded) section.unload();
    const contents = new Contents(loaded, loaded.body, section.cfiBase, section.index);
    try {
      const laidOut = await laidOutWidth(contents, layout, (formatted) =>
        probe.hooks.content.trigger(formatted, rendition),
      );
      return { pages: layout.count(laidOut).pages, divisor: layout.divisor };
    } finally {
      contents.destroy();
    }
  };
}

/** Displays every section and asks epub.js where it is: slow, since epub.js
 *  lays each one out several times on the way, but right for any book. */
const countByDisplaying =
  (rendition: Rendition): CountSection =>
  async ({ href }) => {
    await rendition.display(href);
    const location: unknown = rendition.currentLocation();
    // SAFETY: epub.js currentLocation uses this documented location shape when a section is displayed.
    const shown = location as { start?: { displayed?: { total?: number } } } | undefined;
    return {
      pages: shown?.start?.displayed?.total ?? 1,
      divisor: internalsOf(rendition).manager?.layout?.props?.divisor ?? 1,
    };
  };

/**
 * Counts the page turns (arrow presses) in the whole book at one layout, in a
 * hidden Rendition over the book already open. One press turns a whole spread,
 * whose pages are the `divisor`. Null when cancelled.
 */
export async function measureEpubPagination(
  book: Book,
  { width, height, spread, gap, fontSize: points }: EpubLayout,
  isCancelled: () => boolean,
): Promise<EpubPagination | null> {
  if (width <= 0 || height <= 0) return null;
  const bookSpine: unknown = book.spine;
  // SAFETY: epub.js populates spineItems after the book has opened, but its published type omits it.
  const { spineItems } = bookSpine as { spineItems: SpineSection[] };

  const measure = async (
    counterFor: (host: HTMLElement, rendition: Rendition) => CountSection | Promise<CountSection>,
  ): Promise<EpubPagination | null> => {
    const host = document.createElement("div");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = `position:absolute;left:-99999px;top:0;width:${width}px;height:${height}px;visibility:hidden;pointer-events:none;`;
    document.body.appendChild(host);
    // SAFETY: epub.js hands every setting to its manager, which reads `gap`; its declaration omits it.
    const rendition = book.renderTo(host, {
      width,
      height,
      spread,
      gap,
      flow: "paginated",
    } as Parameters<Book["renderTo"]>[1]);
    // Its queue otherwise waits a frame between tasks.
    internalsOf(rendition).q.tick = queueMicrotask;
    const fontSize = makeEpubFontSize(rendition, points);
    rendition.hooks.content.register(measureOnlyShownText);
    try {
      const count = await counterFor(host, rendition);
      const offsetByIndex = new Map<number, number>();
      let total = 0;
      let divisor = 1;
      for (const section of spineItems) {
        if (isCancelled()) return null;
        offsetByIndex.set(section.index, total);
        if (section.linear === "no") continue;
        const counted = await count(section);
        divisor = counted.divisor;
        total += Math.max(1, Math.ceil(counted.pages / divisor));
      }
      return isCancelled() ? null : { total, divisor, offsetByIndex };
    } finally {
      fontSize.destroy();
      rendition.destroy();
      host.remove();
    }
  };

  try {
    return await measure((host, rendition) => countByFormatting(host, book, rendition));
  } catch (error) {
    if (!(error instanceof NotReproduced)) throw error;
    return await measure((_host, rendition) => countByDisplaying(rendition));
  }
}

/** Turn a raw placement into a press count. Before pagination lands the count
 *  is zero, which readers show as "no page count yet" rather than page one. */
export function epubPageCount(pagination: EpubPagination | null, placement: EpubPlacement) {
  if (!pagination || pagination.total <= 0) return { page: 0, total: 0, percentage: 0 };
  const before = pagination.offsetByIndex.get(placement.spineIndex) ?? 0;
  const within = Math.max(1, Math.ceil(placement.page / pagination.divisor));
  const page = Math.min(pagination.total, before + within);
  return { page, total: pagination.total, percentage: page / pagination.total };
}
