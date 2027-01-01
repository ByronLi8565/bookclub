import { clamp } from "../../../shared/format.ts";
import type { HighlightAnchor, QuoteSelector } from "../../../shared/types/notes.ts";
import { needsBoundarySpace } from "../text.ts";

const WORD = /[\p{L}\p{N}_'’-]/u;

export function expandToWordBoundaries(range: Range): Range {
  const r = range.cloneRange();

  const { startContainer: sc } = r;
  if (sc.nodeType === Node.TEXT_NODE) {
    const text = sc.textContent ?? "";
    let start = r.startOffset;
    if (WORD.test(text.charAt(start))) {
      while (start > 0 && WORD.test(text.charAt(start - 1))) start--;
    }
    r.setStart(sc, start);
  }

  const { endContainer: ec } = r;
  if (ec.nodeType === Node.TEXT_NODE) {
    const text = ec.textContent ?? "";
    let end = r.endOffset;
    if (WORD.test(text.charAt(end - 1))) {
      while (end < text.length && WORD.test(text.charAt(end))) end++;
    }
    r.setEnd(ec, end);
  }

  return r;
}

const POPUP_HEIGHT_PX = 44;
const POPUP_GAP_PX = 8;

/** Where a selection's actions go: their middle, and their top edge. Above the
 *  selection they leave the line read next in sight, but a finger's own selection
 *  menu is there already. */
export function popupPoint(rect: DOMRect, frame?: DOMRect) {
  const vv = window.visualViewport;
  const ox = vv?.offsetLeft ?? 0;
  const oy = vv?.offsetTop ?? 0;
  const m = 48;
  const x = (frame?.left ?? 0) + rect.left + rect.width / 2;
  const top = (frame?.top ?? 0) + rect.top;
  const above = top - POPUP_GAP_PX - POPUP_HEIGHT_PX;
  const touch = window.matchMedia?.("(pointer: coarse)").matches ?? false;
  const y = touch || above < oy + m ? top + rect.height + POPUP_GAP_PX : above;
  return {
    x: clamp(x, ox + m, ox + (vv?.width ?? window.innerWidth) - m),
    y: clamp(y, oy + m, oy + (vv?.height ?? window.innerHeight) - m),
  };
}

const CONTEXT = 32;

function rangeText(range: Range): string {
  const root = range.commonAncestorContainer;
  if (root.nodeType === root.TEXT_NODE) {
    return (root.textContent ?? "").slice(range.startOffset, range.endOffset);
  }

  const walker = range.startContainer.ownerDocument!.createTreeWalker(root);
  let text = "";
  let lineEnded = false;

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    if (node.nodeType !== node.TEXT_NODE) {
      lineEnded ||= node.nodeName === "BR" || node.nodeName === "DIV";
      continue;
    }

    let str = node.textContent ?? "";
    if (node === range.startContainer) str = str.slice(range.startOffset);
    if (node === range.endContainer) str = str.slice(0, range.endOffset);
    if (str.length === 0) continue;

    if (lineEnded && needsBoundarySpace(text, str)) text += " ";
    text += str;
    lineEnded = false;
  }

  return text;
}

/** Surrounding text lets a highlight be found again after reflow. PDF spans
 * need spaces inserted where a line ends: within one, PDF.js has put them in, and
 * runs without any are one word whose letters change size, as small capitals do. */
export function quoteForRange(range: Range, kind: HighlightAnchor["kind"]): QuoteSelector {
  const text = kind === "pdf-text" ? rangeText : (value: Range) => value.toString();
  const doc = range.startContainer.ownerDocument;
  const root = doc?.body;
  if (!root) {
    return { type: "TextQuoteSelector", exact: text(range), prefix: "", suffix: "" };
  }

  const before = doc.createRange();
  before.setStart(root, 0);
  before.setEnd(range.startContainer, range.startOffset);

  const after = doc.createRange();
  after.setStart(range.endContainer, range.endOffset);
  after.setEnd(root, root.childNodes.length);

  return {
    type: "TextQuoteSelector",
    exact: text(range),
    prefix: text(before).slice(-CONTEXT),
    suffix: text(after).slice(0, CONTEXT),
  };
}

export interface SearchMatch {
  anchor: HighlightAnchor;
  excerpt: string;
  /** PDF search keeps text offsets until the destination page's real text
   * layer exists. The mount then derives rectangles through the same DOM Range
   * path used by selections and note highlights. */
  pdfRange?: {
    page: number;
    startNode: number;
    startOffset: number;
    endNode: number;
    endOffset: number;
  };
}

function rangeFromOffsets(root: Node, start: number, end: number): Range | null {
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = root.ownerDocument!.createRange();
  let offset = 0;
  let startSet = false;
  let node = walker.nextNode();

  while (node) {
    const len = node.textContent?.length ?? 0;
    if (!startSet && offset + len > start) {
      range.setStart(node, start - offset);
      startSet = true;
    }
    if (startSet && offset + len >= end) {
      range.setEnd(node, end - offset);
      return range;
    }
    offset += len;
    node = walker.nextNode();
  }
  return null;
}

const EXCERPT = 40;

export interface TextMatch {
  start: number;
  excerpt: string;
}

// "İ" is the one character whose lowercase is longer than itself, which would
// shift every offset after it away from the original text.
const foldCase = (text: string): string => text.replaceAll("İ", "i").toLowerCase();

export function scanText(text: string, query: string): TextMatch[] {
  if (query === "") return [];
  const haystack = foldCase(text);
  const needle = foldCase(query);

  const matches: TextMatch[] = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    const end = at + query.length;
    const excerpt = `${text.slice(Math.max(0, at - EXCERPT), end + EXCERPT)}`
      .replaceAll(/\s+/gu, " ")
      .trim();
    matches.push({ start: at, excerpt });
    from = end;
  }
  return matches;
}

export function findAllRanges(doc: Document, query: string): { range: Range; excerpt: string }[] {
  const root = doc.body;
  if (!root) return [];
  const text = root.textContent ?? "";
  return scanText(text, query).flatMap(({ start, excerpt }) => {
    const range = rangeFromOffsets(root, start, start + query.length);
    return range ? [{ range, excerpt }] : [];
  });
}
