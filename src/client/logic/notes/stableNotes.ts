import type { Note } from "../../../shared/types/notes.ts";

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  // SAFETY: both are non-null, non-array objects, so string-keyed reads are well defined.
  const left = a as Record<string, unknown>;
  // SAFETY: as above.
  const right = b as Record<string, unknown>;
  return keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

/**
 * Every notes update arrives as a fresh copy of the whole history. Keeping the
 * previous object for each note that did not change lets views memoize on
 * identity, so one new note re-renders one row rather than all of them. When
 * nothing changed at all, the previous array itself is kept.
 */
export function keepUnchangedNotes(
  previous: readonly Note[],
  next: readonly Note[],
): readonly Note[] {
  if (previous.length === 0) return next;
  const byId = new Map(previous.map((note) => [note.id, note]));
  let reusedAll = previous.length === next.length;
  const kept = next.map((note, index) => {
    const before = byId.get(note.id);
    if (before !== undefined && sameValue(before, note)) {
      if (previous[index] !== before) reusedAll = false;
      return before;
    }
    reusedAll = false;
    return note;
  });
  return reusedAll ? previous : kept;
}
