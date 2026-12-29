import type { PDFDocumentProxy } from "../sources/pdf.ts";
import { makeLruCache } from "./lruCache.ts";

const MAX_PDF_RASTER_BYTES = 128 * 1024 * 1024;

/** Session-local completed page pixels. Unlike the document cache below this
 * is intentionally not shared across readers: its keys contain viewport,
 * scale, DPR, and theme state, all of which belong to one live surface. */
export function makePdfRasterCache() {
  const release = (canvas: HTMLCanvasElement) => {
    canvas.width = 0;
    canvas.height = 0;
  };
  const rasters = makeLruCache<HTMLCanvasElement>({
    maxBytes: MAX_PDF_RASTER_BYTES,
    dispose: release,
  });
  return {
    get: rasters.get,
    clear: rasters.clear,
    put(key: string, canvas: HTMLCanvasElement): void {
      const bytes = canvas.width * canvas.height * 4;
      if (bytes > 0 && bytes <= MAX_PDF_RASTER_BYTES) rasters.put(key, canvas, bytes);
    },
  };
}

const pdfDocuments = makeLruCache<PDFDocumentProxy>({
  maxEntries: 3,
  maxBytes: 250 * 1024 * 1024,
  dispose: (doc) => void doc.loadingTask.destroy(),
});

export const getCachedPdfDocument = pdfDocuments.get;
export const putCachedPdfDocument = pdfDocuments.put;
export const hasCachedPdfDocument = (sourceId: string, doc: PDFDocumentProxy): boolean =>
  pdfDocuments.peek(sourceId) === doc;
