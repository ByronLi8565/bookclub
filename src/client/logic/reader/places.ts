import type { HighlightAnchor, Note } from "../../../shared/types/notes.ts";
import type { SourceReadingPosition } from "../../../shared/types/readingPositions.ts";

/** Somewhere in the open book that people left notes. */
export interface NotePlace {
  readonly anchor: HighlightAnchor;
  /** Only a PDF anchor names its page; an EPUB's depends on the layout. */
  readonly page: number | null;
  readonly quote: string;
  readonly authors: readonly string[];
}

/** One entry per PDF page, or per EPUB passage, in reading order where that is known. */
export function notePlaces(notes: readonly Note[], sourceId: string): readonly NotePlace[] {
  const places = new Map<string, NotePlace>();
  for (const note of notes) {
    if (note.deletedAt !== null) continue;
    for (const { anchor, quote, sourceId: book } of note.highlights) {
      if (book !== sourceId) continue;
      const page = anchor.kind === "pdf-text" ? anchor.page : null;
      const key = anchor.kind === "pdf-text" ? String(anchor.page) : anchor.value;
      const known = places.get(key);
      places.set(key, {
        ...(known ?? { anchor, page, quote: quote.exact }),
        authors: [...new Set([...(known?.authors ?? []), note.author.name])],
      });
    }
  }
  return [...places.values()].toSorted((a, b) => (a.page ?? 0) - (b.page ?? 0));
}

/** The renderer navigates by anchor, and a stored place is one in all but
 *  name: a CFI for an epub, a page for a PDF. */
export const anchorOf = (place: SourceReadingPosition): HighlightAnchor =>
  place.kind === "epub"
    ? { kind: "epub-cfi", value: place.cfi }
    : { kind: "pdf-text", page: place.page, rects: [] };

/** An EPUB place is only kept as a share of the book, so its page is an estimate. */
export const pageOf = (place: SourceReadingPosition, total: number): number =>
  place.kind === "pdf" ? place.page : Math.max(1, Math.round(place.percentage * total));
