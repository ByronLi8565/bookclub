import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { needsBoundarySpace } from "../text.ts";
import type { TextLayerBuilder } from "pdfjs-dist/web/pdf_viewer.mjs";
import {
  healthOk,
  healthWarn,
  type SourceCapabilities,
  type SourceHealthIssue,
} from "../../../shared/types/sourceHealth.ts";
import type { InspectionProgress, SourceInspectionResult, SourceMetadata } from "./checkHealth.ts";
import { inspectionErrorDetail, unreadable } from "./inspectionError.ts";

import { loadPdfRuntime } from "./pdfRuntime.ts";

export type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";

const TEXT_CAPABILITIES: SourceCapabilities = {
  selectableText: true,
  textAnchors: true,
  rectAnchors: true,
  pageNavigation: true,
};

const LARGE_FILE_BYTES = 50 * 1024 * 1024;
const LOW_COVERAGE = 0.8;
const BAD_ENCODING = 0.02;
const PDFJS_WASM_URL = new URL("/pdfjs-wasm/", globalThis.location?.href ?? import.meta.url).href;

interface PdfInfo {
  Title?: string;
  Author?: string;
}

/** Start fetching the parser while the source bytes are still loading. */
export async function preparePdfRuntime(): Promise<void> {
  await loadPdfRuntime();
}

export async function loadTextLayerBuilderCtor(): Promise<typeof TextLayerBuilder> {
  return (await loadPdfRuntime()).viewer.TextLayerBuilder;
}

function isPasswordException(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    // SAFETY: pdf.js rejections expose their error class through the optional name field.
    (error as { name?: string }).name === "PasswordException"
  );
}

export interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

export async function loadPdf(data: ArrayBuffer): Promise<PDFDocumentProxy> {
  const { lib, worker } = await loadPdfRuntime();
  return lib.getDocument({ data, worker, wasmUrl: PDFJS_WASM_URL }).promise;
}

async function pageTextItems(page: PDFPageProxy): Promise<PdfTextItem[]> {
  const content = await page.getTextContent();
  return content.items.flatMap((item) =>
    "str" in item
      ? [{ str: item.str, transform: item.transform, width: item.width, height: item.height }]
      : [],
  );
}

function joinPdfTextItems(items: PdfTextItem[]) {
  const starts: number[] = [];
  let text = "";
  for (const item of items) {
    if (needsBoundarySpace(text, item.str)) text += " ";
    starts.push(text.length);
    text += item.str;
  }
  return { text, starts };
}

export interface PageTextRun {
  str: string;
  start: number; // char offset within the page's concatenated text
  textLayerIndex: number | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PageGeometry {
  text: string;
  runs: PageTextRun[];
}

function textItemRect(item: PdfTextItem, viewport: ReturnType<PDFPageProxy["getViewport"]>) {
  const [textX, textY, upX, upY, baselineX, baselineY] = item.transform;
  const textLength = Math.hypot(textX, textY) || 1;
  const upLength = Math.hypot(upX, upY) || 1;
  const height = item.height || upLength;
  const advanceX = (textX / textLength) * item.width;
  const advanceY = (textY / textLength) * item.width;
  const heightX = (upX / upLength) * height;
  const heightY = (upY / upLength) * height;
  const corners = [
    viewport.convertToViewportPoint(baselineX, baselineY),
    viewport.convertToViewportPoint(baselineX + advanceX, baselineY + advanceY),
    viewport.convertToViewportPoint(baselineX + heightX, baselineY + heightY),
    viewport.convertToViewportPoint(baselineX + advanceX + heightX, baselineY + advanceY + heightY),
  ];
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const right = Math.max(...xs);
  const bottom = Math.max(...ys);
  return {
    x: left / viewport.width,
    y: top / viewport.height,
    width: (right - left) / viewport.width,
    height: (bottom - top) / viewport.height,
  };
}

export async function pageGeometry(page: PDFPageProxy): Promise<PageGeometry> {
  const viewport = page.getViewport({ scale: 1 });
  const items = await pageTextItems(page);
  const joined = joinPdfTextItems(items);
  const runs: PageTextRun[] = [];
  let textLayerIndex = 0;
  for (const [index, item] of items.entries()) {
    runs.push({
      str: item.str,
      start: joined.starts[index],
      textLayerIndex: item.str === "" ? null : textLayerIndex++,
      ...textItemRect(item, viewport),
    });
  }
  return { text: joined.text, runs };
}

async function renderPageThumbnail(page: PDFPageProxy, maxWidth = 240): Promise<string | null> {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(1, maxWidth / base.width);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const context = canvas.getContext("2d");
  if (!context) return null;
  await page.render({ canvas, canvasContext: context, viewport }).promise;
  return canvas.toDataURL("image/jpeg", 0.8);
}

export async function inspectPdf(
  file: File,
  onProgress?: InspectionProgress,
): Promise<SourceInspectionResult> {
  const data = await file.arrayBuffer();
  await preparePdfRuntime();
  let doc;
  try {
    doc = await loadPdf(data);
  } catch (error) {
    return isPasswordException(error)
      ? unreadable("encrypted", "This PDF is password-protected.")
      : unreadable(
          "parse_failed",
          `This PDF could not be opened. ${inspectionErrorDetail(error) || "It may be damaged or incomplete."}`,
        );
  }

  try {
    const meta = await doc.getMetadata().catch(() => null);
    // SAFETY: pdf.js metadata info is the PdfInfo dictionary declared by this module.
    const info = meta?.info as PdfInfo | undefined;
    const cover = await doc
      .getPage(1)
      .then((page) => renderPageThumbnail(page))
      .catch(() => null);
    const metadata: SourceMetadata = {
      title: info?.Title?.trim() || null,
      author: info?.Author?.trim() || null,
      wordCount: null,
      cover,
    };
    const numPages = doc.numPages;

    let inspectedPages = 0;
    const pageStats = await Promise.all(
      Array.from({ length: numPages }, async (_, index) => {
        let page: PDFPageProxy | undefined;
        try {
          page = await doc.getPage(index + 1);
          const items = await pageTextItems(page);
          const text = items.map((i) => i.str).join(" ");
          const trimmed = text.trim();
          return {
            hasText: trimmed !== "",
            hasGeometry: items.some((i) => i.width > 0 || i.height > 0),
            chars: text.length,
            words: trimmed === "" ? 0 : trimmed.split(/\s+/u).length,
            replacementChars: (text.match(/\uFFFD/gu) ?? []).length,
          };
        } catch (error) {
          throw new Error(
            `Text inspection failed on PDF page ${index + 1}: ${inspectionErrorDetail(error) || "unknown reader error"}`,
            { cause: error },
          );
        } finally {
          page?.cleanup();
          inspectedPages++;
          onProgress?.(inspectedPages / numPages);
        }
      }),
    );

    const sum = (count: (page: (typeof pageStats)[number]) => number) =>
      pageStats.reduce((total, page) => total + count(page), 0);
    const pagesWithText = sum((page) => Number(page.hasText));
    const totalChars = sum((page) => page.chars);
    const replacementChars = sum((page) => page.replacementChars);
    metadata.wordCount = sum((page) => page.words);

    if (pagesWithText === 0)
      return unreadable(
        "no_text_layer",
        "This PDF has no selectable text (it looks scanned).",
        metadata,
      );
    if (!pageStats.some((page) => page.hasGeometry))
      return unreadable(
        "anchor_capture_failed",
        "Text in this PDF has no position data.",
        metadata,
      );

    const warnings: SourceHealthIssue[] = [];
    const warn = (code: SourceHealthIssue["code"], message: string) =>
      warnings.push({ code, message });
    const coverage = pagesWithText / numPages;
    if (coverage < LOW_COVERAGE)
      warn("low_text_coverage", "Many pages have no selectable text; highlights won't work there.");
    else if (coverage < 1)
      warn(
        "mixed_page_support",
        "Some pages have no selectable text; highlights won't work there.",
      );
    if (totalChars > 0 && replacementChars / totalChars > BAD_ENCODING)
      warn(
        "unusual_text_encoding",
        "Text extraction looks unreliable; some highlights may not rebind.",
      );
    if (file.size > LARGE_FILE_BYTES)
      warn("large_file", "This is a large PDF and may be slow to load.");

    const health =
      warnings.length > 0 ? healthWarn(TEXT_CAPABILITIES, warnings) : healthOk(TEXT_CAPABILITIES);
    return { health, metadata };
  } finally {
    void doc.loadingTask.destroy();
  }
}
