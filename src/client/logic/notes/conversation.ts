import type { Highlight, Note } from "../../../shared/types/notes.ts";

export interface Conversation {
  roots: Note[];
  childrenOf: (id: string) => Note[];
  byId: Map<string, Note>;
}

const byCreatedAt = (a: Note, b: Note): number => a.createdAt.localeCompare(b.createdAt);

export function buildConversation(notes: Note[]): Conversation {
  const byId = new Map(notes.map((n) => [n.id, n] as const));

  const childrenMap = new Map<string, Note[]>();
  for (const note of notes) {
    if (note.parent !== null && byId.has(note.parent)) {
      const siblings = childrenMap.get(note.parent) ?? [];
      siblings.push(note);
      childrenMap.set(note.parent, siblings);
    }
  }
  for (const siblings of childrenMap.values()) siblings.sort(byCreatedAt);

  const roots = notes.filter((n) => n.parent === null || !byId.has(n.parent)).toSorted(byCreatedAt);

  return { roots, childrenOf: (id) => childrenMap.get(id) ?? [], byId };
}

export function effectiveHighlight(note: Note, byId: Map<string, Note>): Highlight | null {
  const seen = new Set<string>();
  let current: Note | undefined = note;
  while (current && !seen.has(current.id)) {
    if (current.highlights[0]) return current.highlights[0];
    seen.add(current.id);
    current = current.parent === null ? undefined : byId.get(current.parent);
  }
  return null;
}

const NOWHERE: readonly number[] = [Infinity];

/** Where a passage starts, as numbers to compare in turn. A CFI names a range by
 *  the path both ends share and then each end's own; its brackets hold hints. */
function positionInBook({ anchor }: Highlight): readonly number[] {
  if (anchor.kind === "pdf-text") {
    const [first] = anchor.rects;
    return [anchor.page, first?.y ?? 0, first?.x ?? 0];
  }
  const path = anchor.value.replaceAll(/\[(?:\^.|[^\]^])*\]/gu, "");
  const range = /^epubcfi\(([^,]+)(?:,([^,]*),[^,]*)?\)$/u.exec(path);
  return `${range?.[1] ?? ""}${range?.[2] ?? ""}`.match(/\d+/gu)?.map(Number) ?? NOWHERE;
}

function comparePositions(a: readonly number[], b: readonly number[]): number {
  const at = a.findIndex((step, index) => step !== b[index]);
  if (at === -1) return a.length - b.length;
  return b[at] === undefined ? 1 : a[at]! < b[at] ? -1 : 1;
}

/** One book's conversations as its pages come, and those tied to no place after
 *  them in the order they were given. */
export function inBookOrder<Root extends { readonly highlights: readonly Highlight[] }>(
  roots: readonly Root[],
): Root[] {
  return roots
    .map((root) => ({
      root,
      position: root.highlights[0] ? positionInBook(root.highlights[0]) : NOWHERE,
    }))
    .toSorted((a, b) => comparePositions(a.position, b.position))
    .map(({ root }) => root);
}
