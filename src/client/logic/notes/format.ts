import { REFERENCE_PATTERN } from "../../../shared/references.ts";
import type { Note } from "../../../shared/types/notes.ts";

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

export function formatNoteTimestamp(createdAt: string): string {
  noteTimestamp ??= new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return noteTimestamp.format(new Date(createdAt));
}

/** A highlight, and a note from before its passage was shown above it, opens with
 *  the passage. The spacing may differ: a PDF's text has been read in more than one way. */
function splitPassage(body: string, passage: string) {
  const apart = { passage, text: body };
  const mark = ["> ", "=="].find((opening) => body.startsWith(opening));
  const letters = passage.replaceAll(/\s/gu, "");
  if (mark === undefined || letters === "") return apart;
  let end = mark.length;
  for (const letter of letters) {
    while (/\s/u.test(body.charAt(end))) end++;
    if (!body.startsWith(letter, end)) return apart;
    end += letter.length;
  }
  const [closing] = /^(?:==)?[^\S\n]*(?=\n|$)/u.exec(body.slice(end)) ?? [];
  if (closing === undefined) return apart;
  return {
    passage: body.slice(mark.length, end),
    text: body.slice(end + closing.length).trimStart(),
  };
}

/** The passage a note is about, as its author saw it quoted. */
export const notePassage = ({ body, highlights: [highlight] }: Note): string =>
  highlight === undefined ? "" : splitPassage(body, highlight.quote.exact).passage;

/** What a note says. The server cannot word a deletion's time in the reader's
 *  zone, and older tombstones name it in the server's. */
export function noteText({ body, deletedAt, highlights: [highlight] }: Note): string {
  if (deletedAt !== null) return `*This note was deleted on ${formatNoteTimestamp(deletedAt)}*`;
  return highlight === undefined ? body : splitPassage(body, highlight.quote.exact).text;
}

export function noteSnippet(note: Note, max = 80): string {
  const body = noteText(note)
    .replaceAll(REFERENCE_PATTERN, (_whole, digits: string) => `#${digits}`)
    .replaceAll(/[*>=]/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();
  const text = body || notePassage(note).replaceAll(/\s+/gu, " ").trim();
  if (!text) return `#${note.seq}`;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
