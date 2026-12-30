import { REFERENCE_PATTERN } from "../../../shared/references.ts";
import { isHighlight, type Note } from "../../../shared/types/notes.ts";

export function noteTitle(note: Note): string {
  const verb = note.parent === null ? (isHighlight(note) ? "highlighted" : "posted") : "replied";
  return `${note.author.name} ${verb} ${formatNoteTimestamp(note.createdAt)}`;
}

export function blockquote(exact: string): string {
  return `> ${exact.replaceAll(/\s+/gu, " ").trim()}`;
}

export function highlightMark(exact: string): string {
  return `==${exact.replaceAll(/\s+/gu, " ").trim()}==`;
}

// `toLocaleString` with options builds a new formatter on every call, and the
// notes panel formats every note's time on every render. Made on first use, so
// it formats in the zone the page runs in.
let noteTimestamp: Intl.DateTimeFormat | null = null;

function formatNoteTimestamp(createdAt: string): string {
  noteTimestamp ??= new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return noteTimestamp.format(new Date(createdAt));
}

/** What a note says. The server cannot word a deletion's time in the reader's
 *  zone, and older tombstones name it in the server's. */
export function noteText({ body, deletedAt }: Note): string {
  return deletedAt === null ? body : `*This note was deleted on ${formatNoteTimestamp(deletedAt)}*`;
}

export function noteSnippet(note: Note, max = 80): string {
  const body = noteText(note)
    .replaceAll(REFERENCE_PATTERN, (_whole, digits: string) => `#${digits}`)
    .replaceAll(/[*>=]/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();
  const text = body || (note.highlights[0]?.quote.exact ?? "").replaceAll(/\s+/gu, " ").trim();
  if (!text) return `#${note.seq}`;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
