import type { Highlight, Note } from "../../../shared/types/notes.ts";

export interface Conversation {
  roots: Note[];
  childrenOf: (id: string) => Note[];
  byId: Map<string, Note>;
}

// ISO times sort as plain text, which spares a long history the collator.
const byCreatedAt = (a: Note, b: Note): number =>
  a.createdAt === b.createdAt ? 0 : a.createdAt < b.createdAt ? -1 : 1;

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
