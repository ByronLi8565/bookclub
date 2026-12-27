import { Contents, type Book, type Layout } from "epubjs";
import { makeEpubFontSize } from "./epubFontSize.ts";

/** The book measured as arrow-key presses to the end. `offsetByIndex` maps a
 *  spine index to the number of presses that precede that section. */
export interface EpubPagination {
  total: number;
  divisor: number;
  offsetByIndex: Map<number, number>;
}

/** Where the reader sits in the renderer's own terms, before it becomes a
 *  press count. */
interface EpubPlacement {
  spineIndex: number;
  page: number;
}

export interface EpubPageCount {
  page: number;
  total: number;
  percentage: number;
}

/** The parts of a hidden Rendition the measurement drives directly. */
interface ProbeInternals {
  readonly q: { tick: (callback: () => void) => void; enqueue(task: () => void): Promise<void> };
  readonly started: Promise<void>;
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
  readonly linear?: string;
  readonly contents?: unknown;
  readonly cfiBase: string;
  render(request: unknown): Promise<string>;
  unload(): void;
}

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

/**
 * Count the page-turns (arrow presses) for the whole book at a given viewport
 * and zoom. One press advances by `layout.delta`; with a 2-up spread `divisor`
 * is 2.
 *
 * A hidden Rendition over the *same* already-parsed book supplies the layout
 * and the content hooks the reader's own Rendition runs (themes, text size),
 * and each section is formatted in one reused frame. Renderer-independent in
 * the sense that matters here: it needs an open epub.js Book but not the
 * reader's own rendition.
 */
export async function measureEpubPagination(
  book: Book,
  width: number,
  height: number,
  fontSizePoints: number,
  spread: string,
  isCancelled: () => boolean,
): Promise<EpubPagination | null> {
  if (width <= 0 || height <= 0) return null;

  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = `position:absolute;left:-99999px;top:0;width:${width}px;height:${height}px;visibility:hidden;pointer-events:none;`;
  document.body.appendChild(host);

  const rendition = book.renderTo(host, { width, height, spread, flow: "paginated" });
  const probe = internalsOf(rendition);
  probe.q.tick = queueMicrotask;
  // `laidOutWidth` writes the image rule itself, without the layout this reads.
  // Found by name, which minifiers keep for methods; if it ever is not found,
  // the book is measured the slow way rather than with images sized twice.
  const hooks = probe.hooks.content.hooks;
  const adjustImages = hooks.findIndex((hook) => hook.name === "bound adjustImages");
  if (adjustImages >= 0) hooks.splice(adjustImages, 1);
  const fontSize = makeEpubFontSize(rendition, fontSizePoints);
  // Built as epub.js builds a section's frame, at the size its view settles on.
  const frame = document.createElement("iframe");
  frame.setAttribute("scrolling", "no");
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.style.cssText = `overflow:hidden;border:none;visibility:hidden;width:${width}px;height:${height}px;`;
  host.appendChild(frame);
  const request = book.load.bind(book);
  try {
    await probe.started;
    // Attaching is queued behind start; once it runs, the layout is calculated.
    await probe.q.enqueue(() => {});
    const { _layout: layout } = probe;
    if (adjustImages < 0 || layout.name !== "reflowable") {
      throw new NotReproduced(`${layout.name} layout`);
    }
    const bookSpine: unknown = book.spine;
    // SAFETY: epub.js populates spineItems after the book has opened, but its published type omits it.
    const items = (bookSpine as { spineItems: SpineSection[] }).spineItems;

    const offsetByIndex = new Map<number, number>();
    let total = 0;
    for (const section of items) {
      if (isCancelled()) return null;
      offsetByIndex.set(section.index, total);
      if (section.linear === "no") continue;
      const wasLoaded = section.contents !== undefined;
      const document = await loadInto(frame, await section.render(request));
      // The reader's own Rendition may be showing this section; leave it as found.
      if (!wasLoaded) section.unload();
      if (isCancelled()) return null;
      const contents = new Contents(document, document.body, section.cfiBase, section.index);
      try {
        const laidOut = await laidOutWidth(contents, layout, (formatted) =>
          probe.hooks.content.trigger(formatted, rendition),
        );
        total += Math.max(1, Math.ceil(layout.count(laidOut).pages / layout.divisor));
      } finally {
        contents.destroy();
      }
    }
    return { total, divisor: layout.divisor, offsetByIndex };
  } catch (error) {
    if (!(error instanceof NotReproduced)) throw error;
    return await measureByDisplaying(book, width, height, fontSizePoints, spread, isCancelled);
  } finally {
    fontSize.destroy();
    rendition.destroy();
    host.remove();
  }
}

/**
 * Counts by displaying every section in a hidden Rendition and asking it where
 * it is: slow, since epub.js lays each section out several times on the way,
 * but right for any book. Kept for the layouts `measureEpubPagination` does not
 * reproduce.
 */
async function measureByDisplaying(
  book: Book,
  width: number,
  height: number,
  fontSizePoints: number,
  spread: string,
  isCancelled: () => boolean,
): Promise<EpubPagination | null> {
  if (width <= 0 || height <= 0) return null;

  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = `position:absolute;left:-99999px;top:0;width:${width}px;height:${height}px;visibility:hidden;pointer-events:none;`;
  document.body.appendChild(host);

  const probe = book.renderTo(host, { width, height, spread, flow: "paginated" });
  // Its queue otherwise waits a frame between tasks.
  internalsOf(probe).q.tick = queueMicrotask;
  const fontSize = makeEpubFontSize(probe, fontSizePoints);
  try {
    const bookSpine: unknown = book.spine;
    // SAFETY: epub.js populates spineItems after the book has opened, but its published type omits it.
    const items = (bookSpine as { spineItems: { index: number; href: string; linear?: string }[] })
      .spineItems;

    const offsetByIndex = new Map<number, number>();
    let total = 0;
    let divisor = 1;
    for (const item of items) {
      if (isCancelled()) return null;
      offsetByIndex.set(item.index, total);
      if (item.linear === "no") continue;
      await probe.display(item.href);
      if (isCancelled()) return null;
      const currentLocation: unknown = probe.currentLocation();
      // SAFETY: epub.js currentLocation uses this documented location shape when a section is displayed.
      const loc = currentLocation as { start?: { displayed?: { total?: number } } } | undefined;
      const renditionProbe: unknown = probe;
      // SAFETY: epub.js stores the active layout divisor on its internal rendition manager.
      const props = (renditionProbe as { manager?: { layout?: { props?: { divisor?: number } } } })
        .manager?.layout?.props;
      if (props?.divisor) divisor = props.divisor;
      const pages = loc?.start?.displayed?.total ?? 1;
      total += Math.max(1, Math.ceil(pages / divisor));
    }
    return { total, divisor, offsetByIndex };
  } finally {
    fontSize.destroy();
    probe.destroy();
    host.remove();
  }
}

/** Turn a raw placement into a press count. Before pagination lands the count
 *  is zero, which readers show as "no page count yet" rather than page one. */
export function epubPageCount(
  pagination: EpubPagination | null,
  placement: EpubPlacement,
): EpubPageCount {
  if (!pagination || pagination.total <= 0) return { page: 0, total: 0, percentage: 0 };
  const before = pagination.offsetByIndex.get(placement.spineIndex) ?? 0;
  const within = Math.max(1, Math.ceil(placement.page / pagination.divisor));
  const page = Math.min(pagination.total, before + within);
  return { page, total: pagination.total, percentage: page / pagination.total };
}
