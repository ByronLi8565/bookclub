import { ulid } from "ulidx";
import type { NoteOp } from "../../src/shared/types/notes.ts";
import { UPLOAD_FILE_FIELD } from "../../src/shared/http/uploads.ts";

export const ONE_PIXEL_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xff, 0xff, 0xff,
  0x7f, 0x00, 0x09, 0xfb, 0x03, 0xfd, 0x05, 0x43, 0x45, 0xca, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

export const TINY_PDF = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

export function uploadForm(bytes: Uint8Array<ArrayBuffer>, type: string, name: string): FormData {
  const form = new FormData();
  form.append(UPLOAD_FILE_FIELD, new Blob([bytes], { type }), name);
  return form;
}

/** A note as a reader leaves one on a PDF: a body, and the highlight it hangs from. */
export function pdfNoteOp(sourceId: string, page: number, body: string, tags?: string[]): NoteOp {
  const createdAt = new Date().toISOString();
  return {
    opId: ulid(),
    kind: "add",
    noteId: ulid(),
    sourceId,
    body,
    highlights: [
      {
        id: ulid(),
        sourceId,
        anchor: { kind: "pdf-text", page, rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.02 }] },
        quote: { type: "TextQuoteSelector", exact: "Call me Ishmael", prefix: "", suffix: "" },
        createdAt,
      },
    ],
    createdAt,
    tags,
  };
}
