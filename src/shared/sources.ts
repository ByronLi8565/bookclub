import type { GroupSummary } from "./types/groups.ts";
import { EPUB_CONTENT_TYPE, type SourceSummary } from "./types/sources.ts";

export const UNTITLED_BOOK = "Untitled book";

/** A reader's title for a book stands in front of the file's own, and a blank one is none. */
function summaryFor(group: GroupSummary, id: string): SourceSummary {
  const meta = group.sourceMeta[id];
  return {
    id,
    kind: meta?.kind ?? "epub",
    contentType: meta?.contentType ?? EPUB_CONTENT_TYPE,
    title: group.bookTitles[id] || meta?.title || null,
  };
}

export function books(group: GroupSummary): SourceSummary[] {
  return group.sources.map((id) => summaryFor(group, id));
}

export function sourceById(group: GroupSummary, id: string): SourceSummary | null {
  return group.sources.includes(id) ? summaryFor(group, id) : null;
}
