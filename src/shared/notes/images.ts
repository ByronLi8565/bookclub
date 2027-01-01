import { clamp } from "../format.ts";
import type { Note } from "../types/notes.ts";

export const IMAGE_BLOCK_PATTERN = /^\[\[image:([0-9A-HJKMNP-TV-Z]{26})(?::(\d{1,3}))?\]\]$/u;

const MIN_NOTE_IMAGE_WIDTH = 25;
const MAX_NOTE_IMAGE_WIDTH = 100;
export const DEFAULT_NOTE_IMAGE_WIDTH = 100;

export interface NoteImageBlock {
  id: string;
  width: number;
}

export function clampNoteImageWidth(width: number): number {
  return clamp(Math.round(width), MIN_NOTE_IMAGE_WIDTH, MAX_NOTE_IMAGE_WIDTH);
}

export function parseNoteImageBlock(block: string): NoteImageBlock | null {
  const match = IMAGE_BLOCK_PATTERN.exec(block.trim());
  const id = match?.[1];
  if (!id) return null;
  const rawWidth = match[2];
  return { id, width: rawWidth ? clampNoteImageWidth(Number(rawWidth)) : DEFAULT_NOTE_IMAGE_WIDTH };
}

export function noteImageBlock(image: NoteImageBlock): string {
  const width = clampNoteImageWidth(image.width);
  return width === DEFAULT_NOTE_IMAGE_WIDTH
    ? `[[image:${image.id}]]`
    : `[[image:${image.id}:${width}]]`;
}

export function noteImageIds(body: string): Set<string> {
  return new Set(body.split(/\n{2,}/u).flatMap((block) => parseNoteImageBlock(block)?.id ?? []));
}

export function removeNoteImageReferences(body: string, imageId: string): string {
  return body
    .split(/\n{2,}/u)
    .filter((block) => parseNoteImageBlock(block)?.id !== imageId)
    .join("\n\n");
}

/** Images that only notes `after` changed or dropped still showed. Note folds
 *  return untouched notes as they were, so those are never read. */
export function unreferencedImageIds(before: Note[], after: Note[]): string[] {
  const kept = new Set(after);
  const released = new Set(
    before.filter((note) => !kept.has(note)).flatMap((note) => [...noteImageIds(note.body)]),
  );
  return [...released].filter((id) => !after.some((note) => noteImageIds(note.body).has(id)));
}
